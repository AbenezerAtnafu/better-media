import type { DatabaseAdapter, StorageAdapter } from "@better-media/core";

export interface AudioStreamingUrlResult {
  /** Master HLS playlist URL, if HLS was generated for this record. */
  hls?: string;
  /** DASH manifest URL, if DASH was generated for this record. */
  dash?: string;
  /** Progressive file URLs keyed by preset name, e.g. `{ high: "...", low: "..." }`. */
  progressive?: Record<string, string>;
}

export interface ResolveAudioStreamingUrlsOptions {
  database: DatabaseAdapter;
  storage: StorageAdapter;
  /** When set, generates a signed URL expiring in this many seconds. */
  expiresIn?: number;
  /** Storage key prefix used at transcode time. Default: "audio". */
  derivativePrefix?: string;
}

const HLS_MIME = "application/x-mpegURL";
const DASH_MIME = "application/dash+xml";
const PROGRESSIVE_MIMES = ["audio/aac", "audio/mpeg", "audio/ogg"];

/**
 * Look up playable URLs for a record from its `media_versions` rows.
 * Requires `persistMediaVersions` (the default) at transcode time.
 */
export async function resolveAudioStreamingUrls(
  recordId: string,
  options: ResolveAudioStreamingUrlsOptions
): Promise<AudioStreamingUrlResult> {
  const { database, storage, expiresIn, derivativePrefix = "audio" } = options;

  if (!storage.getUrl) {
    throw new Error(
      "resolveAudioStreamingUrls requires storage.getUrl to be implemented. " +
        "The memory adapter does not support URL generation — use createAudioStreamingProxy instead."
    );
  }

  const rows = await database.findMany<{ storageKey: string; mimeType: string }>({
    model: "media_versions",
    where: [
      { field: "mediaId", value: recordId },
      { field: "mimeType", value: [HLS_MIME, DASH_MIME, ...PROGRESSIVE_MIMES], operator: "in" },
    ],
    select: ["storageKey", "mimeType"],
  });

  const urlOptions = expiresIn !== undefined ? { expiresIn } : undefined;
  const result: AudioStreamingUrlResult = {};

  for (const row of rows) {
    const key = row.storageKey;
    if (key === `${derivativePrefix}/${recordId}/hls/master.m3u8`) {
      result.hls = await storage.getUrl(key, urlOptions);
    } else if (key === `${derivativePrefix}/${recordId}/dash/master.mpd`) {
      result.dash = await storage.getUrl(key, urlOptions);
    } else if (key.startsWith(`${derivativePrefix}/${recordId}/progressive/`)) {
      const file = key.slice(key.lastIndexOf("/") + 1);
      const preset = file.includes(".") ? file.slice(0, file.lastIndexOf(".")) : file;
      result.progressive ??= {};
      result.progressive[preset] = await storage.getUrl(key, urlOptions);
    }
  }

  return result;
}
