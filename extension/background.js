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
        fileBuffer = await chunkedDownload(downloadId, url, probe.contentLength);
      } catch (err) {
        if (!(err instanceof RangeIgnoreError)) throw err;
        // Server ignored Range headers → single connection fallback
        downloadInfo.chunks = [];
        downloadInfo.downloadedBytes = 0;
        downloadInfo.status = 'downloading';
        broadcastUpdate(downloadId);
        fileBuffer = await singleDownload(downloadId, url);
      }
    } else {
      // Single connection download (server doesn't support ranges)
      fileBuffer = await singleDownload(downloadId, url);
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
    downloadInfo.status = 'error';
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

// ─── PROBE URL ────────────────────────────────────────────────────────────
async function probeUrl(url) {
  let res;
  try {
    res = await fetch(url, { method: 'HEAD' });
    // A non-2xx HEAD (e.g. 405) won't carry real headers — fall to the GET probe.
    if (!res.ok) throw new Error('HEAD ' + res.status);
  } catch {
    // HEAD failed (CORS/opaque/405). Send a credentials GET for the first byte only.
    res = await fetch(url, { credentials: 'include' });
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
  return { contentLength, supportsRange, mimeType: contentType.split(';')[0], filename };
}

// ─── MULTI-THREADED CHUNKED DOWNLOAD ─────────────────────────────────────
async function chunkedDownload(downloadId, url, totalSize) {
  const download = activeDownloads.get(downloadId);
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
    const results = await Promise.all(chunks.map(chunk => downloadChunk(downloadId, url, chunk)));
    // Server ignored ranges → results are full-body reads, unusable. Fall back.
    if (results.includes('range-ignored')) throw new RangeIgnoreError();
  } finally {
    clearInterval(speedInterval);
  }

  // Assemble file
  const finalBuffer = new Uint8Array(totalSize);
  for (const chunk of chunks) {
    if (chunk.data) {
      finalBuffer.set(new Uint8Array(chunk.data), chunk.start);
    }
  }

  return finalBuffer.buffer;
}

class RangeIgnoreError extends Error {}

// ─── DOWNLOAD A SINGLE CHUNK ──────────────────────────────────────────────
async function downloadChunk(downloadId, url, chunk) {
  const download = activeDownloads.get(downloadId);
  if (!download) return;

  chunk.status = 'downloading';
  const maxRetries = 3;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'Range': `bytes=${chunk.start}-${chunk.end}` },
        credentials: 'include'
      });

      // Server must answer the byte range explicitly, or we'd assemble garbage.
      if (res.status === 200) return 'range-ignored';
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const buffers = [];
      let totalRead = 0;
      let lastReported = chunk.downloaded;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffers.push(value);
        totalRead += value.length;
        chunk.downloaded = totalRead;

        // Progress = previous attempt's bytes + this attempt's fresh bytes
        download.downloadedBytes += (totalRead - lastReported);
        lastReported = totalRead;
      }

      // Combine chunk buffers
      const combined = new Uint8Array(totalRead);
      let pos = 0;
      for (const buf of buffers) {
        combined.set(buf, pos);
        pos += buf.length;
      }
      chunk.data = combined.buffer;
      chunk.status = 'done';
      return 'ok';

    } catch (err) {
      chunk.status = 'retrying';
      if (attempt === maxRetries - 1) {
        chunk.status = 'error';
        throw new Error(`Chunk ${chunk.index} failed: ${err.message}`);
      }
      await sleep(500 * (attempt + 1));
    }
  }
}

// ─── SINGLE CONNECTION DOWNLOAD ───────────────────────────────────────────
async function singleDownload(downloadId, url) {
  const download = activeDownloads.get(downloadId);
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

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

  if (msg.type === 'CLEAR_COMPLETED') {
    for (const [id, d] of activeDownloads.entries()) {
      if (d.status === 'completed' || d.status === 'error') activeDownloads.delete(id);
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
