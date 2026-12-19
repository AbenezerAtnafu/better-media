# @better-media/plugin-validation

## 0.12.0

### Minor Changes

- ec9930a: `richMetadata` option (off by default): EXIF from images (`exifr`), tags from audio (`music-metadata`) and stream info from video (`ffprobe`), saved at `metadata.plugins.validation.{exif,audio,video}`. Audio/video duration and video dimensions also fill the record's columns. A missing optional dependency is reported in `extractionErrors`; it never fails the upload.

### Patch Changes

- Updated dependencies [ec9930a]
  - @better-media/core@0.12.0

## 0.11.0

### Minor Changes

- a88d2f7: Misnamed files are no longer rejected as MIME spoofing. A PNG saved as `photo.jpeg` used to fail with "MIME spoofing detected: content is image/png but extension is .jpeg". Now, when both the real type and the extension's type are acceptable (in `allowedMimeTypes`, or plain images, audio or video when there's no list; never SVG), the file is accepted, recorded with its real MIME type, and the validation result gets a `mime-corrected` warning. Real spoofing (HTML named `.jpg`, an image named `.html`, a type you don't allow) is still rejected. The new `mimeMismatch: "reject"` option keeps the old behaviour.

  `preventDuplicates` works again. It compared the matching record's id with the file's storage key, which never match, so a file being checked again (`files.reprocess()`, background validation) was reported as a duplicate of itself, and a file deleted earlier blocked uploading it again. It now ignores the file's own record and deleted records.

### Patch Changes

- Updated dependencies [deeff2d]
  - @better-media/core@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [7e38813]
  - @better-media/core@0.10.0

## 0.9.0

### Patch Changes

- @better-media/core@0.9.0

## 0.8.0

### Patch Changes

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

### Patch Changes

- @better-media/core@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies
  - @better-media/core@0.2.0

## 0.1.1

### Patch Changes

- @better-media/core@0.1.1
