import type { StorageAdapter } from "@better-media/core";
import type { AudioPreset } from "../interfaces/options.interface";
import { inferProgressiveFormat } from "../interfaces/options.interface";
import { DEFAULT_AUDIO_PRESETS } from "../constants/presets";

export interface AudioStreamingStatus {
  /** Whether the HLS master playlist is in storage. */
  hls: boolean;
  /** Whether the DASH manifest is in storage. */
  dash: boolean;
  /** Whether the first preset's progressive file is in storage. */
  progressive: boolean;
  /** True when at least one format is ready for playback. */
  ready: boolean;
}

export interface ResolveAudioStreamingStatusOptions {
  storage: StorageAdapter;
  /** Storage key prefix used at transcode time. Default: "audio". */
  derivativePrefix?: string;
  /**
   * Presets used at transcode time; the first one's progressive file is checked.
   * Default: the plugin's default presets.
   */
  presets?: AudioPreset[];
}

/**
 * Check which formats are ready. Use it to poll for completion in background
 * mode before calling `resolveAudioStreamingUrls`.
 */
export async function resolveAudioStreamingStatus(
  recordId: string,
  options: ResolveAudioStreamingStatusOptions
): Promise<AudioStreamingStatus> {
  const { storage, derivativePrefix = "audio" } = options;
  const first = (options.presets?.length ? options.presets : DEFAULT_AUDIO_PRESETS)[0]!;
  const { ext } = inferProgressiveFormat(first.codec ?? "aac");
  const base = `${derivativePrefix}/${recordId}`;

  const [hls, dash, progressive] = await Promise.all([
    storage.exists(`${base}/hls/master.m3u8`),
    storage.exists(`${base}/dash/master.mpd`),
    storage.exists(`${base}/progressive/${first.name}${ext}`),
  ]);

  return { hls, dash, progressive, ready: hls || dash || progressive };
}
