---
"@better-media/framework": minor
---

Add `media.upload.ingestMany(inputs, options)` for batch ingest with bounded concurrency (`concurrency`, default 3), `onProgress`, `failFast`, and shared metadata. Returns `{ succeeded, failed, skipped }` in input order instead of rejecting on the first failure.
