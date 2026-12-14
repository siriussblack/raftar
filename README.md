# Raftar — Download Accelerator

A Chrome (Manifest V3) download accelerator that runs entirely inside the
extension. A file is split into byte ranges and fetched over 8 connections at
once, with live speed, ETA and per-connection progress in the popup.

Free and open source. No companion app, no account, no telemetry.

**Not affiliated with Tonec Inc. or its product Internet Download Manager (IDM).**
"IDM-style" is used descriptively only.

## Features

- **8 parallel `Range` connections** per download, with live speed, ETA and a bar
  per connection in the popup.
- **Writes to disk, not to memory.** Every range is written to its own OPFS part
  file, so file size is not capped by the worker's heap.
- **Automatic single-connection fallback** for servers that lie about ranges,
  answer 403 to `Range`, or hand back short parts.
- **Retries that respect the server:** exponential backoff, `Retry-After`
  honoured, retries for 408/425/429/5xx, no pointless retry on 403/404/410.
- **Cancel** any download mid-flight from its card.
- **Integrity:** every part length-checked, the assembled length checked against
  `Content-Length`, and `If-Range` sent so a mirror switching builds is refused
  rather than stitched in.
- **Takes over real downloads** instead of asking you to paste links — files
  under 1 MB and hosts without range support stay with Chrome.
- **Nothing external:** no companion app, no account, no telemetry. MIT.

## Install

    chrome://extensions → Developer mode → Load unpacked → this folder

Then browse normally, or paste a URL into the popup.

## Status — read this before trusting it

v1.2.0 is honest about its limits.

Verified in real Chrome with a real file and a hash taken independently with
`curl`:

| Test | Result |
| --- | --- |
| 10 MB over 8 parallel connections | 10485760 bytes, sha256 matches |
| 1 MB single connection | 1048576 bytes, sha256 matches |
| DONE timing | completion fires only after `chrome.downloads` reports `complete` |
| Hostile host (429, 403 on Range, short parts, 500s) | falls back to single connection and still saves exact bytes |
| 24 MB onto disk through OPFS part files | 25165824 bytes, sha256 matches, no full-file buffer |
| Same download repeated | second file identical byte-for-byte, sha256 equal |
| OPFS after both runs | zero part files left, storage usage back to 0 B |
| Cancel mid-download | stops, reports Cancelled, writes nothing |

Not verified:

- A run above ~100 MB. The test host rate-limited the IP to 20 KB/s and the
  reference `curl` timed out; this is the host, not the extension, but it is
  unproven either way.
- Resuming after a service-worker eviction. Job state lives in the worker's
  memory for now.

Fixed in 1.1.0, each with a harness test that fails without the fix:

- One `AbortController` per download, aborted on the first failure, so no lane
  keeps fetching under an ERROR badge and the bar stops where it stopped.
- Exponential backoff with `Retry-After` honouring (capped), retries for
  408/425/429/5xx, and a single-connection fallback when the parallel path
  cannot finish — a 403 on `Range` that would serve a plain `GET` now succeeds.
- Every part length-checked before assembly, and the assembled length checked
  against `Content-Length`. A short read is an error, not a green badge.
- Progress derived from bytes actually held, so a retry no longer walks it
  backwards.
- `If-Range: <ETag|Last-Modified>` on every part, so a mirror serving a
  different build is refused instead of stitched into the middle of a file.

- Ranges are written straight to OPFS part files, so the worker heap no longer
  limits file size and the old 2 GB `MAX_MEMORY` ceiling is gone. One file per
  segment, each capped well under the ~2 GB point where a single OPFS file
  starts failing silently; the finished file is a Blob over those part handles.
- Cancel button per download.

Still open:

1. Jobs live in worker memory only: an eviction mid-download loses the job with
   no resume, and the part files are only swept on the next run's discard.
2. A file above ~100 MB has not been run end to end — the host available while
   building this rate-limited the IP. Nothing in the design is size-bounded any
   more, but "not size-bounded" and "tested at size" are different claims.

See `NOTICES.md` for the projects whose published measurements shaped this plan.

## What a run looks like

Parts are written to the extension's own OPFS directory, assembled into a Blob
that references them on disk, handed to `chrome.downloads`, and deleted once
Chrome reports the write complete. The UI shows `📡 Probing` → `⚡ Downloading`
→ `💾 Saving` → `✅ Done`; `Saving` is the honest wait for the disk, and `Done`
only ever follows Chrome's own `complete` event.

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
servers, a 405-on-HEAD host, chunk assembly, short/429/403/500/404 behaviour, progress accounting, cancel,
OPFS part lifecycle (mocked in memory) and the part/lane split. It passes
30/30. It is not sufficient on its own: the sandbox provides Node's globals, so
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
