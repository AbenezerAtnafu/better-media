# @better-media/mongodb-adapter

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

### Patch Changes

- @better-media/framework@0.9.0
- @better-media/core@0.9.0

## 0.8.0

### Patch Changes

- @better-media/framework@0.8.0
- @better-media/core@0.8.0

## 0.6.0

### Patch Changes

- @better-media/core@0.6.0

## 0.5.0

### Minor Changes

- 7885163: Production Foundation + GCS Storage

### Patch Changes

- Updated dependencies [7885163]
  - @better-media/core@0.5.0

## 0.4.0

### Minor Changes

- 2797532: Schema & code fixes

### Patch Changes

- Updated dependencies [2797532]
  - @better-media/core@0.4.0

## 0.3.0

### Minor Changes

- 4bbb587: Remove @better-media/adapter-db. Use @better-media/adapter-db-memory, @better-media/adapter-db-kysely, and @better-media/mongodb-adapter instead. MongoDB adapter lives under packages/adapters/databases/; mongodb is a direct dependency of @better-media/mongodb-adapter

### Patch Changes

- @better-media/core@0.3.0
- @better-media/framework@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies
  - @better-media/core@0.2.0
  - @better-media/framework@0.2.0

## 0.1.1

### Patch Changes

- Name conflict resolution
- Updated dependencies
  - @better-media/framework@0.1.1
  - @better-media/core@0.1.1
