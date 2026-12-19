# @better-media/mcp

## 0.13.2

### Patch Changes

- ec9930a: Bundled docs cover job status, upload limits and rich metadata.

## 0.13.1

### Patch Changes

- f8181e4: Remove rejected uploads. When a sync plugin (validation, virus scan) rejects a new upload, the framework now deletes the stored file, its media record and its result rows before throwing `ValidationError`, so rejected, possibly infected files no longer stay in storage. Files that already had a record (`files.reprocess`, `import.fromStorage`, `upload.complete` on an existing key) are left alone. Set `settings.keepRejectedUploads: true` to keep the old behaviour.

  The MCP setup templates no longer delete rejected uploads in the route handlers, since the framework does it.

## 0.13.0

### Minor Changes

- e20900d: Add setup tools so an AI assistant can set Better Media up end to end:
  - `setup_plan`: detects the framework (Next.js, Express, Hono, NestJS, Node), database and ORM (Kysely, Drizzle, Prisma, MongoDB), storage and package manager, and returns install commands, complete files and routes, env vars, table commands and system tools. Defaults it couldn't detect are flagged for the user to confirm.
  - `add_plugin`: what to install and add to an existing setup for one plugin, with ffmpeg and ClamAV checks.
  - `check_setup`: checks packages, versions and driver ranges, config, instance, generated schema, env var names (never values), system tools and Next.js bundling, with a fix for each failure.
  - `setup` and `add-plugin` prompts that run the whole flow.

  Every template combination is type-checked against the real packages and loaded by the real CLI in CI.

## 0.12.0

### Minor Changes

- 4fbb896: New package: a local MCP server for AI coding assistants. Tools: `search_docs`, `get_doc`, `list_docs` (docs bundled with the package) and `project_info` (read-only view of installed `@better-media/*` packages, the media config and setup warnings). Docs pages are also exposed as MCP resources.
