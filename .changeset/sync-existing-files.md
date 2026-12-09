---
"@better-media/core": minor
"@better-media/framework": minor
"@better-media/cli": minor
"@better-media/plugin-cloud": minor
---

Sync existing files to the dashboard. Records already in your `media` table (stored before you added the cloud reporter) can now be sent to the dashboard as `file.synced` events, with their original dates: from **Sync existing files** on the Connection page, which one running instance of your app picks up, or with the new `media sync` command. Only what each record says is sent, never file data, and running it again is safe.

- core: `MediaRecordReader`, available to plugins as `runtime.records`.
- framework: `createRecordReader()`; `plugins` is now optional in the config.
- plugin-cloud: answers sync requests (with `remoteCommands`), and exports `syncRecords()`.
- cli: new `media sync` command; configs compiled to CommonJS now load (their default export was nested).
