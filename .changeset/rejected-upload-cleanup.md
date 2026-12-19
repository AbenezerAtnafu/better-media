---
"@better-media/framework": minor
"@better-media/mcp": patch
---

Remove rejected uploads. When a sync plugin (validation, virus scan) rejects a new upload, the framework now deletes the stored file, its media record and its result rows before throwing `ValidationError`, so rejected, possibly infected files no longer stay in storage. Files that already had a record (`files.reprocess`, `import.fromStorage`, `upload.complete` on an existing key) are left alone. Set `settings.keepRejectedUploads: true` to keep the old behaviour.

The MCP setup templates no longer delete rejected uploads in the route handlers, since the framework does it.
