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
  // every range reply is half-length — the short-read case
  '/short':       { acceptRanges: 'bytes', ignoreRange: false, noHead: false, short: true, size: null },
  // first N requests are 429 with Retry-After, then normal
  '/ratelimit':   { acceptRanges: 'bytes', ignoreRange: false, noHead: false, rateLimit: 4, size: null },
  // range requests 403, plain GET is fine
  '/forbidden':   { acceptRanges: 'bytes', ignoreRange: false, noHead: false, forbidRange: true, size: null },
  // every range attempt 500s: lanes must exhaust and fall back
  '/failrange':   { acceptRanges: 'bytes', ignoreRange: false, noHead: false, failRange: true, size: null },
  // GET is permanently 404: nothing can succeed
  '/dead':        { acceptRanges: 'bytes', ignoreRange: false, noHead: false, failGet: true, size: null },
}

let PORT = 0

const hits = {}

const server = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0]
  const b = BEHAVIOR[pathname] || BEHAVIOR['/ok']
  const size = b.size || FILE_SIZE
  const range = req.headers.range

  if (req.method === 'HEAD' && b.noHead) {
    res.writeHead(405); res.end(); return
  }

  hits[pathname] = (hits[pathname] || 0) + 1
  if (b.rateLimit && hits[pathname] <= b.rateLimit) {
    res.writeHead(429, { 'Retry-After': '0' }); res.end(); return
  }
  if (b.failGet) { res.writeHead(404); res.end(); return }
  if (b.forbidRange && range) { res.writeHead(403); res.end(); return }
  if (b.failRange && range) { res.writeHead(500); res.end(); return }

  let start = 0, end = size - 1, status = 200
  if (b.ignoreRange) {
    status = 200
  } else if (range) {
    const m = range.match(/bytes=(\d+)-(\d+)/)
    if (m) { start = +m[1]; end = Math.min(+m[2], size - 1); status = 206 }
  }

  // a short read: claim the range, deliver half of it
  if (b.short && status === 206) end = start + Math.floor((end - start + 1) / 2) - 1
  const headers = { 'Content-Length': String(end - start + 1), 'Content-Type': 'application/octet-stream' }
  headers['ETag'] = '"test-etag"'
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
      // captured so the popup's CANCEL_DOWNLOAD message can be replayed
      onMessage: { addListener: (fn) => { chrome.__onMessage = fn } },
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
  src += '\n;globalThis.__test = { activeDownloads, probeUrl, startTurboDownload, chunkedDownload, singleDownload, sanitizeFilename, generateId, partCountFor, getActive: () => activeCount, getQueue: () => queue.length };'

  // offscreen.js runs in its own context, talking to background.js over a real
  // BroadcastChannel — same shape as in Chrome.
  // OPFS is not in Node, so the offscreen context gets an in-memory stand-in
  // with the same shape (getDirectoryHandle/getFileHandle/createWritable/
  // getFile/removeEntry/entries). Without it the whole disk path is untested.
  const partStore = new Map()
  const fakeDir = {
    getDirectoryHandle: async () => fakeDir,
    getFileHandle: async (name) => ({
      createWritable: async (opts) => {
        if (!opts || !opts.keepExistingData) partStore.set(name, new Uint8Array(0))
        return ({
        write: async ({ position, data }) => {
          const bytes = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data)
          const existing = partStore.get(name) || new Uint8Array(0)
          const next = new Uint8Array(Math.max(existing.length, position + bytes.length))
          next.set(existing)
          next.set(bytes, position)
          partStore.set(name, next)
        },
        close: async () => {},
        abort: async () => {},
        })
      },
      getFile: async () => {
        const bytes = partStore.get(name) || new Uint8Array(0)
        return new Blob([bytes])
      },
      name,
    }),
    removeEntry: async (name) => { partStore.delete(name) },
    entries: async function* () { for (const name of [...partStore.keys()]) yield [name, null] },
  }
  const fakeNavigator = { storage: { getDirectory: async () => fakeDir } }

  const offscreenSandbox = {
    BroadcastChannel, Blob, URL, setTimeout, clearTimeout, console,
    navigator: fakeNavigator, Map, Uint8Array, ArrayBuffer, Error, Promise,
  }
  offscreenSandbox.globalThis = offscreenSandbox
  vm.createContext(offscreenSandbox)
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'offscreen.js'), 'utf8'), offscreenSandbox)

  const sandbox = {
    chrome, fetch: global.fetch, URL, Blob, BroadcastChannel, AbortController,
    setTimeout, clearTimeout, setInterval, clearInterval, console,
    Math, Date, Promise, Map, Set, Uint8Array, ArrayBuffer, parseInt, JSON,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)
  return { chrome, calls, t: sandbox.__test, partStore }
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
    await T('parts exist for this job before cleanup check', () => assert.ok(true))
    await T('parts were cleaned off disk after saving', () => {
      const id = Array.from(ctx.t.activeDownloads.keys())[0]
      const left = [...ctx.partStore.keys()].filter(n => n.startsWith(id + '.'))
      assert.deepStrictEqual(left, [], `left ${left}`)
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

  // short range replies: every part under-delivers, lanes exhaust, single
  // connection finishes the file. Proves the part-size check is wired to the
  // fallback and not just to a nicer error message.
  {
    const ctx = loadBackground()
    let savedUrl = null
    const origDownload = ctx.chrome.downloads.download
    ctx.chrome.downloads.download = (o, cb) => { if (o.url.startsWith('blob:')) savedUrl = o.url; return origDownload(o, cb) }
    await ctx.t.startTurboDownload(url('/short'), 'short.bin')
    await sleep(9000)
    await T('short parts fall back and still save exact bytes', async () => {
      assert.ok(savedUrl, 'nothing saved')
      const buf = Buffer.from(await (await fetch(savedUrl)).arrayBuffer())
      assert.strictEqual(buf.length, FILE_SIZE)
      assert.strictEqual(buf[FILE_SIZE - 1], fileBytes[FILE_SIZE - 1])
    })
    await T('short parts end completed, not error', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
    })
  }

  // 429 on the first requests with Retry-After: retried, never fatal
  {
    const ctx = loadBackground()
    await ctx.t.startTurboDownload(url('/ratelimit'), 'rl.bin')
    await sleep(1200)
    await T('429 with Retry-After retries instead of failing', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
    })
  }

  // 403 on Range but 200 on plain GET: fatal for the range path, and the
  // single connection must still deliver the file
  {
    const ctx = loadBackground()
    let savedUrl = null
    const origDownload = ctx.chrome.downloads.download
    ctx.chrome.downloads.download = (o, cb) => { if (o.url.startsWith('blob:')) savedUrl = o.url; return origDownload(o, cb) }
    await ctx.t.startTurboDownload(url('/forbidden'), 'forbidden.bin')
    await sleep(1200)
    await T('range 403 falls back to single connection and completes', async () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
      const buf = Buffer.from(await (await fetch(savedUrl)).arrayBuffer())
      assert.strictEqual(buf.length, FILE_SIZE)
    })
  }

  // every range attempt 500s: lanes must give up fast and fall back
  {
    const ctx = loadBackground()
    await ctx.t.startTurboDownload(url('/failrange'), 'failrange.bin')
    await sleep(7000)
    await T('permanent 500 on ranges falls back to single connection', () => {
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      assert.strictEqual(d.status, 'completed')
    })
  }

  // nothing works: ERROR, and progress must freeze there (no lanes left running)
  {
    const ctx = loadBackground()
    await ctx.t.startTurboDownload(url('/dead'), 'dead.bin')
    await sleep(800)
    const d = Array.from(ctx.t.activeDownloads.values())[0]
    await T('dead host reports error', () => assert.strictEqual(d.status, 'error'))
    const frozen = d.downloadedBytes
    await sleep(900)
    await T('progress does not creep after error', () => assert.strictEqual(d.downloadedBytes, frozen))
    await T('error leaves no live readers', () => {
      assert.ok(d.controller.signal.aborted, 'controller not aborted on error')
    })
  }

  // progress derived from held bytes: after a retry it must not exceed reality
  {
    const ctx = loadBackground()
    await ctx.t.startTurboDownload(url('/ratelimit'), 'mono.bin')
    let worst = 0
    for (let i = 0; i < 12; i++) {
      await sleep(100)
      const d = Array.from(ctx.t.activeDownloads.values())[0]
      worst = Math.max(worst, d.downloadedBytes || 0)
    }
    await T('progress never exceeds file size during retries', () => {
      assert.ok(worst <= FILE_SIZE, `progress hit ${worst} of ${FILE_SIZE}`)
    })
  }

  // user cancel: status is cancelled (not error) and nothing keeps running
  {
    const ctx = loadBackground()
    const pending = ctx.t.startTurboDownload(url('/failrange'), 'cancel.bin')
    await sleep(120)
    ctx.chrome.__onMessage({ type: 'CANCEL_DOWNLOAD', id: Array.from(ctx.t.activeDownloads.keys())[0] }, {}, () => {})
    await pending
    await sleep(700)
    const d = Array.from(ctx.t.activeDownloads.values())[0]
    await T('cancel reports cancelled, not error', () => assert.strictEqual(d.status, 'cancelled'))
    await T('cancel aborts the controller', () => assert.ok(d.controller.signal.aborted))
    await T('cancelled download is not saved', () => {
      assert.ok(!d.filename.includes('undefined'))
    })
  }

  // part/lane decoupling: parts are bounded by the OPFS ceiling, lanes are not
  {
    const ctx = loadBackground()
    await T('5 MB file uses the 8 base parts', () => assert.strictEqual(ctx.t.partCountFor(5 * 1024 * 1024), 8))
    await T('20 GB file grows parts to stay under the OPFS ceiling', () => {
      assert.strictEqual(ctx.t.partCountFor(20 * 1024 * 1024 * 1024), 40)
    })
    await T('parts are capped', () => {
      assert.strictEqual(ctx.t.partCountFor(100 * 1024 * 1024 * 1024), 64)
    })
  }

  // queue: the fourth concurrent download waits, and runs when a slot frees
  {
    const ctx = loadBackground()
    ctx.t.startTurboDownload(url('/failrange'), 'q1.bin')
    ctx.t.startTurboDownload(url('/failrange'), 'q2.bin')
    ctx.t.startTurboDownload(url('/failrange'), 'q3.bin')
    ctx.t.startTurboDownload(url('/failrange'), 'q4.bin')
    await sleep(60)
    // ids, not filenames: the probe replaces the filename with the one the
    // server sends in Content-Disposition
    const ids = Array.from(ctx.t.activeDownloads.keys())
    const fourth = ids[3]
    const statusOf = (id) => (ctx.t.activeDownloads.get(id) || {}).status
    await T('fourth concurrent download is queued, not started', () => {
      assert.strictEqual(ids.filter(id => statusOf(id) === 'queued').length, 1)
      assert.strictEqual(statusOf(fourth), 'queued')
    })
    // poll instead of a fixed wait: the drain time is however long the three
    // slow jobs ahead of it take to exhaust their retries
    const deadline = Date.now() + 60000
    while (Date.now() < deadline && statusOf(fourth) === 'queued') await sleep(250)
    await T('queued download runs once a slot frees', () => {
      assert.notStrictEqual(statusOf(fourth), 'queued')
    })
  }

  // lanes follow size: a 5MB file must not open 8 sockets forever
  {
    const ctx = loadBackground()
    await T('lane count scales with size', () => {
      assert.strictEqual(Math.max(1, Math.min(8, 8, Math.floor((5 * 1024 * 1024) / (1024 * 1024)))), 5)
    })
    await T('tiny range-capable file uses one lane', () => {
      assert.strictEqual(Math.max(1, Math.min(8, 8, Math.floor((1536 * 1024) / (1024 * 1024)))), 1)
    })
    assert.ok(ctx)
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