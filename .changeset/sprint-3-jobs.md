---
"@better-media/framework": minor
"@better-media/core": minor
"@better-media/cli": minor
---

Job status tracking. Background jobs are recorded in `media_jobs` (pending → running → completed | failed) with in-process and BullMQ workers alike. New: `media.files.getStatus(id)` returns `{ record, state, jobs }`; `media.jobs.list()`, `media.jobs.get()` and `media.jobs.retry()` re-queue a job with its original payload; and the CLI gains `media jobs [list|show|retry]`. `media_jobs` has new `hookName`, `pluginName` and `payload` columns: run `better-media migrate` (or `generate` for Drizzle). Until you do, uploads still work but jobs aren't tracked.

Metadata that plugins emit with `api.emitMetadata()` is now saved on the record under `metadata.plugins.<namespace>`. Reprocessing no longer overwrites the stored upload context. A failing job on the in-process queue is logged and recorded instead of becoming an unhandled rejection. Ingested records now always get their real `size`, and `metadata.ownerId` is saved as the record's `ownerId`.
