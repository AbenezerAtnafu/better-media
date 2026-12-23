---
"@better-media/framework": patch
---

`metadata.filename` is now saved as the record's `filename` (and sets `extension`) for `ingest()` and `complete()`. Before, only `originalName` was read, so the documented `filename` was dropped.
