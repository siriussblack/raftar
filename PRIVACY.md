# Privacy policy — Raftar

Last updated: 2026-12-14

## The short version

Raftar has no server. Nothing is uploaded anywhere. There is no account, no
analytics and no crash reporting.

## What is handled

- **The URLs you download.** Read locally to fetch the file. Sent only to the
  host the URL points at, because that is where the file lives.
- **Download progress and filenames.** Kept in the extension's own service
  worker memory for the duration of a download; the finished file is handed to
  Chrome's own downloader, which writes it to your disk.
- **Your browsing,** only as far as downloads go. Raftar does not read page
  contents; it observes download events.

## What is stored

Nothing that outlives a browser restart, at present. Clearing the download list
in the popup drops it. A future version that survives restarts stores its
journal in `chrome.storage` locally — never remotely.

## Permissions, and why

| Permission | Reason |
| --- | --- |
| `downloads` | to intercept a download, and to hand the finished bytes back to Chrome |
| `notifications` | one notification when a download completes |
| `offscreen` | a service worker cannot create the object URL a save needs |
| `<all_urls>` (host) | any site can serve a file, and the range requests are issued from the extension |

## Sharing

No third parties. No data is sold, rented or shared. If a mirror or CDN feature
is added later, it is listed here first.

## Limited Use

The use of information received from Google APIs will adhere to the Chrome Web
Store User Data Policy, including the Limited Use requirements.

## Contact

Open an issue on the project repository.
