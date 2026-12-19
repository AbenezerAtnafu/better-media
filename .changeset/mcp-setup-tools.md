---
"@better-media/mcp": minor
---

Add setup tools so an AI assistant can set Better Media up end to end:

- `setup_plan`: detects the framework (Next.js, Express, Hono, NestJS, Node), database and ORM (Kysely, Drizzle, Prisma, MongoDB), storage and package manager, and returns install commands, complete files and routes, env vars, table commands and system tools. Defaults it couldn't detect are flagged for the user to confirm.
- `add_plugin`: what to install and add to an existing setup for one plugin, with ffmpeg and ClamAV checks.
- `check_setup`: checks packages, versions and driver ranges, config, instance, generated schema, env var names (never values), system tools and Next.js bundling, with a fix for each failure.
- `setup` and `add-plugin` prompts that run the whole flow.

Every template combination is type-checked against the real packages and loaded by the real CLI in CI.
