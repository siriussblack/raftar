// Raftar Background Service Worker
// Multi-threaded download engine

const CHUNK_COUNT = 8; // Parallel connections
const MIN_CHUNK_SIZE = 1 * 1024 * 1024; // 1MB minimum per chunk
// Files this large are handed back to native Chrome — the chunked path
// buffers the whole file in the service worker's memory and would OOM.
const MAX_MEMORY = 2 * 1024 * 1024 * 1024; // 2GB

// Active downloads store
const activeDownloads = new Map();

// ─── INTERCEPT CHROME DOWNLOADS ───────────────────────────────────────────
// URLs we handed back to native Chrome — don't re-intercept them
const nativeFallback = new Set();

chrome.downloads.onCreated.addListener((downloadItem) => {
  const url = downloadItem.url;
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return;
  if (nativeFallback.has(url)) return;

  // Probe first — only take over when the server supports ranges and the
  // file is big enough. If probing fails (auth/redirect) or the file is
  // small, let the native download proceed instead of cancelling into a
  // broken takeover. Files over the in-memory ceiling also stay native.
  probeUrl(url).then((probe) => {
    if (!(probe.supportsRange && probe.contentLength > MIN_CHUNK_SIZE)) return;
    if (probe.contentLength > MAX_MEMORY) return;

    chrome.downloads.cancel(downloadItem.id, async () => {
      await sleep(200);
      chrome.downloads.erase({ id: downloadItem.id });
      startTurboDownload(url, downloadItem.filename || getFilenameFromUrl(url), probe);
    });
  }).catch(() => {
    /* probe failed → native download continues */
  });
});

// ─── MAIN DOWNLOAD FUNCTION ───────────────────────────────────────────────
async function startTurboDownload(url, filename, preProbe) {
  const downloadId = generateId();

  const downloadInfo = {
    id: downloadId,
    url,
    filename: sanitizeFilename(filename),
    status: 'probing',
    totalSize: 0,
    downloadedBytes: 0,
    speed: 0,
    chunks: [],
    startTime: Date.now(),
    speedHistory: [],
    error: null
  };

  activeDownloads.set(downloadId, downloadInfo);
  broadcastUpdate(downloadId);

  // One controller per download. Nothing is left fetching once this download
  // has failed — otherwise the surviving lanes keep the worker alive and the
  // progress bar keeps climbing past an ERROR the user is already looking at.
  let controller = new AbortController();
  downloadInfo.controller = controller;

  try {
    // Step 1: Probe the URL for size & range support (or reuse intercept probe)
    const probe = preProbe || await probeUrl(url);
    downloadInfo.totalSize = probe.contentLength;
    downloadInfo.supportsRange = probe.supportsRange;
    if (probe.filename) downloadInfo.filename = sanitizeFilename(probe.filename);
    downloadInfo.status = 'downloading';
    broadcastUpdate(downloadId);

    let fileBuffer;

    // Too big to buffer in the service worker → hand to native Chrome
    if (probe.contentLength > MAX_MEMORY) {
      downloadInfo.status = 'completed';
      downloadInfo.downloadedBytes = probe.contentLength;
      downloadInfo.supportsRange = probe.supportsRange;
      broadcastUpdate(downloadId);
      nativeFallback.add(url);
      chrome.downloads.download({
        url,
        filename: downloadInfo.filename,
        saveAs: false
      });
      setTimeout(() => nativeFallback.delete(url), 60000);
      return;
    }

    if (probe.supportsRange && probe.contentLength > MIN_CHUNK_SIZE) {
      // Multi-threaded chunked download
      try {
        fileBuffer = await chunkedDownload(downloadId, url, probe, controller.signal);
      } catch (err) {
        // A server that lied about ranges, or a host that keeps choking on
        // range requests, still deserves one honest connection.
        if (!(err instanceof RangeIgnoreError) && !(err instanceof FallbackError)) throw err;
        // The failed path aborted this controller; the fresh one keeps the
        // fallback from being born already-aborted.
        controller = new AbortController();
        downloadInfo.controller = controller;
        downloadInfo.chunks = [];
        downloadInfo.downloadedBytes = 0;
        downloadInfo.status = 'downloading';
        broadcastUpdate(downloadId);
        fileBuffer = await singleDownload(downloadId, url, controller.signal);
      }
    } else {
      // Single connection download (server doesn't support ranges)
      fileBuffer = await singleDownload(downloadId, url, controller.signal);
    }

    // A short read is the failure that looks like success: the file saves, the
    // badge goes green, and the user finds out when they open it.
    if (fileBuffer.byteLength !== probe.contentLength) {
      throw new Error(
        `Short download: got ${fileBuffer.byteLength} of ${probe.contentLength} bytes`
      );
    }

    downloadInfo.status = 'saving';
    broadcastUpdate(downloadId);

    // Step 2: Save the assembled bytes. A service worker has no
    // URL.createObjectURL, so the object URL is created by the offscreen document.
    await saveViaOffscreen(downloadInfo, fileBuffer, probe.mimeType || 'application/octet-stream');

    downloadInfo.status = 'completed';
    downloadInfo.downloadedBytes = downloadInfo.totalSize || downloadInfo.downloadedBytes;
    broadcastUpdate(downloadId);
    clearChunkData(downloadId);

    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: '✅ Raftar — Download complete',
      message: `${downloadInfo.filename} downloaded!`
    });

  } catch (err) {
    // Stop anything still reading. Without this the remaining lanes keep the
    // worker alive and the bar keeps climbing under an ERROR badge.
    if (!controller.signal.aborted) controller.abort();
    // A user cancel is not a failure and should not read like one.
    downloadInfo.status = downloadInfo.cancelled ? 'cancelled' : 'error';
    downloadInfo.error = err.message;
    broadcastUpdate(downloadId);
    clearChunkData(downloadId);
    console.error('Raftar error:', err);
  }
}

// Release chunk buffers once a download finishes/errors so the service worker
// doesn't hold every file in memory.
function clearChunkData(downloadId) {
  const d = activeDownloads.get(downloadId);
  if (!d) return;
  d.chunks.forEach(c => { c.data = null; });
}

// ─── SAVE VIA OFFSCREEN DOCUMENT ──────────────────────────────────────────
// Service workers have no URL.createObjectURL, so the blob URL must be built in
// a document context. One offscreen document is created lazily and reused.
//
// The bytes go over a BroadcastChannel because chrome.runtime.sendMessage
// JSON-serialises its payload, which would flatten an ArrayBuffer into "{}".
const blobChannel = new BroadcastChannel('raftar-blob');

let offscreenReady = null;

async function ensureOffscreen() {
  if (!offscreenReady) {
    offscreenReady = (async () => {
      if (!(await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS'],
          justification: 'Create the object URL that chrome.downloads saves.'
        });
      }
    })().catch((err) => {
      offscreenReady = null; // let the next download try again
      throw new Error('Save failed: could not start the offscreen document: ' + err.message);
    });
  }
  return offscreenReady;
}

function requestBlobUrl(buffer, mimeType) {
  const id = generateId();
  return new Promise((resolve, reject) => {
    const onReply = (e) => {
      if (!e.data || e.data.id !== id) return;
      clearTimeout(timer);
      blobChannel.removeEventListener('message', onReply);
      e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.url);
    };
    // If the worker is torn down mid-save nothing ever replies — don't hang forever.
    const timer = setTimeout(() => {
      blobChannel.removeEventListener('message', onReply);
      reject(new Error('offscreen document did not answer'));
    }, 60000);

    blobChannel.addEventListener('message', onReply);
    blobChannel.postMessage({ type: 'SAVE_BLOB', id, buffer, mimeType });
  });
}

// chrome.downloads.download() resolves once the transfer starts, not once the
// file is on disk — the blob URL is already local, so its state change is the
// only signal that the bytes actually landed. Without this the UI reported DONE
// and fired the notification while Chrome was still writing.
function waitForWrite(chromeDownloadId) {
  return new Promise((resolve, reject) => {
    const finish = (settle) => {
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      settle();
    };
    const onChanged = (delta) => {
      if (delta.id !== chromeDownloadId || !delta.state) return;
      if (delta.state.current === 'complete') finish(resolve);
      else if (delta.state.current === 'interrupted') {
        finish(() => reject(new Error('Chrome interrupted the write to disk')));
      }
    };
    // shortcut: stop waiting after 2 min instead of hanging the download forever.
    // Revisit if slow disks or very large files ever exceed it.
    const timer = setTimeout(() => finish(resolve), 120000);
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

async function saveViaOffscreen(downloadInfo, fileBuffer, mimeType) {
  await ensureOffscreen();
  const url = await requestBlobUrl(fileBuffer, mimeType);
  const chromeDownloadId = await chrome.downloads.download({
    url,
    filename: downloadInfo.filename,
    saveAs: false
  });
  await waitForWrite(chromeDownloadId);
}

// ─── ERRORS ───────────────────────────────────────────────────────────────
// The server answered a Range request with the whole body.
class RangeIgnoreError extends Error {}
// Parallel lanes keep failing: drop to one connection rather than keep burning.
class FallbackError extends Error {}
// A status that retrying cannot fix (403/404/410). One plain GET may still work.
class FatalHttpError extends Error {}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_CHUNK_RETRIES = 4;

// Retry-After wins when it is present — the server knows better than a curve.
// Capped, because a hostile 3600 is not worth holding a download open for.
function retryDelay(attempt, res) {
  const raw = res && res.headers.get('retry-after');
  if (raw) {
    const secs = parseInt(raw, 10);
    if (!Number.isNaN(secs)) return Math.min(secs * 1000, 30000);
    const when = Date.parse(raw);
    if (!Number.isNaN(when)) return Math.max(0, Math.min(when - Date.now(), 30000));
  }
  return Math.min(400 * 2 ** attempt, 8000) + Math.floor(Math.random() * 250);
}

// Progress is derived from what each chunk actually holds, never accumulated.
// Accumulating double-counts every retried byte, so the bar runs backwards
// exactly when the download is in trouble.
function recountProgress(download) {
  let total = 0;
  for (const c of download.chunks) total += c.downloaded;
  download.downloadedBytes = total;
  return total;
}

// Probing hits rate limiters too: a 429 on the HEAD must not kill a download
// before it starts. Non-retryable statuses (405, 403) return at once so the
// caller can take its fallback path.
async function fetchRetrying(url, init) {
  let res = null;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, init);
    if (res.ok) return res;
    if (!RETRYABLE_STATUS.has(res.status) || attempt >= MAX_CHUNK_RETRIES) return res;
    await sleep(retryDelay(attempt, res));
  }
}

async function probeUrl(url) {
  let res;
  try {
    // A non-2xx HEAD (e.g. 405) won't carry real headers — fall to the GET probe.
    res = await fetchRetrying(url, { method: 'HEAD' });
    if (!res.ok) throw new Error('HEAD ' + res.status);
  } catch {
    // HEAD failed (CORS/opaque/405). Send a credentials GET for the first byte only.
    res = await fetchRetrying(url, { credentials: 'include' });
    if (!res.ok) throw new Error('GET probe ' + res.status);
  }
  const contentLength = parseInt(res.headers.get('content-length') || '0');
  let acceptRanges = res.headers.get('accept-ranges');

  // Range support can be true even when Accept-Ranges isn't advertised —
  // verify with an active probe like NexLoad does.
  let supportsRange = acceptRanges === 'bytes' && contentLength > 0;
  if (!supportsRange && contentLength > 0) {
    try {
      const probeRes = await fetch(url, {
        headers: { 'Range': 'bytes=0-0' },
        credentials: 'include'
      });
      supportsRange = probeRes.status === 206;
      if (probeRes.body) probeRes.body.cancel();
    } catch { /* probe failed → range unsupported */ }
  }

  const contentType = res.headers.get('content-type') || '';
  const disposition = res.headers.get('content-disposition') || '';
  const filename = extractFilenameFromDisposition(disposition) || getFilenameFromUrl(url);
  // Carried on every part so a mirror serving a different build cannot be
  // stitched into the middle of this one: the mismatch is refused, not merged.
  const ifRange = res.headers.get('etag') || res.headers.get('last-modified') || null;
  return { contentLength, supportsRange, mimeType: contentType.split(';')[0], filename, ifRange };
}

// ─── MULTI-THREADED CHUNKED DOWNLOAD ─────────────────────────────────────
async function chunkedDownload(downloadId, url, probe, signal) {
  const download = activeDownloads.get(downloadId);
  const totalSize = probe.contentLength;
  const chunkSize = Math.ceil(totalSize / CHUNK_COUNT);
  const chunks = [];

  // Create chunk metadata
  for (let i = 0; i < CHUNK_COUNT; i++) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize - 1, totalSize - 1);
    chunks.push({ index: i, start, end, downloaded: 0, data: null, status: 'pending' });
  }

  download.chunks = chunks;
  broadcastUpdate(downloadId);

  // Speed tracking
  let lastBytes = 0;
  let lastTime = Date.now();
  const speedInterval = setInterval(() => {
    const now = Date.now();
    const elapsed = (now - lastTime) / 1000;
    const currentBytes = download.downloadedBytes;
    const bytesInInterval = currentBytes - lastBytes;
    download.speed = bytesInInterval / elapsed;
    download.speedHistory.push(download.speed);
    if (download.speedHistory.length > 5) download.speedHistory.shift();
    lastBytes = currentBytes;
    lastTime = now;
    broadcastUpdate(downloadId);
  }, 800);

  try {
    const results = await new Promise((resolve, reject) => {
      const out = new Array(chunks.length);
      let settled = false;
      let finished = 0;

      chunks.forEach((chunk, index) => {
        downloadChunk(downloadId, url, chunk, probe, signal).then((result) => {
          out[index] = result;
          if (settled) return;
          if (++finished === chunks.length) {
            settled = true;
            resolve(out);
          }
        }).catch((err) => {
          if (settled) return;
          settled = true;
          // Stop the lanes that are still running — the first failure decides.
          download.controller.abort();
          reject(err);
        });
      });
    });

    // Server ignored ranges → results are full-body reads, unusable. Fall back.
    if (results.includes('range-ignored')) throw new RangeIgnoreError();

    // Every part is length-checked before assembly. The total can come out
    // right while individual parts are wrong, which saves a complete-looking
    // file that nothing can open.
    const problems = chunks
      .filter(c => !c.data || c.data.byteLength !== c.end - c.start + 1)
      .map(c => `${c.index}:${c.data ? c.data.byteLength : 0}/${c.end - c.start + 1}`);
    if (problems.length) throw new FallbackError('part size mismatch ' + problems.join(' '));

    // Assemble file
    const finalBuffer = new Uint8Array(totalSize);
    for (const chunk of chunks) finalBuffer.set(new Uint8Array(chunk.data), chunk.start);
    return finalBuffer.buffer;

  } finally {
    clearInterval(speedInterval);
  }
}

// ─── DOWNLOAD A SINGLE CHUNK ──────────────────────────────────────────────
// A new AbortController per chunk attempt would be cleaner, but the download's
// signal is what matters: it is the same controller the caller aborts.
async function downloadChunk(downloadId, url, chunk, probe, signal) {
  const download = activeDownloads.get(downloadId);
  if (!download) return;

  const expected = chunk.end - chunk.start + 1;

  for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    if (signal.aborted) throw new AbortErrorFromAbort();
    chunk.status = 'downloading';

    let res = null;
    try {
      const headers = { 'Range': `bytes=${chunk.start}-${chunk.end}` };
      if (probe.ifRange) headers['If-Range'] = probe.ifRange;

      res = await fetch(url, { headers, credentials: 'include', signal });

      // Server must answer the byte range explicitly, or we'd assemble garbage.
      if (res.status === 200) return 'range-ignored';
      if (!res.ok) {
        if (res.status === 416) throw new FallbackError(`HTTP 416 on chunk ${chunk.index}`);
        throw RETRYABLE_STATUS.has(res.status)
          ? new Error(`HTTP ${res.status}`)
          : new FatalHttpError(`HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const buffers = [];
      let totalRead = 0;
      // A retried chunk restarts from zero, so its old byte count must not stay
      // in the progress total.
      chunk.downloaded = 0;
      recountProgress(download);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffers.push(value);
        totalRead += value.length;
        chunk.downloaded = totalRead;
        recountProgress(download);
      }

      if (totalRead !== expected) throw new Error(`short chunk (${totalRead}/${expected})`);

      const combined = new Uint8Array(totalRead);
      let pos = 0;
      for (const buf of buffers) {
        combined.set(buf, pos);
        pos += buf.length;
      }
      chunk.data = combined.buffer;
      chunk.downloaded = totalRead;
      chunk.status = 'done';
      recountProgress(download);
      return 'ok';

    } catch (err) {
      if (signal.aborted && !(err instanceof FallbackError)) throw new AbortErrorFromAbort();

      // A 403/404 will survive every retry, but a plain GET sometimes works
      // where a Range request was refused — let the single path try.
      if (err instanceof FatalHttpError) throw new FallbackError(err.message);
      if (attempt === MAX_CHUNK_RETRIES) {
        chunk.status = 'error';
        throw new FallbackError(`chunk ${chunk.index} failed: ${err.message}`);
      }
      chunk.status = 'retrying';
      chunk.downloaded = 0;
      recountProgress(download);
      broadcastUpdate(downloadId);
      await sleep(retryDelay(attempt, res));
    }
  }
}

// The DOMException is not always instanceof Error across contexts; this keeps
// the abort path distinguishable from a retryable network failure.
class AbortErrorFromAbort extends Error {
  constructor() { super('aborted'); this.name = 'AbortError'; }
}

// ─── SINGLE CONNECTION DOWNLOAD ───────────────────────────────────────────
async function singleDownload(downloadId, url, signal) {
  const download = activeDownloads.get(downloadId);
  download.chunks = [];
  download.downloadedBytes = 0;

  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, { credentials: 'include', signal });
      if (res.ok) break;
      throw RETRYABLE_STATUS.has(res.status)
        ? new Error(`HTTP ${res.status}`)
        : new FatalHttpError(`HTTP ${res.status}`);
    } catch (err) {
      if (signal.aborted) throw new AbortErrorFromAbort();
      if (err instanceof FatalHttpError || attempt >= MAX_CHUNK_RETRIES) throw err;
      await sleep(retryDelay(attempt, res));
    }
  }

  const reader = res.body.getReader();
  const buffers = [];
  let totalRead = 0;

  let lastTime = Date.now();
  let lastBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffers.push(value);
    totalRead += value.length;
    download.downloadedBytes = totalRead;

    const now = Date.now();
    if (now - lastTime > 800) {
      download.speed = (totalRead - lastBytes) / ((now - lastTime) / 1000);
      lastBytes = totalRead;
      lastTime = now;
      broadcastUpdate(downloadId);
    }
  }

  const combined = new Uint8Array(totalRead);
  let pos = 0;
  for (const buf of buffers) {
    combined.set(buf, pos);
    pos += buf.length;
  }
  return combined.buffer;
}

// ─── BROADCAST TO POPUP ───────────────────────────────────────────────────
function broadcastUpdate(downloadId) {
  const download = activeDownloads.get(downloadId);
  if (!download) return;

  const payload = {
    ...download,
    chunks: download.chunks.map(c => ({
      index: c.index, downloaded: c.downloaded,
      total: c.end - c.start + 1, status: c.status
    })),
    eta: download.speed > 0
      ? Math.ceil((download.totalSize - download.downloadedBytes) / download.speed)
      : null
  };

  chrome.runtime.sendMessage({ type: 'DOWNLOAD_UPDATE', download: payload }).catch(() => {});
}

// ─── POPUP REQUESTS ───────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'SAVE_BLOB') return false; // the offscreen document owns this one

  if (msg.type === 'GET_DOWNLOADS') {
    const list = Array.from(activeDownloads.values()).map(d => ({
      ...d,
      chunks: d.chunks.map(c => ({
        index: c.index, downloaded: c.downloaded,
        total: c.end - c.start + 1, status: c.status
      })),
      eta: d.speed > 0 ? Math.ceil((d.totalSize - d.downloadedBytes) / d.speed) : null
    }));
    sendResponse({ downloads: list });
  }

  if (msg.type === 'START_DOWNLOAD') {
    startTurboDownload(msg.url, msg.filename || getFilenameFromUrl(msg.url));
    sendResponse({ ok: true });
  }

  if (msg.type === 'CANCEL_DOWNLOAD') {
    const d = activeDownloads.get(msg.id);
    if (d) {
      d.cancelled = true;
      if (d.controller) d.controller.abort();
      broadcastUpdate(msg.id);
    }
    sendResponse({ ok: !!d });
  }

  if (msg.type === 'CLEAR_COMPLETED') {
    for (const [id, d] of activeDownloads.entries()) {
      if (['completed', 'error', 'cancelled'].includes(d.status)) activeDownloads.delete(id);
    }
    sendResponse({ ok: true });
  }

  return true;
});

// ─── HELPERS ──────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function generateId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function getFilenameFromUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1] || 'download';
    return decodeURIComponent(last);
  } catch {
    return 'download';
  }
}

function extractFilenameFromDisposition(disposition) {
  const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)/i);
  return match ? decodeURIComponent(match[1].trim()) : null;
}

function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').substring(0, 200) || 'download';
}
