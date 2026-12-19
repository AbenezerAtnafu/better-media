---
"@better-media/plugin-audio-streaming": minor
---

Finish the audio streaming plugin:

- DASH now writes a single `master.mpd` with every preset as a representation (previously the master key recorded in `media_versions` was never written). Only the master gets a `media_versions` row.
- Opus HLS variants use fragmented MP4 segments; the HLS master carries correct `CODECS` for AAC, MP3 and Opus.
- New `onProgress` option.
- New playback helpers: `resolveAudioStreamingUrls`, `resolveAudioStreamingStatus` and `createAudioStreamingProxy` (with byte-range support).
