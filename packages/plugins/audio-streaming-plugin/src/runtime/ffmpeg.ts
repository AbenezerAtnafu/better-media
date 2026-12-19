import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs/promises";
import type { AudioPreset } from "../interfaces/options.interface";
import { inferProgressiveFormat } from "../interfaces/options.interface";

export interface TranscodeResult {
  /** Duration of the source audio in seconds. */
  duration: number;
}

export type TranscodeProgress = (event: {
  preset?: string;
  percent?: number;
  currentTimeSecs?: number;
}) => void;

async function tryImportFfmpeg(): Promise<typeof import("fluent-ffmpeg") | null> {
  try {
    const mod = await import("fluent-ffmpeg");
    return mod.default ?? (mod as unknown as typeof import("fluent-ffmpeg"));
  } catch {
    return null;
  }
}

async function getFfmpegBinaryPath(): Promise<string | null> {
  const mod = await tryImportFfmpeg();
  if (!mod) return null;
  const configured = (mod as unknown as { getFfmpegPath?: () => string }).getFfmpegPath?.();
  return typeof configured === "string" && configured.length > 0 ? configured : "ffmpeg";
}

function parseTimemarkSecs(timemark: string): number {
  const parts = timemark.split(":").map(Number);
  return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
}

function parseDurationSecs(stderr: string): number {
  const match = stderr.match(/Duration:\s*(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/);
  return match ? parseTimemarkSecs(match[1]!) : 0;
}

async function collectFiles(dir: string, base: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.join(base, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(full, rel)));
    } else {
      results.push(rel);
    }
  }
  return results;
}

function audioOutputOptions(preset: AudioPreset, extra: string[]): string[] {
  return [
    `-b:a ${preset.bitrate ?? "128k"}`,
    ...(preset.sampleRate ? [`-ar ${preset.sampleRate}`] : []),
    ...(preset.channels ? [`-ac ${preset.channels}`] : []),
    ...extra,
  ];
}

/** Bits per second from a bitrate string like "128k", "1.5M" or "96000". */
export function parseBitrate(raw: string | undefined): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)/.exec(raw ?? "128k");
  if (!match) return 128_000;
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  return Math.round(unit === "m" ? value * 1_000_000 : unit === "k" ? value * 1000 : value);
}

/** RFC 6381 codec string for the HLS master playlist, when one is known. */
export function hlsCodecString(codec: string | undefined): string | undefined {
  switch (codec ?? "aac") {
    case "aac":
      return "mp4a.40.2";
    case "libmp3lame":
      return "mp4a.40.34";
    case "libopus":
      return "opus";
    default:
      return undefined;
  }
}

/**
 * Opus cannot be carried in MPEG-TS segments that players understand, so
 * Opus variants use fragmented MP4 segments instead.
 */
function usesFmp4Segments(preset: AudioPreset): boolean {
  return (preset.codec ?? "aac") === "libopus";
}

/**
 * Transcode audio to multi-bitrate HLS.
 *
 * Writes to outputDir:
 *   {preset.name}/index.m3u8
 *   {preset.name}/seg%03d.ts     (seg%03d.m4s + init.mp4 for Opus)
 *   master.m3u8
 */
export async function transcodeHLS(
  inputPath: string,
  outputDir: string,
  presets: AudioPreset[],
  segmentDuration: number,
  onProgress?: TranscodeProgress
): Promise<TranscodeResult> {
  const ffmpeg = await tryImportFfmpeg();
  if (!ffmpeg) throw new FfmpegNotFoundError();

  await Promise.all(
    presets.map((p) => fs.mkdir(path.join(outputDir, p.name), { recursive: true }))
  );

  let duration = 0;

  await Promise.all(
    presets.map(
      (preset) =>
        new Promise<void>((resolve, reject) => {
          const variantDir = path.join(outputDir, preset.name);
          const playlistPath = path.join(variantDir, "index.m3u8");
          const fmp4 = usesFmp4Segments(preset);
          const segmentPattern = path.join(variantDir, fmp4 ? "seg%03d.m4s" : "seg%03d.ts");

          const cmd = ffmpeg(inputPath)
            .noVideo()
            .audioCodec(preset.codec ?? "aac")
            .outputOptions(
              audioOutputOptions(preset, [
                "-f hls",
                `-hls_time ${segmentDuration}`,
                "-hls_playlist_type vod",
                "-hls_flags independent_segments",
                ...(fmp4 ? ["-hls_segment_type fmp4", "-hls_fmp4_init_filename init.mp4"] : []),
                `-hls_segment_filename ${segmentPattern}`,
              ])
            )
            .output(playlistPath);

          cmd.on("error", (err: Error) => reject(err));
          cmd.on("end", () => resolve());
          cmd.on("codecData", (data: { duration?: string }) => {
            if (data.duration && duration === 0) duration = parseTimemarkSecs(data.duration);
          });
          cmd.on("progress", (progress: { percent?: number; timemark?: string }) => {
            onProgress?.({
              preset: preset.name,
              percent:
                typeof progress.percent === "number"
                  ? Math.min(100, Math.round(progress.percent))
                  : undefined,
              currentTimeSecs: progress.timemark ? parseTimemarkSecs(progress.timemark) : undefined,
            });
          });
          cmd.run();
        })
    )
  );

  // Audio-only master: BANDWIDTH + CODECS, no RESOLUTION.
  const masterLines = ["#EXTM3U", `#EXT-X-VERSION:${presets.some(usesFmp4Segments) ? 7 : 3}`];
  masterLines.push("#EXT-X-INDEPENDENT-SEGMENTS");
  for (const preset of presets) {
    const codecs = hlsCodecString(preset.codec);
    const attrs = [
      `BANDWIDTH=${parseBitrate(preset.bitrate)}`,
      ...(codecs ? [`CODECS="${codecs}"`] : []),
    ];
    masterLines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, `${preset.name}/index.m3u8`);
  }
  await fs.writeFile(path.join(outputDir, "master.m3u8"), masterLines.join("\n") + "\n", "utf8");

  return { duration };
}

/**
 * Transcode audio to multi-bitrate DASH in a single ffmpeg pass.
 *
 * Writes to outputDir:
 *   master.mpd                               ← one manifest, every preset is a Representation
 *   init-stream$RepresentationID$.m4s        ← per-representation init segment
 *   chunk-stream$RepresentationID$-NNNNN.m4s ← media segments
 *
 * Representation N corresponds to presets[N].
 */
export async function transcodeDASH(
  inputPath: string,
  outputDir: string,
  presets: AudioPreset[],
  segmentDuration: number,
  onProgress?: TranscodeProgress
): Promise<TranscodeResult> {
  const ffmpegPath = await getFfmpegBinaryPath();
  if (!ffmpegPath) throw new FfmpegNotFoundError();

  const masterPath = path.join(outputDir, "master.mpd");
  const args: string[] = ["-y", "-i", inputPath, "-vn"];

  for (let i = 0; i < presets.length; i++) args.push("-map", "0:a:0");

  for (let i = 0; i < presets.length; i++) {
    const p = presets[i]!;
    args.push(`-c:a:${i}`, p.codec ?? "aac", `-b:a:${i}`, p.bitrate ?? "128k");
    if (p.sampleRate) args.push(`-ar:a:${i}`, String(p.sampleRate));
    if (p.channels) args.push(`-ac:a:${i}`, String(p.channels));
  }

  args.push(
    "-f",
    "dash",
    // One container for every representation (ffmpeg would pick WebM for Opus).
    "-dash_segment_type",
    "mp4",
    "-seg_duration",
    String(segmentDuration),
    "-use_template",
    "1",
    "-use_timeline",
    "1",
    "-adaptation_sets",
    "id=0,streams=a",
    "-init_seg_name",
    "init-stream$RepresentationID$.m4s",
    "-media_seg_name",
    "chunk-stream$RepresentationID$-$Number%05d$.m4s",
    masterPath
  );

  const duration = await new Promise<number>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderrBuf = "";
    let totalDuration = 0;

    proc.stderr!.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderrBuf += text;
      if (stderrBuf.length > 64_000) stderrBuf = stderrBuf.slice(-32_000);
      if (totalDuration === 0) totalDuration = parseDurationSecs(stderrBuf);

      if (onProgress) {
        // Progress lines overwrite with \r; split on both.
        for (const line of text.split(/[\r\n]/)) {
          const pm = line.match(/time=(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/);
          if (!pm) continue;
          const currentTimeSecs = parseTimemarkSecs(pm[1]!);
          onProgress({
            currentTimeSecs,
            percent:
              totalDuration > 0
                ? Math.min(100, Math.round((currentTimeSecs / totalDuration) * 100))
                : undefined,
          });
        }
      }
    });

    proc.on("error", (err: NodeJS.ErrnoException) => {
      reject(err.code === "ENOENT" ? new FfmpegNotFoundError() : err);
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg DASH transcode failed (exit ${code})\n${stderrBuf.slice(-2000)}`));
      } else {
        resolve(totalDuration || parseDurationSecs(stderrBuf));
      }
    });
  });

  return { duration };
}

/**
 * Transcode audio to individual files per preset (progressive download).
 *
 * Writes to outputDir:
 *   {preset.name}{ext}   e.g. high.aac, medium.mp3
 */
export async function transcodeProgressive(
  inputPath: string,
  outputDir: string,
  presets: AudioPreset[],
  onProgress?: TranscodeProgress
): Promise<TranscodeResult> {
  const ffmpeg = await tryImportFfmpeg();
  if (!ffmpeg) throw new FfmpegNotFoundError();

  let duration = 0;

  await Promise.all(
    presets.map(
      (preset) =>
        new Promise<void>((resolve, reject) => {
          const { ext, ffmpegFormat } = inferProgressiveFormat(preset.codec ?? "aac");
          const outputPath = path.join(outputDir, `${preset.name}${ext}`);

          const cmd = ffmpeg(inputPath)
            .noVideo()
            .audioCodec(preset.codec ?? "aac")
            .outputOptions(audioOutputOptions(preset, [`-f ${ffmpegFormat}`]))
            .output(outputPath);

          cmd.on("error", (err: Error) => reject(err));
          cmd.on("end", () => resolve());
          cmd.on("codecData", (data: { duration?: string }) => {
            if (data.duration && duration === 0) duration = parseTimemarkSecs(data.duration);
          });
          cmd.on("progress", (progress: { percent?: number; timemark?: string }) => {
            onProgress?.({
              preset: preset.name,
              percent:
                typeof progress.percent === "number"
                  ? Math.min(100, Math.round(progress.percent))
                  : undefined,
              currentTimeSecs: progress.timemark ? parseTimemarkSecs(progress.timemark) : undefined,
            });
          });
          cmd.run();
        })
    )
  );

  return { duration };
}

export class FfmpegNotFoundError extends Error {
  constructor() {
    super(
      "fluent-ffmpeg could not be imported. Install it: pnpm add fluent-ffmpeg. " +
        "Also ensure the ffmpeg binary is available in PATH."
    );
    this.name = "FfmpegNotFoundError";
  }
}

export { collectFiles };
