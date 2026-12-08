---
"@better-media/plugin-cloud": minor
---

Report every pipeline stage, including failures.

- New `reporter.wrap(plugins)`: instruments your plugins so each stage is reported with the plugin's real name and duration, plus `file.validation.rejected` / `.failed`, `file.scan.failed` and `file.processing.failed` (with the error and a file snapshot, so rejected or infected files still appear in the dashboard).
- New `reporter.flush()` for serverless handlers.
- Fix: infected files were always reported as clean (the reporter read a field the virus-scan plugin doesn't write).
- Without `wrap()`, durations are now measured between the reporter's hooks instead of always `0`, and the plugin is labelled `pipeline` instead of a made-up name.
- Fix: `storageLocation` is now always the bucket (`"local"` / `"memory"` for adapters without one) and the object's full key is sent separately as `storageKey`. Before, files without a bucket sent their key as the location. The dashboard's Folders view is built from the key.
- 4xx responses are no longer retried; one shutdown handler is shared by all reporters.

Requires the better-media API with the new event types (deploy the API first: an older API rejects the batch).
