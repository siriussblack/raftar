# Raftar — Download Accelerator

A Chrome (Manifest V3) download accelerator that runs entirely inside the
extension. A file is split into byte ranges and fetched over 8 connections at
once, with live speed, ETA and per-connection progress in the popup.

Free and open source. No companion app, no account, no telemetry.

**Not affiliated with Tonec Inc. or its product Internet Download Manager (IDM).**
"IDM-style" is used descriptively only.

## Status — read this before trusting it

v1.0.0 is honest about its limits.

Verified in real Chrome with a real file and a hash taken independently with
`curl`:

| Test | Result |
| --- | --- |
| 10 MB over 8 parallel connections | 10485760 bytes, sha256 matches |
| 1 MB single connection | 1048576 bytes, sha256 matches |
| DONE timing | completion fires only after `chrome.downloads` reports `complete` |

Not verified:

- A run above ~100 MB. The test host rate-limited the IP to 20 KB/s and the
  reference `curl` timed out; this is the host, not the extension, but it is
  unproven either way.
- Resuming after a service-worker eviction. Job state lives in the worker's
  memory for now.

Known open issues, tracked here rather than hidden:

1. No `AbortController` — one failed range leaves the other 7 fetching, so the
   progress bar climbs after the ERROR state.
2. A 4xx is fatal: three immediate retries, no backoff, no `Retry-After`, no
   single-connection fallback. One 429 ends the download.
3. The whole file is buffered in the service worker, and `MAX_MEMORY` is 2 GB —
   larger than the worker heap, so a big enough file OOMs before the
   hand-back-to-Chrome branch is reached.
4. Retry accounting double-counts, so progress can run backwards after a retry.

Fixing 3 properly means writing ranges to OPFS part files instead of memory.
See `NOTICES.md` for the projects whose published measurements shaped that plan.

## Install

    chrome://extensions → Developer mode → Load unpacked → this folder

Then click the toolbar icon and paste a URL, or just download normally — any
download whose server supports byte ranges and whose size is over 1 MB is taken
over automatically. Small files and dead-range servers stay with native Chrome.

## How it works

    service worker      coordinator: intercept, probe, notify, save
    offscreen document  mints the object URL (a worker has no createObjectURL)
    BroadcastChannel    carries the bytes (structured clone; sendMessage flattens
                        an ArrayBuffer into "{}", which is how a file once saved
                        as 15 bytes of "[object Object]")

Range support is probed before a takeover. A server that lies about ranges
(answers 200 to a Range request) falls back to a single connection instead of
assembling garbage. Chunk boundaries are byte-exact and the final length is
checked against `Content-Length` before the file is written.

## Tests

    node test/harness.js

A Node/vm harness with a local HTTP server covering probe paths, range-lying
servers, a 405-on-HEAD host, chunk assembly and filename sanitising. It passes
13/13. It is not sufficient on its own: the sandbox provides Node's globals, so
it once stayed green while every real save threw — hence the real-Chrome row in
the table above.

## Design references

No third-party code is copied. These were read for design and for their
published failure measurements; credit where it belongs:

- [atillayurtseven/turbo-internet-download-manager](https://github.com/atillayurtseven/turbo-internet-download-manager)
  — the offscreen-engine shape, and the finding that a single OPFS file fails
  silently past ~2 GB.
- [baobao1044/down-faster](https://github.com/baobao1044/down-faster) —
  `ARCHITECTURE.md` on MV3 constraints and writing ranges straight to OPFS.
- [inbasic/turbo-download-manager-v2](https://github.com/inbasic/turbo-download-manager-v2)
  — long-running extension-only download manager, MPL-2.0.

## Licence

MIT — see `LICENSE`. Privacy policy in `PRIVACY.md`.
