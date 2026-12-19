# video-streaming-plugin — Feature Status

Package: `@better-media/plugin-video-streaming`

---

## Implemented

### Core pipeline integration

- Registers on the `process:run` hook following the standard `apply` + hook pattern
- Always runs in `"background"` execution mode — `executionMode` option removed (sync mode is not supported for an intensive transcoding operation)
- Marked `intensive: true` so the pipeline runtime can schedule it appropriately
- Runtime manifest with `capabilities: ["file.read", "metadata.write.own", "processing.write.own"]`

### Guard / skip logic

- **Reference-URL mode**: skips if the file is a remote URL (no local buffer to process)
- **MIME type filtering**: only processes files whose `mimeType` is in `allowedMimeTypes` (default: common video types from `constants/presets.ts`)
- **Skip existing derivatives**: checks if the master playlist already exists in storage before re-transcoding (idempotent re-runs)
- **Null buffer guard**: skips gracefully if `storage.get` returns null

### HLS transcoding (`transcodeHLS`)

- One ffmpeg pass per preset, run in parallel via `Promise.all`
- Per-preset subdirectory: `{preset.name}/index.m3u8` + `{preset.name}/seg%03d.ts`
- Master playlist written manually: `master.m3u8` with correct `#EXT-X-STREAM-INF` entries (BANDWIDTH, RESOLUTION)
- Configurable segment duration (`segmentDuration`, default: 6 s)
- Per-preset codec overrides: `videoCodec` (default: `libx264`), `audioCodec` (default: `aac`)
- Per-preset bitrate: `videoBitrate`, `audioBitrate`
- Smart scale filter: preserves aspect ratio when only one dimension is specified

### DASH transcoding (`transcodeDASH`)

- Single ffmpeg pass with all representations encoded together (correct multi-bitrate DASH)
- All representations declared in a single `master.mpd` — ABR players can switch quality levels
- Flat output layout: `init-stream{N}.mp4` init segments + `chunk-stream{N}-NNN.m4s` media segments
- Only the `master.mpd` gets a `media_versions` DB row (no per-representation rows; all representations are embedded in the MPD XML)

### Storage upload

- Walks the ffmpeg output directory recursively and uploads every file to storage under a structured prefix: `{derivativePrefix}/{recordId}/{format}/…`
- Supports `skipExisting` to avoid re-uploading already-present segments on re-runs

### Database persistence (`media_versions`)

- Inserts rows for the master playlist and each variant playlist (not individual segments)
- Row type: `"compressed"`, `isOriginal: false`
- Version numbers are assigned sequentially from the current max `versionNumber` for the record
- Controlled by `persistMediaVersions` option (default: `true`)

### Runtime preset resolution

- `resolvePreset` callback: called per-preset at runtime, allowing callers to adjust quality based on `context.metadata` (e.g. subscription tier, geo-region)

### Playback utilities

- `resolveStreamingUrls(recordId, options)` — queries `media_versions` for master playlist keys and returns signed or public URLs. `derivativePrefix` bug fixed: now filters rows by `storageKey.startsWith(\`${derivativePrefix}/${recordId}/\`)` so custom prefixes are respected
- `resolveStreamingStatus(recordId, options)` — new utility that checks `storage.exists()` for HLS and DASH master playlists in parallel. Returns `{ hls: boolean, dash: boolean, ready: boolean }`. Use to poll for transcoding completion in background mode before calling `resolveStreamingUrls`
- `createStreamingProxy(options)` — framework-agnostic proxy handler that streams storage files to the client with optional per-request authentication

### Error handling

- `FfmpegNotFoundError` surfaced as `{ error: "ffmpeg-not-found" }` metadata — doesn't throw
- Transcode failures per format are caught and emitted as `{ error: "transcode-failed", format }` — other formats continue
- Upload failures per format are caught and emitted as `{ error: "upload-failed", format }` — other formats continue
- `media_versions` insert failures are caught per-row — partial persistence doesn't abort the run
- Configurable timeout (`timeoutMs`, default: 10 min) wraps both the buffer read and each transcode pass

### Output shape

- `api.emitProcessing({ variants: { streaming: [...] }, "video-streaming": { formats, presets, duration, segmentDuration } })`
- Storage key only in variant results (no URL resolution), consistent with `ThumbnailResult`
- Duration extracted from ffmpeg `codecData` event (seconds, integer)

### Configuration surface (`VideoStreamingPluginOptions`)

| Option                    | Default                    | Description                                |
| ------------------------- | -------------------------- | ------------------------------------------ |
| `formats`                 | `["hls"]`                  | Streaming formats to generate              |
| `presets`                 | 360p / 480p / 720p / 1080p | Quality ladder                             |
| `resolvePreset`           | —                          | Per-preset runtime override callback       |
| `allowedMimeTypes`        | common video MIME types    | MIME filter                                |
| `derivativePrefix`        | `"streaming"`              | Storage key prefix                         |
| `segmentDuration`         | `6`                        | HLS/DASH segment length in seconds         |
| `persistMediaVersions`    | `true`                     | Write `media_versions` DB rows             |
| `skipExistingDerivatives` | `true`                     | Skip if master playlist already in storage |
| `timeoutMs`               | `600_000`                  | Per-pass ffmpeg timeout                    |

### Storage key layout

```
{derivativePrefix}/{recordId}/hls/master.m3u8                    ← master playlist (DB row)
{derivativePrefix}/{recordId}/hls/{preset}/index.m3u8            ← variant playlist (DB row)
{derivativePrefix}/{recordId}/hls/{preset}/seg001.ts             ← segments (storage only)

{derivativePrefix}/{recordId}/dash/master.mpd                    ← combined manifest (DB row)
{derivativePrefix}/{recordId}/dash/init-stream{N}.mp4            ← init segment (storage only)
{derivativePrefix}/{recordId}/dash/chunk-stream{N}-00001.m4s     ← media segments (storage only)
```

### Tests (20/20 passing)

**Guard / skip tests**

- Plugin registers on `process:run` in background mode
- `executionMode: "sync"` override respected
- `intensive: true` property
- Skip on reference-URL mode
- Skip on disallowed MIME type
- Skip when master playlist already exists (`skipExistingDerivatives`)
- Emits `ffmpeg-not-found` when fluent-ffmpeg is missing
- Skip when storage returns null buffer

**Happy path and branch tests**

- `emitProcessing` shape is correct on HLS success
- `media_versions` rows: 1 master + 1 per variant playlist for HLS
- No DB inserts when `persistMediaVersions: false`
- `resolvePreset` callback mutates presets before transcoding
- Both HLS and DASH entries emitted when `formats: ["hls", "dash"]`
- DASH inserts only the master row (no per-representation rows)
- Remaining formats continue when one transcode fails
- `emitProcessing` not called when all formats fail
- `transcode-failed` emitted on timeout
- `uploadDirectory` not called when transcoding fails

---

## TODO — Next Steps

### ~~#1 — Fix DASH master MPD generation~~ ✓ Done

Rewrote `transcodeDASH` to use a single `ffmpeg -f dash` pass with all representations in one command. All presets are mapped as separate streams (`-map 0:v:0 -map 0:a:0` per preset) with per-stream codec/filter/bitrate options (`-c:v:0`, `-filter:v:0`, etc.). A single `master.mpd` is produced and uploaded. `runner.ts` updated to insert only the master row for DASH (no per-representation rows).

---

### ~~#2 — Happy-path and branch coverage tests~~ ✓ Done

Added 10 new tests using `jest.spyOn` on `ffmpegMod` and `uploadMod`. Covers: HLS success shape, media_versions row counts (HLS vs DASH), `persistMediaVersions: false`, `resolvePreset` mutation, multi-format run, per-format failure isolation, all-formats-fail early exit, timeout, and upload not called on transcode failure.

---

### ~~#3 — Content-Type on storage uploads~~ ✓ Done

Added `StoragePutOptions { contentType?: string }` to `@better-media/core`'s `StorageAdapter.put`. S3 adapter passes it as `ContentType` to `PutObjectCommand`; GCS passes it to `file.save()`. Memory and filesystem adapters accept and ignore it. Both `upload.ts` files (video and audio streaming plugins) now call `inferContentType(filename)` and pass the result on every `storage.put` call.

MIME map (video): `.m3u8` → `application/x-mpegURL`, `.ts` → `video/MP2T`, `.mpd` → `application/dash+xml`, `.m4s` → `video/iso.segment`, `.mp4` → `video/mp4`.

---

### ~~#4 — ffmpeg progress events via `onProgress` callback~~ ✓ Done

Added `StreamingProgressEvent` interface and `onProgress?: (event: StreamingProgressEvent) => void` to `VideoStreamingPluginOptions`. HLS wires fluent-ffmpeg's `progress` event per preset pass (includes `preset`, `percent`, `currentTimeSecs`). DASH parses `time=HH:MM:SS` from stderr, uses the `Duration:` line captured at process start to compute `percent`. Runner wraps the callback to inject `format` before forwarding. Exported `StreamingProgressEvent` from the package root.
