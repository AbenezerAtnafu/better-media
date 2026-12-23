---
"@better-media/adapter-storage-gcs": minor
---

Presigned PUT uploads now enforce `minSizeBytes`/`maxSizeBytes`. The range is signed into the URL as `x-goog-content-length-range`, so GCS rejects a body outside it with 400, and the client can't drop or change the header.

- **Behaviour change:** PUT uploads larger than `maxSizeBytes` (default 100 MiB) are now rejected. Pass a bigger `maxSizeBytes` for large files.
- The returned `headers` no longer include an unsigned `Content-Length: maxSizeBytes`, which GCS ignored and which made Node's `fetch` reject any body of a different size. Send the returned headers as they are.
