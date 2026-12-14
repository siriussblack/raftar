// Raftar Popup JS

const dlList = document.getElementById('dlList');
const emptyState = document.getElementById('emptyState');
const statActive = document.getElementById('statActive');
const statSpeed = document.getElementById('statSpeed');
const dotActive = document.getElementById('dotActive');
const urlInput = document.getElementById('urlInput');
const btnAdd = document.getElementById('btnAdd');
const btnClear = document.getElementById('btnClear');

let downloadsCache = {};

// ─── FORMAT HELPERS ───────────────────────────────────────────────────────
function fmtBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return (bytes / Math.pow(k, i)).toFixed(i > 1 ? 1 : 0) + ' ' + sizes[i];
}

function fmtSpeed(bps) {
  if (!bps || bps <= 0) return '—';
  return fmtBytes(bps) + '/s';
}

function fmtEta(seconds) {
  if (!seconds || seconds <= 0) return '';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.ceil(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function getFileIcon(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  const icons = {
    mp4: '🎬', mkv: '🎬', avi: '🎬', mov: '🎬', webm: '🎬',
    mp3: '🎵', flac: '🎵', wav: '🎵', aac: '🎵',
    jpg: '🖼', jpeg: '🖼', png: '🖼', gif: '🖼', webp: '🖼',
    pdf: '📄', doc: '📝', docx: '📝', txt: '📝',
    zip: '📦', rar: '📦', '7z': '📦', tar: '📦',
    exe: '⚙️', apk: '📱', dmg: '💿',
    iso: '💿'
  };
  return icons[ext] || '📥';
}

function getPercent(d) {
  if (!d.totalSize || d.totalSize === 0) return 0;
  return Math.min(100, Math.round((d.downloadedBytes / d.totalSize) * 100));
}

function getBadge(status) {
  const badges = {
    downloading: '<span class="dl-status-badge badge-downloading">⚡ Downloading</span>',
    completed: '<span class="dl-status-badge badge-completed">✅ Done</span>',
    error: '<span class="dl-status-badge badge-error">❌ Error</span>',
    probing: '<span class="dl-status-badge badge-probing">🔍 Probing</span>',
    saving: '<span class="dl-status-badge badge-saving">💾 Saving</span>',
    cancelled: '<span class="dl-status-badge badge-error">⏹ Cancelled</span>',
  };
  return badges[status] || `<span class="dl-status-badge badge-probing">${status}</span>`;
}

// Escape anything that ends up in innerHTML (filenames and errors come from
// remote servers — treat as untrusted).
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// ─── RENDER DOWNLOADS ─────────────────────────────────────────────────────
function renderDownloads(downloads) {
  downloadsCache = {};
  downloads.forEach(d => downloadsCache[d.id] = d);

  // Stats
  const active = downloads.filter(d => d.status === 'downloading').length;
  const totalSpeed = downloads.filter(d => d.status === 'downloading').reduce((s, d) => s + (d.speed || 0), 0);

  statActive.textContent = active;
  statSpeed.textContent = fmtSpeed(totalSpeed);
  dotActive.className = `stat-dot active${active > 0 ? '' : ' inactive'}`;

  if (downloads.length === 0) {
    emptyState.style.display = 'flex';
    // Clear existing cards
    Array.from(dlList.children).forEach(c => {
      if (c !== emptyState) c.remove();
    });
    return;
  }

  emptyState.style.display = 'none';

  // Sort: downloading first, then completed, then errors
  const sorted = [...downloads].sort((a, b) => {
    const order = { downloading: 0, probing: 1, saving: 2, completed: 3, error: 4, cancelled: 5 };
    return (order[a.status] ?? 5) - (order[b.status] ?? 5);
  });

  // Remove cards no longer in list
  const currentIds = new Set(sorted.map(d => d.id));
  Array.from(dlList.querySelectorAll('.dl-card')).forEach(card => {
    if (!currentIds.has(card.dataset.id)) card.remove();
  });

  // Update or create cards
  sorted.forEach((d, idx) => {
    let card = dlList.querySelector(`.dl-card[data-id="${d.id}"]`);
    const pct = getPercent(d);
    const isComplete = d.status === 'completed';
    const isError = d.status === 'error' || d.status === 'cancelled';
    const isRunning = d.status === 'downloading' || d.status === 'saving' || d.status === 'probing';

    if (!card) {
      card = document.createElement('div');
      card.className = `dl-card status-${d.status}`;
      card.dataset.id = d.id;
      dlList.appendChild(card);
    }

    card.className = `dl-card status-${d.status}`;

    // Build chunk bars
    let chunkBarsHtml = '';
    if (d.chunks && d.chunks.length > 0) {
      chunkBarsHtml = `
        <div class="chunks-wrap">
          ${d.chunks.map(c => {
            const chunkPct = c.total > 0 ? Math.min(100, (c.downloaded / c.total) * 100) : 0;
            return `<div class="chunk-bar"><div class="chunk-fill ${c.status === 'done' ? 'done' : ''}" style="width:${chunkPct}%"></div></div>`;
          }).join('')}
        </div>`;
    }

    const sizeInfo = d.totalSize > 0
      ? `${fmtBytes(d.downloadedBytes)} / ${fmtBytes(d.totalSize)}`
      : `${fmtBytes(d.downloadedBytes)}`;

    card.innerHTML = `
      <div class="dl-top">
        <div class="dl-icon">${getFileIcon(d.filename)}</div>
        <div class="dl-info">
          <div class="dl-name" title="${esc(d.filename)}">${esc(d.filename)}</div>
          <div class="dl-meta">
            <span class="dl-size">${sizeInfo}</span>
            ${d.status === 'downloading' ? `<span class="dl-speed">⚡ ${fmtSpeed(d.speed)}</span>` : ''}
            ${d.eta && d.status === 'downloading' ? `<span class="dl-eta">ETA: ${fmtEta(d.eta)}</span>` : ''}
            ${isError ? `<span style="color:var(--c-error)">❌ ${esc(d.error) || 'Failed'}</span>` : ''}
          </div>
        </div>
        ${isRunning ? '<button class="dl-cancel" data-cancel="1" title="Cancel">✕</button>' : ''}
        ${getBadge(d.status)}
      </div>
      <div class="dl-progress-wrap">
        <div class="dl-progress-bar ${isComplete ? 'completed' : isError ? 'error' : ''}"
             style="width:${pct}%"></div>
      </div>
      ${chunkBarsHtml}
      <div class="dl-percent">
        ${d.status === 'downloading' ? `${d.chunks?.length > 1 ? `<span style="color:var(--c-muted);font-size:9px">${d.chunks.length} parallel threads</span> · ` : ''}` : ''}
        <span>${pct}%</span>
      </div>
    `;
  });
}

// ─── FETCH FROM BACKGROUND ───────────────────────────────────────────────
function fetchDownloads() {
  chrome.runtime.sendMessage({ type: 'GET_DOWNLOADS' }, (res) => {
    if (res && res.downloads) renderDownloads(res.downloads);
  });
}

// ─── LISTEN FOR LIVE UPDATES ─────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'DOWNLOAD_UPDATE') {
    // Merge update into cache and re-fetch
    fetchDownloads();
  }
});

// Card buttons are re-rendered on every poll, so delegate from the list.
dlList.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-cancel]');
  if (!btn) return;
  const card = btn.closest('.dl-card');
  if (!card) return;
  btn.disabled = true;
  chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD', id: card.dataset.id }, () => fetchDownloads());
});

// ─── ACTIONS ─────────────────────────────────────────────────────────────
btnAdd.addEventListener('click', () => {
  const url = urlInput.value.trim();
  if (!url) return;
  chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', url }, () => {
    urlInput.value = '';
    setTimeout(fetchDownloads, 300);
  });
});

urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnAdd.click();
});

btnClear.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'CLEAR_COMPLETED' }, () => fetchDownloads());
});

// ─── INIT ─────────────────────────────────────────────────────────────────
fetchDownloads();
setInterval(fetchDownloads, 1000); // Poll every second for live updates
