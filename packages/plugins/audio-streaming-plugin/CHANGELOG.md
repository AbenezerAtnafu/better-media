# @better-media/plugin-audio-streaming

## 0.11.1

### Patch Changes

- Updated dependencies [ec9930a]
  - @better-media/core@0.12.0

## 0.11.0

### Minor Changes

- 3cb7d5b: Finish the audio streaming plugin:
  - DASH now writes a single `master.mpd` with every preset as a representation (previously the master key recorded in `media_versions` was never written). Only the master gets a `media_versions` row.
  - Opus HLS variants use fragmented MP4 segments; the HLS master carries correct `CODECS` for AAC, MP3 and Opus.
  - New `onProgress` option.
  - New playback helpers: `resolveAudioStreamingUrls`, `resolveAudioStreamingStatus` and `createAudioStreamingProxy` (with byte-range support).

## 0.10.0

### Patch Changes

- Updated dependencies [7e38813]
  - @better-media/core@0.10.0

## 0.9.0

### Patch Changes

- @better-media/core@0.9.0

## 0.5.2

### Patch Changes

- @better-media/core@0.8.0

## 0.5.1

### Patch Changes

- @better-media/core@0.6.0
