---
"@better-media/adapter-db-kysely": patch
"@better-media/adapter-db-drizzle": patch
"@better-media/adapter-db-memory": patch
"@better-media/mongodb-adapter": patch
---

Fix `delete()` on adapters created with the `kyselyAdapter()`, `drizzleAdapter()`, `memoryDatabase()` and `mongodbAdapter()` factories. The factories replaced `delete` with the old key-value API, so `delete({ model, where })` went to a `legacy` table: `media.files.delete()` failed on SQL databases and did nothing on the memory and MongoDB adapters. `delete(key)` with a string still uses the old API.
