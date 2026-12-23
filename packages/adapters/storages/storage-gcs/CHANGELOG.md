# @better-media/adapter-storage-gcs

## 0.11.0

### Minor Changes

- 6087f08: Presigned PUT uploads now enforce `minSizeBytes`/`maxSizeBytes`. The range is signed into the URL as `x-goog-content-length-range`, so GCS rejects a body outside it with 400, and the client can't drop or change the header.
  - **Behaviour change:** PUT uploads larger than `maxSizeBytes` (default 100 MiB) are now rejected. Pass a bigger `maxSizeBytes` for large files.
  - The returned `headers` no longer include an unsigned `Content-Length: maxSizeBytes`, which GCS ignored and which made Node's `fetch` reject any body of a different size. Send the returned headers as they are.

## 0.10.1

### Patch Changes

- Updated dependencies [ec9930a]
  - @better-media/core@0.12.0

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

## 0.3.1

### Patch Changes

- @better-media/core@0.6.0

## 0.3.0

### Minor Changes

- 7885163: Production Foundation + GCS Storage

### Patch Changes

- Updated dependencies [7885163]
  - @better-media/core@0.5.0

## 0.2.0

### Minor Changes

- 2797532: Schema & code fixes

### Patch Changes

- Updated dependencies [2797532]
  - @better-media/core@0.4.0
