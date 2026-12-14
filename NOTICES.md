# Notices

## Own licence

MIT. See `LICENSE`.

## Design references

No third-party source is copied into this tree. The projects below were read for
architecture and for their published measurements of browser failure modes.

### atillayurtseven/turbo-internet-download-manager

https://github.com/atillayurtseven/turbo-internet-download-manager

No `LICENSE` file in the repository, so no licence is granted: titled
*all rights reserved*. Used here as a design reference only. If any of its code
is ever copied in, it needs the author's written permission first, recorded in
this file.

Ideas taken: the offscreen-document engine split, probing with `GET` +
`Range: bytes=0-0` instead of `HEAD`, `If-Range` on every part request, and the
measured finding that growing a single OPFS file past roughly 2 GB fails
silently.

### baobao1044/down-faster

https://github.com/baobao1044/down-faster

Licensed **PolyForm Noncommercial 1.0.0**, which permits any noncommercial
purpose. Required notice, verbatim from its `LICENSE`:

> Required Notice: Copyright (c) 2026 BaoBG — https://github.com/baobao1044/down-faster

Its licence defines a commercial purpose as one "primarily intended for or
directed toward commercial advantage or monetary compensation", so if this
project ever adds ads or a paid tier while still containing any of that code,
the position has to be re-checked.

Ideas taken: `ARCHITECTURE.md` on why an MV3 worker is a hostile place for a
download engine, the one-writer design, and per-part size verification.

### inbasic/turbo-download-manager-v2

https://github.com/inbasic/turbo-download-manager-v2

Licensed **MPL-2.0** — safe to copy from even commercially, with modified files
staying MPL and published. Design reference only at present, so no obligation is
live; if its code is ever copied, the affected files carry the MPL header.

## Trademarks

Internet Download Manager and IDM are trademarks of Tonec Inc. This project is
not affiliated with, endorsed by or produced by Tonec Inc. "IDM-style" appears in
descriptions comparatively only.

Chrome, Chrome Web Store and Google are trademarks of Google LLC.
