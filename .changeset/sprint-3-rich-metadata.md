---
"@better-media/plugin-validation": minor
---

`richMetadata` option (off by default): EXIF from images (`exifr`), tags from audio (`music-metadata`) and stream info from video (`ffprobe`), saved at `metadata.plugins.validation.{exif,audio,video}`. Audio/video duration and video dimensions also fill the record's columns. A missing optional dependency is reported in `extractionErrors`; it never fails the upload.
