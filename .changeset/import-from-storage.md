---
"@better-media/framework": minor
"@better-media/adapter-storage-filesystem": minor
"@better-media/adapter-storage-memory": minor
"@better-media/cli": minor
"@better-media/core": minor
---

Import files that are already in storage: `media.import.fromStorage(options)` creates a media record for every stored file that doesn't have one, for apps switching to better-media.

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
