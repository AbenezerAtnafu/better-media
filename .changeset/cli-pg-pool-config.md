---
"@better-media/cli": patch
---

Fix `migrate` and `generate` on the config that `media init` writes.

- A bare `pg` `Pool` as `database` is now wrapped with the framework's built-in Postgres adapter (the same one `createBetterMedia` uses), loaded from your project. Before, both commands failed with "Postgres pool detected but no adapter factory provided".
- An ES module config that has a default export and named exports (such as `mediaOptions`) now loads its default export. Before, the CLI read the module namespace and found no `database`.
