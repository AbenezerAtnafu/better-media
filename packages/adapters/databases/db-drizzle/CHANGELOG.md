# @better-media/adapter-db-drizzle

## 0.10.2

### Patch Changes

- Updated dependencies [ec9930a]
  - @better-media/core@0.12.0

## 0.10.1

### Patch Changes

- b1d0eba: Fix `delete()` on adapters created with the `kyselyAdapter()`, `drizzleAdapter()`, `memoryDatabase()` and `mongodbAdapter()` factories. The factories replaced `delete` with the old key-value API, so `delete({ model, where })` went to a `legacy` table: `media.files.delete()` failed on SQL databases and did nothing on the memory and MongoDB adapters. `delete(key)` with a string still uses the old API.

## 0.10.0

### Patch Changes

- Updated dependencies [7e38813]
  - @better-media/core@0.10.0

## 0.9.0

### Minor Changes

- Add @better-media/plugin-cloud — streams pipeline lifecycle events to the better-media dashboard.
- c968d32: Add @better-media/plugin-cloud — streams pipeline lifecycle events to the better-media dashboard.
- 9790cec: version packages to v0.8.0
- 8a96f41: Add Drizzle ORM database adapter and CLI schema generation for Drizzle

### Patch Changes

- @better-media/framework@0.9.0
- @better-media/core@0.9.0

## 0.8.0

### Minor Changes

- Add Drizzle ORM database adapter and CLI schema generation for Drizzle

### Patch Changes

- @better-media/framework@0.8.0
- @better-media/core@0.8.0
