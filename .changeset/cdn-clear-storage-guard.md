---
"@better-media/framework": minor
---

Add CDN read URLs and a safety guard on `system.clearStorage()`.

- `cdn: { baseUrl, rewriteKey? }` makes `files.getUrl()`, `stream.getPlaybackUrl()` and `stream.getVariants()` return `<baseUrl>/<key>` with no presigning. Uploads still go straight to storage. Pass `{ bypassCdn: true }` to `getUrl()` to get the storage URL for one call.
- **Breaking:** `clearStorage()` now throws `SafetyError` unless called with `{ confirm: true }`. Outside `NODE_ENV` development/test it also needs `{ force: true }`. `{ dryRun: true }` returns the counts it would delete. The wipe now also clears `media_jobs`, `media_versions` and the result tables, not just `media`.
