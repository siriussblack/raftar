// Offscreen document — the only context that has URL.createObjectURL.
// chrome.downloads is NOT available here, so the service worker does the saving.
// This document's whole job is minting the blob URL.
//
// The assembled bytes arrive over a BroadcastChannel rather than
// chrome.runtime.sendMessage: extension messaging JSON-serialises its payload,
// which flattens an ArrayBuffer into "{}" (the file would save as "[object Object]").
const blobChannel = new BroadcastChannel('raftar-blob');

blobChannel.addEventListener('message', (e) => {
  const msg = e.data;
  if (!msg || msg.type !== 'SAVE_BLOB') return;

  try {
    const url = URL.createObjectURL(new Blob([msg.buffer], { type: msg.mimeType }));
    // Chrome pulls the blob asynchronously — keep the URL alive well past the handoff.
    setTimeout(() => URL.revokeObjectURL(url), 300000);
    blobChannel.postMessage({ id: msg.id, url });
  } catch (err) {
    blobChannel.postMessage({ id: msg.id, error: err.message });
  }
});
