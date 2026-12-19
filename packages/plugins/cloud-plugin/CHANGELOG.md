# @better-media/plugin-cloud

## 0.11.1

### Patch Changes

- Updated dependencies [ec9930a]
  - @better-media/core@0.12.0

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

## 0.10.0

### Minor Changes

- 05e5b68: The cloud reporter, heartbeat and preview handler read `BETTER_MEDIA_API_URL` for a self-hosted API, so `endpoint` is no longer needed in code. Without it they report to `https://api.better-media.dev`, as before. An explicit `endpoint` or `apiUrl` still wins.
- 48c95b2: Connection status: the reporter sends a heartbeat so the dashboard can show whether your app is connected.
  - A hello when the framework sets up the reporter, a beat every minute (the API sets the pace), one after sending events when a beat is due (serverless), and a goodbye on `SIGTERM` / `SIGINT`.
  - Sends only the reporter's version and mode, runtime and hosting platform, plugin names and whether `previewHandler` is mounted. Never file data, hostnames or environment values.
  - Turn it off with `cloudReporter({ heartbeat: false })`. Against an API without heartbeats (404) it stops by itself.
  - Answers **Test connection** from the dashboard: the request arrives with a heartbeat and the reporter replies with its instance id and measured round trip. Unknown request types are ignored. Turn off with `remoteCommands: false`.

- 5dc8ca9: Report every pipeline stage, including failures.
  - New `reporter.wrap(plugins)`: instruments your plugins so each stage is reported with the plugin's real name and duration, plus `file.validation.rejected` / `.failed`, `file.scan.failed` and `file.processing.failed` (with the error and a file snapshot, so rejected or infected files still appear in the dashboard).
  - New `reporter.flush()` for serverless handlers.
  - Fix: infected files were always reported as clean (the reporter read a field the virus-scan plugin doesn't write).
  - Without `wrap()`, durations are now measured between the reporter's hooks instead of always `0`, and the plugin is labelled `pipeline` instead of a made-up name.
  - Fix: `storageLocation` is now always the bucket (`"local"` / `"memory"` for adapters without one) and the object's full key is sent separately as `storageKey`. Before, files without a bucket sent their key as the location. The dashboard's Folders view is built from the key.
  - 4xx responses are no longer retried; one shutdown handler is shared by all reporters.
  - Media facts: `file.processing.completed` and `file.uploaded` now carry `media` (dimensions, duration, codecs, bitrate, frame rate, and the keys of thumbnails and variants your plugins made), shown on the dashboard's Preview tab. No file content is sent.
  - New `reporter.previewHandler({ storage })` (also `createPreviewHandler({ apiKey, storage })`): mount it, e.g. `app.use("/bm/preview", reporter.previewHandler({ storage }))`, and paste its public URL in the dashboard under Previews. It checks a 5-minute token signed by better-media for your project and redirects to a signed URL from your storage (filesystem and memory storage are streamed, sandboxed). Also usable as a fetch handler: `handler.fetch(request)`.

  Requires the better-media API with the new event types (deploy the API first: an older API rejects the batch).

### Patch Changes

- Updated dependencies [7e38813]
  - @better-media/core@0.10.0

## 0.9.0

### Minor Changes

- Add @better-media/plugin-cloud — streams pipeline lifecycle events to the better-media dashboard.
- c968d32: Add @better-media/plugin-cloud — streams pipeline lifecycle events to the better-media dashboard.

### Patch Changes

- @better-media/core@0.9.0
