// Offscreen document — the only context that has a blob URL and a disk.
//
// Two jobs:
//   1. SAVE_BLOB — single-connection path: mint an object URL from one buffer.
//   2. parts     — parallel path: own the bytes on disk, never in memory.
//
// chrome.downloads is NOT available here, so the service worker still saves;
// this document only ever hands back a URL.
//
// Over a BroadcastChannel, not chrome.runtime.sendMessage: messaging
// JSON-serialises and would flatten an ArrayBuffer into "{}", which is how a
// file once saved as 15 bytes of "[object Object]".
//
// One part file per segment, never one file for the whole download: growing a
// single OPFS file past roughly 2 GB fails silently — truncate() reports no
// error and leaves the file empty.
const DIR_NAME = 'raftar-parts';
const channel = new BroadcastChannel('raftar-parts');

// job id → Map(index → { file, writable })
const jobs = new Map();

async function partsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR_NAME, { create: true });
}

async function begin(id, count) {
  const dir = await partsDir();
  const handles = new Map();
  const existing = [];
  for (let index = 0; index < count; index++) {
    const file = await dir.getFileHandle(`${id}.${index}.part`, { create: true });
    // keepExistingData off: this document is the only writer, and a resumed
    // part must not keep stale tail bytes past the resume offset.
    handles.set(index, { file, writable: await file.createWritable({ keepExistingData: false }) });
    let size = 0;
    try { size = (await file.getFile()).size; } catch { size = 0; }
    existing.push(size);
  }
  jobs.set(id, handles);
  return { count, existing };
}

async function write(id, index, position, buffer) {
  const handles = jobs.get(id);
  const entry = handles && handles.get(index);
  if (!entry) throw new Error(`no part ${index} for job ${id}`);
  await entry.writable.write({ type: 'write', position, data: buffer });
  return buffer.byteLength;
}

// Chrome pulls the blob asynchronously — the URL must outlive the handoff.
async function assemble(id, count, mimeType) {
  const handles = jobs.get(id);
  if (!handles) throw new Error(`no job ${id}`);
  const parts = [];
  for (let index = 0; index < count; index++) {
    await handles.get(index).writable.close();
    parts.push(await handles.get(index).file.getFile());
  }
  // The MIME type matters: Chrome rewrites the extension of an untyped blob,
  // so disk.iso would save as disk.txt.
  const url = URL.createObjectURL(new Blob(parts, { type: mimeType || 'application/octet-stream' }));
  setTimeout(() => URL.revokeObjectURL(url), 300000);
  return { url };
}

async function discard(id) {
  const handles = jobs.get(id);
  if (handles) {
    for (const entry of handles.values()) {
      try { await entry.writable.close(); } catch { /* already closed */ }
    }
    jobs.delete(id);
  }
  const dir = await partsDir();
  for await (const [name] of dir.entries()) {
    if (name.startsWith(`${id}.`)) {
      try { await dir.removeEntry(name); } catch { /* still held; next sweep */ }
    }
  }
}

channel.addEventListener('message', async (e) => {
  const msg = e.data;
  if (!msg || !msg.type) return;

  try {
    let payload;
    if (msg.type === 'SAVE_BLOB') {
      const url = URL.createObjectURL(new Blob([msg.buffer], { type: msg.mimeType }));
      setTimeout(() => URL.revokeObjectURL(url), 300000);
      payload = { url };
    } else if (msg.type === 'BEGIN') payload = await begin(msg.id, msg.count);
    else if (msg.type === 'WRITE') payload = await write(msg.id, msg.index, msg.position, msg.buffer);
    else if (msg.type === 'ASSEMBLE') payload = await assemble(msg.id, msg.count, msg.mimeType);
    else if (msg.type === 'DISCARD') payload = await discard(msg.id);
    else return;
    channel.postMessage({ nonce: msg.nonce, payload });
  } catch (err) {
    channel.postMessage({ nonce: msg.nonce, error: err.message });
  }
});
