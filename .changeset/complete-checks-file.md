---
"@better-media/framework": minor
---

- `upload.complete(key)` now throws, and creates no record, when there is no file at `key` in storage. Before, it created a record pointing at nothing.
- `metadata.filename` is now saved as the record's `filename` (and sets `extension`) for `ingest()` and `complete()`. Before, only `originalName` was read, so the documented `filename` was dropped.
