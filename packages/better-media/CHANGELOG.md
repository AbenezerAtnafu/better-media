# @better-media/framework

## 0.14.2

### Patch Changes

- 2071a62: `metadata.filename` is now saved as the record's `filename` (and sets `extension`) for `ingest()` and `complete()`. Before, only `originalName` was read, so the documented `filename` was dropped.

## 0.14.1

### Patch Changes

- Updated dependencies [9c51a91]
  - @better-media/cli@0.12.1

## 0.14.0

### Minor Changes

- 1a63c48: Add CDN read URLs and a safety guard on `system.clearStorage()`.
  - `cdn: { baseUrl, rewriteKey? }` makes `files.getUrl()`, `stream.getPlaybackUrl()` and `stream.getVariants()` return `<baseUrl>/<key>` with no presigning. Uploads still go straight to storage. Pass `{ bypassCdn: true }` to `getUrl()` to get the storage URL for one call.
  - **Breaking:** `clearStorage()` now throws `SafetyError` unless called with `{ confirm: true }`. Outside `NODE_ENV` development/test it also needs `{ force: true }`. `{ dryRun: true }` returns the counts it would delete. The wipe now also clears `media_jobs`, `media_versions` and the result tables, not just `media`.

## 0.13.0

### Minor Changes

- ec9930a: Job status tracking. Background jobs are recorded in `media_jobs` (pending → running → completed | failed) with in-process and BullMQ workers alike. New: `media.files.getStatus(id)` returns `{ record, state, jobs }`; `media.jobs.list()`, `media.jobs.get()` and `media.jobs.retry()` re-queue a job with its original payload; and the CLI gains `media jobs [list|show|retry]`. `media_jobs` has new `hookName`, `pluginName` and `payload` columns: run `better-media migrate` (or `generate` for Drizzle). Until you do, uploads still work but jobs aren't tracked.

  Metadata that plugins emit with `api.emitMetadata()` is now saved on the record under `metadata.plugins.<namespace>`. Reprocessing no longer overwrites the stored upload context. A failing job on the in-process queue is logged and recorded instead of becoming an unhandled rejection. Ingested records now always get their real `size`, and `metadata.ownerId` is saved as the record's `ownerId`.

- ec9930a: Upload limits: `limits: { maxFileSizeBytes, maxStorageBytes, maxFilesPerMinute, resolveQuota }`. A violation throws a typed `QuotaExceededError` (with `quota`, `limit`, `scope`, `remainingBytes`, `retryAfterMs`) before anything is stored. Streams stop being read as soon as they pass the size limit. Storage and rate limits apply per scope: `metadata.ownerId` by default, or `resolveQuota` for per-tenant plans.

### Patch Changes

- Updated dependencies [ec9930a]
  - @better-media/core@0.12.0
  - @better-media/cli@0.12.0
  - @better-media/adapter-jobs@0.10.1

## 0.12.0

### Minor Changes

- f8181e4: Remove rejected uploads. When a sync plugin (validation, virus scan) rejects a new upload, the framework now deletes the stored file, its media record and its result rows before throwing `ValidationError`, so rejected, possibly infected files no longer stay in storage. Files that already had a record (`files.reprocess`, `import.fromStorage`, `upload.complete` on an existing key) are left alone. Set `settings.keepRejectedUploads: true` to keep the old behaviour.

  The MCP setup templates no longer delete rejected uploads in the route handlers, since the framework does it.

## 0.11.0

### Minor Changes

- deeff2d: Sync existing files to the dashboard. Records already in your `media` table (stored before you added the cloud reporter) can now be sent to the dashboard as `file.synced` events, with their original dates: from **Sync existing files** on the Connection page, which one running instance of your app picks up, or with the new `media sync` command. Only what each record says is sent, never file data, and running it again is safe.
  - core: `MediaRecordReader`, available to plugins as `runtime.records`.
  - framework: `createRecordReader()`; `plugins` is now optional in the config.
  - plugin-cloud: answers sync requests (with `remoteCommands`), and exports `syncRecords()`.
  - cli: new `media sync` command; configs compiled to CommonJS now load (their default export was nested).

### Patch Changes

- Updated dependencies [deeff2d]
  - @better-media/core@0.11.0
  - @better-media/cli@0.11.0
  - @better-media/adapter-jobs@0.10.1

## 0.10.0

### Minor Changes

- ad2f446: Add `media.upload.ingestMany(inputs, options)` for batch ingest with bounded concurrency (`concurrency`, default 3), `onProgress`, `failFast`, and shared metadata. Returns `{ succeeded, failed, skipped }` in input order instead of rejecting on the first failure.
- 7e38813: Import files that are already in storage: `media.import.fromStorage(options)` creates a media record for every stored file that doesn't have one, for apps switching to better-media.
  - Zero configuration: lists the storage adapter you already use. Records get the key, file name, type, size and original date.
  - `media import` on the command line: previews which files are new and which are already there (uploaded, imported earlier, or a version), asks before writing, and can write a JSON report. `--force` re-imports existing files, `--process` runs them through the plugins, `--dry-run` only previews.
  - Safe to run again: files with a record or version, and files plugins derived from a record, are skipped and reported with how they got there (`onFile`).
  - No duplicates from imports running at once: an imported record's ID is derived from its storage key.
  - `force` re-imports files that already have a record, keeping their ID, name and date.
  - `map` carries over owner, name, ID and more from the app's old uploads table, or leaves files out.
  - `process: true` runs new files through the plugins; rejected files are reported and their records removed.
  - Built for millions of files: 1,000 keys per page, one multi-row insert per page (about 25,000 files a second against local Postgres), flat memory, retries with backoff, `onProgress`, and stop/resume with an `AbortSignal` and `cursor`. The command line saves a checkpoint after every page and carries on after a crash, and streams `--report` as JSON lines. `dryRun` counts without writing.

  Schema: `media` and `media_versions` get an index on `storage_key`; run `media migrate` (or regenerate your ORM schema). Migrations now add schema indexes missing from existing tables when the adapter reports its indexes (the built-in Postgres adapter does). Database adapters can implement an optional `createMany`; the built-in Postgres adapter does.

  The filesystem and memory storage adapters now implement `list()`. The filesystem adapter's not-found checks no longer rely on `instanceof Error`.

### Patch Changes

- Updated dependencies [7e38813]
  - @better-media/cli@0.10.0
  - @better-media/core@0.10.0
  - @better-media/adapter-jobs@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies [8a96f41]
  - @better-media/cli@0.9.0
  - @better-media/core@0.9.0
  - @better-media/adapter-jobs@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies
  - @better-media/cli@0.8.0
  - @better-media/core@0.8.0
  - @better-media/adapter-jobs@0.8.0

## 0.6.0

### Patch Changes

- @better-media/core@0.6.0
- @better-media/cli@0.6.0
- @better-media/adapter-jobs@0.6.0

## 0.5.0

### Minor Changes

- 7885163: Production Foundation + GCS Storage

### Patch Changes

- Updated dependencies [7885163]
  - @better-media/adapter-jobs@0.5.0
  - @better-media/cli@0.5.0
  - @better-media/core@0.5.0

## 0.4.0

### Minor Changes

- 2797532: Schema & code fixes

### Patch Changes

- Updated dependencies [2797532]
  - @better-media/adapter-jobs@0.4.0
  - @better-media/cli@0.4.0
  - @better-media/core@0.4.0

## 0.3.0

### Patch Changes

- @better-media/core@0.3.0
- @better-media/cli@0.3.0
- @better-media/adapter-jobs@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies
  - @better-media/core@0.2.0
  - @better-media/adapter-jobs@0.2.0
  - @better-media/cli@0.2.0

## 0.1.1

### Patch Changes

- Name conflict resolution
  - @better-media/core@0.1.1
  - @better-media/cli@0.1.1
  - @better-media/adapter-jobs@0.1.1
