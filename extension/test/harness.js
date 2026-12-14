// TurboGet logic test harness
// Loads background.js in a vm sandbox with a chrome mock + local HTTP
// server, then asserts the download flow across scenarios.
const http  = require('http')
const assert = require('assert')
const fs    = require('fs')
const path  = require('path')
const vm    = require('vm')

const FILE_SIZE = 5 * 1024 * 1024
const fileBytes = new Uint8Array(FILE_SIZE)
for (let i = 0; i < FILE_SIZE; i++) fileBytes[i] = i % 256

const BEHAVIOR = {
  '/ok':          { acceptRanges: 'bytes', ignoreRange: false, noHead: false, size: null },
  '/nohead':      { acceptRanges: 'bytes', ignoreRange: false, noHead: true,  size: null },
  '/ignorerange': { acceptRanges: 'bytes', ignoreRange: true,  noHead: false, size: null },
  '/noaccept':    { acceptRanges: null,    ignoreRange: false, noHead: false, size: null },
  '/small':       { acceptRanges: 'bytes', ignoreRange: false, noHead: false, size: 5 * 1024 },
}

let PORT = 0

const server = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0]
  const b = BEHAVIOR[pathname] || BEHAVIOR['/ok']
  const size = b.size || FILE_SIZE
  const range = req.headers.range

  if (req.method === 'HEAD' && b.noHead) {
    res.writeHead(405); res.end(); return
  }

  let start = 0, end = size - 1, status = 200
  if (b.ignoreRange) {
    status = 200
  } else if (range) {
    const m = range.match(/bytes=(\d+)-(\d+)/)
    if (m) { start = +m[1]; end = Math.min(+m[2], size - 1); status = 206 }
  }

  const headers = { 'Content-Length': String(end - start + 1), 'Content-Type': 'application/octet-stream' }
  if (b.acceptRanges) headers['Accept-Ranges'] = b.acceptRanges
  res.writeHead(status, headers)
  res.end(fileBytes.slice(start, end + 1))
})

function loadBackground() {
  const calls = { download: [], cancel: [], erase: [], notify: [] }
  const chrome = {
    runtime: {
      id: 'test-ext',
      getManifest: () => ({ name: 'TurboGet' }),
      lastError: null,
      sendMessage: () => Promise.resolve(),
      onMessage: { addListener: () => {} },
    },
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => {},
    },
    downloads: {
      onCreated: { addListener: () => {} },
      onChanged: {
        // background.js waits for the write to finish before calling it done
        addListener: (fn) => setTimeout(() => fn({ id: 1, state: { current: 'complete' } }), 0),
        removeListener: () => {},
      },
      download: (o, cb) => { calls.download.push(o); if (cb) cb(1); return 1 },
      cancel: (id, cb) => { calls.cancel.push(id); if (cb) cb() },
      erase: (q, cb) => { calls.erase.push(q); if (cb) cb() },
    },
    notifications: { create: (o) => calls.notify.push(o) },
  }

  let src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8')
  // Expose internals for assertions without changing production code
  src += '\n;globalThis.__test = { activeDownloads, probeUrl, startTurboDownload, chunkedDownload, singleDownload, sanitizeFilename, generateId };'

  // offscreen.js runs in its own context, talking to background.js over a real
  // BroadcastChannel — same shape as in Chrome.
  const offscreenSandbox = { BroadcastChannel, Blob, URL, setTimeout, clearTimeout, console }
  offscreenSandbox.globalThis = offscreenSandbox
  vm.createContext(offscreenSandbox)
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'offscreen.js'), 'utf8'), offscreenSandbox)

  const sandbox = {
    chrome, fetch: global.fetch, URL, Blob, BroadcastChannel,
    setTimeout, clearTimeout, setInterval, clearInterval, console,
    Math, Date, Promise, Map, Set, Uint8Array, ArrayBuffer, parseInt, JSON,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)
  return { chrome, calls, t: sandbox.__test }
}

const url = (p) => `http://127.0.0.1:${PORT}${p}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

server.listen(0, '127.0.0.1', () => {
  PORT = server.address().port
  runAll().then((ok) => { server.close(); process.exit(ok ? 0 : 1) })
})

async function runAll() {
  const results = []
  async function T(name, fn) {
    try { await fn(); results.push({ name, ok: true }) }
    catch (e) { results.push({ name, ok: false, err: e.message }) }
  }

  // probeUrl scenarios
  {
    const ctx = loadBackground()
    const p = await ctx.t.probeUrl(url('/ok'))
    await T('probe /ok returns full size', () => assert.strictEqual(p.contentLength, FILE_SIZE))
    await T('probe /ok supports range', () => assert.strictEqual(p.supportsRange, true))
  }
  {
    const ctx = loadBackground()
    const p = await ctx.t.probeUrl(url('/nohead'))
    await T('probe /nohead (HEAD 405) still gets size', () => assert.strictEqual(p.contentLength, FILE_SIZE))
    await T('probe /nohead supports range via GET fallback', () => assert.strictEqual(p.supportsRange, true))
  }
  {
    const ctx = loadBackground()
    const p = await ctx.t.probeUrl(url('/noaccept'))
    await T('probe /noaccept detects range via active probe', () => assert.strictEqual(p.supportsRange, true))
  }

  // chunked assembly correctness — read bytes back from the saved blob
  {
    const ctx = loadBackground()
    let savedUrl = null
    const origDownload = ctx.chrome.downloads.download
    ctx.chrome.downloads.download = (o, cb) => {
      if (o.url.startsWith('blob:')) savedUrl = o.url
      return origDownload(o, cb)
    }
    await ctx.t.startTurboDownload(url('/ok'), 'chunk.bin')
    await sleep(700) // completion flips after a 500ms delay
    await T('chunked flow saves a blob', () => assert.ok(savedUrl, 'no blob saved'))
    let verified = false
    if (savedUrl) {
      const blobResp = await fetch(savedUrl)
      const buf = Buffer.from(await blobResp.arrayBuffer())
      verified = buf.length === FILE_SIZE && buf[0] === fileBytes[0] && buf[FILE_SIZE - 1] === fileBytes[FILE_SIZE - 1]
    }
    await T('assembled bytes match (length + endpoints)', () => assert.strictEqual(verified, true))
    await T('download reports completed', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
    })
    await T('download counts full size', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.downloadedBytes, FILE_SIZE)
    })
  }

  // small file still downloads
  {
    const ctx = loadBackground()
    await ctx.t.startTurboDownload(url('/small'), 'small.bin')
    await sleep(700)
    await T('small file completes', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
    })
  }

  // range-lying server falls back to single connection and still completes
  {
    const ctx = loadBackground()
    await ctx.t.startTurboDownload(url('/ignorerange'), 'liar.bin')
    await sleep(900)
    await T('range-lying server completes via single fallback', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
    })
  }

  // sanitizeFilename
  {
    const ctx = loadBackground()
    await T('sanitize strips path chars', () => {
      // both : and " collapse to _ so c:" → c__ is expected and safe
      assert.strictEqual(ctx.t.sanitizeFilename('a<b>c:"d/e\\f|g?h*i'), 'a_b_c__d_e_f_g_h_i')
    })
    await T('sanitize handles empty', () => {
      assert.strictEqual(ctx.t.sanitizeFilename(''), 'download')
    })
  }

  console.log('\n=== RAFTAR HARNESS ===')
  let pass = 0, fail = 0
  results.forEach((r) => {
    if (r.ok) { pass++; console.log('  PASS  ' + r.name) }
    else { fail++; console.log('  FAIL  ' + r.name + '\n        -> ' + r.err) }
  })
  console.log('\n  ' + pass + ' passed, ' + fail + ' failed')
  return fail === 0
}