import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { RichMetadataOptions } from "./interfaces/options.interface";

/** EXIF fields kept from an image. GPS only when the image has it. */
export interface ExifMetadata {
  make?: string;
  model?: string;
  lens?: string;
  software?: string;
  /** When the photo was taken (ISO 8601, camera local time without zone when the camera gave none). */
  takenAt?: string;
  /** EXIF orientation 1–8. */
  orientation?: number;
  exposureTime?: number;
  fNumber?: number;
  iso?: number;
  focalLength?: number;
  flash?: string;
  gps?: { latitude: number; longitude: number; altitude?: number };
}

/** Tags and format of an audio file. */
export interface AudioMetadata {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string[];
  year?: number;
  track?: number;
  /** Seconds. */
  duration?: number;
  /** Bits per second. */
  bitrate?: number;
  sampleRate?: number;
  channels?: number;
  codec?: string;
  lossless?: boolean;
}

/** Streams and container of a video file, from ffprobe. */
export interface VideoMetadata {
  /** Seconds. */
  duration?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  framerate?: number;
  /** Bits per second. */
  bitrate?: number;
  /** Clockwise rotation in degrees, from the stream's display matrix or rotate tag. */
  rotation?: number;
  container?: string;
}

export interface RichMetadata {
  exif?: ExifMetadata;
  audio?: AudioMetadata;
  video?: VideoMetadata;
  /** Why an extractor produced nothing, e.g. a missing optional dependency or a corrupt file. */
  extractionErrors?: Partial<Record<"exif" | "audio" | "video", string>>;
}

type Kind = "exif" | "audio" | "video";

/** Module loaders and ffprobe runner, replaceable in tests. */
export const extractors = {
  importExifr: () => import("exifr"),
  importMusicMetadata: () => import("music-metadata"),
  ffprobe: (bin: string, file: string, timeoutMs: number) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        bin,
        ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
        { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout))
      );
    }),
};

function kindOf(mimeType: string | undefined, opts: RichMetadataOptions): Kind | undefined {
  if (!mimeType) return undefined;
  if (mimeType.startsWith("image/") && opts.exif !== false) return "exif";
  if (mimeType.startsWith("audio/") && opts.audio !== false) return "audio";
  if (mimeType.startsWith("video/") && opts.video !== false) return "video";
  return undefined;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const round = (v: number | undefined, digits = 3) =>
  v === undefined ? undefined : Math.round(v * 10 ** digits) / 10 ** digits;

/** Drop undefined fields so the stored JSON stays small. */
function compact<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/**
 * EXIF "YYYY:MM:DD HH:MM:SS" as ISO 8601. EXIF dates carry no zone unless an OffsetTime tag
 * does, so without one the result is the camera's local time with no zone (never shifted by
 * the server's timezone).
 */
export function exifDate(v: unknown, offset?: unknown): string | undefined {
  const m = typeof v === "string" && v.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m || m[1] === "0000") return undefined;
  const zone = typeof offset === "string" && /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : "";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`;
}

async function extractExif(buffer: Buffer): Promise<ExifMetadata | undefined> {
  const mod = await extractors.importExifr();
  const exifr = ((mod as unknown as { default?: typeof mod }).default ?? mod) as typeof mod;
  const raw = (await exifr.parse(buffer, {
    tiff: true,
    exif: true,
    gps: true,
    // Keep Flash and Orientation numeric, and dates as written (see exifDate).
    translateValues: false,
    reviveValues: false,
  })) as Record<string, unknown> | undefined;
  if (!raw) return undefined;

  const latitude = num(raw.latitude);
  const longitude = num(raw.longitude);
  const exif = compact<ExifMetadata>({
    make: str(raw.Make),
    model: str(raw.Model),
    lens: str(raw.LensModel) ?? str(raw.Lens),
    software: str(raw.Software),
    takenAt:
      exifDate(raw.DateTimeOriginal, raw.OffsetTimeOriginal) ??
      exifDate(raw.CreateDate, raw.OffsetTimeDigitized) ??
      exifDate(raw.ModifyDate, raw.OffsetTime),
    orientation: num(raw.Orientation),
    exposureTime: num(raw.ExposureTime),
    fNumber: num(raw.FNumber),
    iso: num(raw.ISO),
    focalLength: num(raw.FocalLength),
    flash: typeof raw.Flash === "number" ? ((raw.Flash & 1) === 1 ? "fired" : "off") : undefined,
    gps:
      latitude !== undefined && longitude !== undefined
        ? compact({
            latitude: round(latitude, 6)!,
            longitude: round(longitude, 6)!,
            altitude: round(num(raw.GPSAltitude), 2),
          })
        : undefined,
  });
  return Object.keys(exif).length > 0 ? exif : undefined;
}

async function extractAudio(buffer: Buffer, mimeType: string): Promise<AudioMetadata> {
  const mm = await extractors.importMusicMetadata();
  const parsed = await mm.parseBuffer(new Uint8Array(buffer), { mimeType });
  const format = parsed.format;
  // Field names changed in music-metadata 12 (albumartist → albumArtist, genre → genres, ...).
  const common = parsed.common as unknown as Record<string, unknown>;
  const genres = (common.genres ?? common.genre) as string[] | undefined;
  const track = (common.track ?? common.trackNumber) as { no?: number | null } | number | undefined;
  return compact<AudioMetadata>({
    title: str(common.title),
    artist: str(common.artist),
    album: str(common.album),
    albumArtist: str(common.albumArtist ?? common.albumartist),
    genre: genres?.length ? genres : undefined,
    year: num(common.year),
    track: num(typeof track === "object" ? track?.no : track),
    duration: round(num(format.duration)),
    bitrate: num(format.bitrate) !== undefined ? Math.round(format.bitrate!) : undefined,
    sampleRate: num(format.sampleRate),
    channels: num(format.numberOfChannels),
    codec: str(format.codec),
    lossless: typeof format.lossless === "boolean" ? format.lossless : undefined,
  });
}

function parseRate(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const [n, d] = value.split("/").map(Number);
  if (!n || !d || !Number.isFinite(n / d)) return undefined;
  return round(n / d, 2);
}

type ProbeStream = {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  tags?: Record<string, string>;
  side_data_list?: { rotation?: number }[];
};

export function parseProbe(json: string): VideoMetadata {
  const data = JSON.parse(json) as {
    streams?: ProbeStream[];
    format?: { duration?: string; bit_rate?: string; format_name?: string };
  };
  const video = data.streams?.find((s) => s.codec_type === "video");
  const audio = data.streams?.find((s) => s.codec_type === "audio");
  const sideRotation = video?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation;
  const tagRotation = video?.tags?.rotate !== undefined ? Number(video.tags.rotate) : undefined;
  const rotation = sideRotation !== undefined ? (360 - sideRotation) % 360 : tagRotation;
  const duration = Number(data.format?.duration);
  const bitrate = Number(data.format?.bit_rate);
  return compact<VideoMetadata>({
    duration: Number.isFinite(duration) ? round(duration) : undefined,
    width: num(video?.width),
    height: num(video?.height),
    videoCodec: str(video?.codec_name),
    audioCodec: str(audio?.codec_name),
    framerate: parseRate(video?.avg_frame_rate) ?? parseRate(video?.r_frame_rate),
    bitrate: Number.isFinite(bitrate) ? bitrate : undefined,
    rotation: rotation !== undefined && Number.isFinite(rotation) ? rotation : undefined,
    container: str(data.format?.format_name),
  });
}

async function extractVideo(
  buffer: Buffer,
  tempPath: string | undefined,
  opts: RichMetadataOptions
): Promise<VideoMetadata> {
  let file = tempPath;
  let written: string | undefined;
  if (!file) {
    written = path.join(os.tmpdir(), `better-media-probe-${randomUUID()}`);
    await fs.writeFile(written, buffer);
    file = written;
  }
  try {
    const json = await extractors.ffprobe(
      opts.ffprobePath ?? "ffprobe",
      file,
      opts.timeoutMs ?? 30_000
    );
    return parseProbe(json);
  } finally {
    if (written) await fs.unlink(written).catch(() => {});
  }
}

function describe(err: unknown, kind: Kind): string {
  const e = err as NodeJS.ErrnoException & { code?: string };
  const missing =
    e?.code === "MODULE_NOT_FOUND" ||
    e?.code === "ERR_MODULE_NOT_FOUND" ||
    /Cannot find (module|package)/.test(String(e?.message));
  if (kind === "exif" && missing) return "exifr is not installed (npm i exifr)";
  if (kind === "audio" && missing) return "music-metadata is not installed (npm i music-metadata)";
  if (kind === "video" && e?.code === "ENOENT") {
    return "ffprobe was not found; install ffmpeg or set richMetadata.ffprobePath";
  }
  return e instanceof Error ? e.message : String(err);
}

/**
 * Extract EXIF (images), tags (audio) or stream info (video) for the file's MIME type.
 * Never throws: a failure is reported in `extractionErrors`.
 */
export async function extractRichMetadata(
  buffer: Buffer,
  mimeType: string | undefined,
  tempPath: string | undefined,
  opts: RichMetadataOptions
): Promise<RichMetadata> {
  const kind = kindOf(mimeType, opts);
  if (!kind) return {};
  try {
    if (kind === "exif") {
      const exif = await extractExif(buffer);
      return exif ? { exif } : {};
    }
    if (kind === "audio") return { audio: await extractAudio(buffer, mimeType!) };
    return { video: await extractVideo(buffer, tempPath, opts) };
  } catch (err) {
    return { extractionErrors: { [kind]: describe(err, kind) } };
  }
}
