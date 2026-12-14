// Raftar Background Service Worker
// Multi-threaded download engine

const CHUNK_COUNT = 8; // Parallel connections
const MIN_CHUNK_SIZE = 1 * 1024 * 1024; // 1MB minimum per chunk
// Bytes are written to OPFS part files, so file size is no longer bounded by
// the worker heap. A part file must still stay under ~2 GB, where a single OPFS
// file starts failing silently.
const PART_MAX_BYTES = 512 * 1024 * 1024;
const MAX_PARTS = 64;
// 8 threads x N downloads is a connection storm; more than a few at once is a
// torrent, not a download. The rest wait their turn.
const MAX_ACTIVE = 3;
// The single-connection path is still assembled in memory (it serves servers
// with no ranges at all, where parts buy nothing), so very large files there
// stay with native Chrome.
const SINGLE_PATH_MEMORY_LIMIT = 512 * 1024 * 1024;

// Active downloads store
const activeDownloads = new Map();
const queue = [];
let activeCount = 0;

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
function startTurboDownload(url, filename, preProbe) {
  const downloadId = generateId();

  const downloadInfo = {
    id: downloadId,
    url,
    filename: sanitizeFilename(filename),
    status: 'queued',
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
  schedule(downloadId, url, filename, preProbe);
}

// A slot is taken before any work starts, so the queue depth is the only thing
// that grows when the user fires ten links at once.
function schedule(downloadId, url, filename, preProbe) {
  if (activeCount >= MAX_ACTIVE) {
    queue.push({ downloadId, url, filename, preProbe });
    return;
  }
  activeCount++;
  runTurboDownload(downloadId, url, filename, preProbe).finally(() => {
    activeCount--;
    const next = queue.shift();
    if (next) schedule(next.downloadId, next.url, next.filename, next.preProbe);
  });
}

async function runTurboDownload(downloadId, url, filename, preProbe) {
  const downloadInfo = activeDownloads.get(downloadId);
  if (!downloadInfo) return;

  downloadInfo.filename = sanitizeFilename(filename);
  downloadInfo.status = 'probing';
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

    // No ranges to split and too big to hold in memory → native Chrome is
    // still the better tool for this one.
    if (!probe.supportsRange && probe.contentLength > SINGLE_PATH_MEMORY_LIMIT) {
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

    let usedParts = false;

    if (probe.supportsRange && probe.contentLength > MIN_CHUNK_SIZE) {
      // Multi-threaded chunked download straight onto disk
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
      usedParts = !fileBuffer;
    } else {
      // Single connection download (server doesn't support ranges)
      fileBuffer = await singleDownload(downloadId, url, controller.signal);
    }

    // A short read is the failure that looks like success: the file saves, the
    // badge goes green, and the user finds out when they open it. The parallel
    // path already length-checked every part on disk, so this is the buffer's
    // own check.
    if (!usedParts && fileBuffer.byteLength !== probe.contentLength) {
      throw new Error(
        `Short download: got ${fileBuffer.byteLength} of ${probe.contentLength} bytes`
      );
    }

    downloadInfo.status = 'saving';
    broadcastUpdate(downloadId);

    // Step 2: Save. A service worker has no URL.createObjectURL, so the object
    // URL comes from the offscreen document — from the part files on disk in
    // the parallel path, from the buffer in the single-connection path.
    if (usedParts) {
      await saveParts(downloadInfo, probe.mimeType || 'application/octet-stream');
    } else {
      await saveViaOffscreen(downloadInfo, fileBuffer, probe.mimeType || 'application/octet-stream');
    }

    downloadInfo.status = 'completed';
    downloadInfo.downloadedBytes = downloadInfo.totalSize || downloadInfo.downloadedBytes;
    broadcastUpdate(downloadId);
    clearChunkData(downloadId);

    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: 'Raftar — Download complete',
      message: `${downloadInfo.filename} downloaded!`
    });

  } catch (err) {
    // Stop anything still reading. Without this the remaining lanes keep the
    // worker alive and the bar keeps climbing under an ERROR badge.
    if (!controller.signal.aborted) controller.abort();
    // A user cancel is not a failure and should not read like one.
    downloadInfo.status = downloadInfo.cancelled ? 'cancelled' : 'error';
    callOffscreen({ type: 'DISCARD', id: downloadId }).catch(() => {});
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
const partsChannel = new BroadcastChannel('raftar-parts');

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

// Every call is keyed by a nonce; bytes ride a transfer list so a 64 KB read
// moves instead of copying. An answer per write is also the backpressure: eight
// lanes cannot pour into the worker's heap while the disk is behind.
let nonce = 0;
function callOffscreen(msg, transfer = []) {
  const key = `n${++nonce}`;
  return new Promise((resolve, reject) => {
    const onReply = (e) => {
      if (!e.data || e.data.nonce !== key) return;
      clearTimeout(timer);
      partsChannel.removeEventListener('message', onReply);
      e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.payload);
    };
    // If the worker is torn down mid-call nothing ever replies — don't hang forever.
    const timer = setTimeout(() => {
      partsChannel.removeEventListener('message', onReply);
      reject(new Error(`offscreen document did not answer ${msg.type}`));
    }, 60000);

    partsChannel.addEventListener('message', onReply);
    partsChannel.postMessage({ ...msg, nonce: key }, transfer);
  });
}

function requestBlobUrl(buffer, mimeType) {
  return callOffscreen({ type: 'SAVE_BLOB', buffer, mimeType }, [buffer])
    .then((payload) => payload.url);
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

// The parts are already on disk; this only asks for the blob URL, hands it to
// Chrome and waits for the write, then releases the part files.
async function saveParts(downloadInfo, mimeType) {
  await ensureOffscreen();
  const { url } = await callOffscreen({
    type: 'ASSEMBLE',
    id: downloadInfo.id,
    count: downloadInfo.chunks.length,
    mimeType
  });
  const chromeDownloadId = await chrome.downloads.download({
    url,
    filename: downloadInfo.filename,
    saveAs: false
  });
  await waitForWrite(chromeDownloadId);
  callOffscreen({ type: 'DISCARD', id: downloadInfo.id }).catch(() => {});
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
// Parts and lanes are deliberately different numbers: a part is a file on disk
// and must stay under the ~2 GB OPFS silent-failure point, while a lane is a
// connection and eight of them is already more than most hosts like.
function partCountFor(totalSize) {
  return Math.min(MAX_PARTS, Math.max(CHUNK_COUNT, Math.ceil(totalSize / PART_MAX_BYTES)));
}

async function chunkedDownload(downloadId, url, probe, signal) {
  const download = activeDownloads.get(downloadId);
  const totalSize = probe.contentLength;
  const count = partCountFor(totalSize);
  const partSize = Math.ceil(totalSize / count);
  const chunks = [];

  for (let i = 0; i < count; i++) {
    const start = i * partSize;
    const end = Math.min(start + partSize - 1, totalSize - 1);
    chunks.push({ index: i, start, end, downloaded: 0, status: 'pending' });
  }

  download.chunks = chunks;
  broadcastUpdate(downloadId);

  await ensureOffscreen();
  await callOffscreen({ type: 'BEGIN', id: downloadId, count });

  // Speed tracking
  let lastBytes = 0;
  let lastTime = Date.now();
  const speedInterval = setInterval(() => {
    const now = Date.now();
    const elapsed = (now - lastTime) / 1000;
    const currentBytes = download.downloadedBytes;
    download.speed = (currentBytes - lastBytes) / elapsed;
    download.speedHistory.push(download.speed);
    if (download.speedHistory.length > 5) download.speedHistory.shift();
    lastBytes = currentBytes;
    lastTime = now;
    broadcastUpdate(downloadId);
  }, 800);

  try {
    let next = 0;
    const lane = async () => {
      while (true) {
        const index = next++;
        if (index >= count) return;
        await downloadChunk(downloadId, url, chunks[index], probe, signal);
      }
    };

    try {
      // Lanes also follow the size: eight sockets on a 1.5 MB file is more
      // handshakes than bytes.
      const laneCount = Math.max(
        1,
        Math.min(CHUNK_COUNT, count, Math.floor(totalSize / MIN_CHUNK_SIZE))
      );
      await Promise.all(Array.from({ length: laneCount }, lane));
    } catch (err) {
      // The first failure decides; the surviving lanes are stopped here too.
      download.controller.abort();
      throw err;
    }

    // The total can be right while individual parts are wrong.
    const problems = chunks
      .filter(c => c.downloaded !== c.end - c.start + 1)
      .map(c => `${c.index}:${c.downloaded}/${c.end - c.start + 1}`);
    if (problems.length) throw new FallbackError('part size mismatch ' + problems.join(' '));

  } finally {
    clearInterval(speedInterval);
  }
}

// ─── DOWNLOAD A SINGLE CHUNK ──────────────────────────────────────────────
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
        if (res.status === 416) throw new FallbackError(`HTTP 416 on part ${chunk.index}`);
        throw RETRYABLE_STATUS.has(res.status)
          ? new Error(`HTTP ${res.status}`)
          : new FatalHttpError(`HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      // A retry restarts the part, so its old count must leave the total.
      chunk.downloaded = 0;
      recountProgress(download);
      let position = chunk.start;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // The view is often a window into a larger buffer; slice those so the
        // offset we write at is the offset of the first byte we send.
        const exact = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength;
        const payload = exact ? value : value.slice();
        const length = payload.byteLength;

        // Offset is inside the part's own file, not the whole download.
        await callOffscreen(
          { type: 'WRITE', id: downloadId, index: chunk.index, position: position - chunk.start, buffer: payload },
          [payload.buffer]
        );

        position += length;
        if (position - chunk.start > expected) {
          throw new Error(`over-long part (${position - chunk.start}/${expected})`);
        }
        chunk.downloaded = position - chunk.start;
        recountProgress(download);
      }

      if (chunk.downloaded !== expected) {
        throw new Error(`short part (${chunk.downloaded}/${expected})`);
      }
      chunk.status = 'done';
      return 'ok';

    } catch (err) {
      if (signal.aborted && !(err instanceof FallbackError)) throw new AbortErrorFromAbort();

      // A 403/404 will survive every retry, but a plain GET sometimes works
      // where a Range request was refused — let the single path try.
      if (err instanceof FatalHttpError) throw new FallbackError(err.message);
      if (attempt === MAX_CHUNK_RETRIES) {
        chunk.status = 'error';
        throw new FallbackError(`part ${chunk.index} failed: ${err.message}`);
      }
      chunk.status = 'retrying';
      chunk.downloaded = 0;
      recountProgress(download);
      broadcastUpdate(downloadId);
      await sleep(retryDelay(attempt, res));
    }
  }
}

// The DOMException is not reliably instanceof Error across contexts; this keeps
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
