import type { PipelinePlugin, MediaRuntime, PipelineContext, PluginApi } from "@better-media/core";
import type { AudioStreamingPluginOptions } from "./interfaces/options.interface";
import { runAudioStreaming } from "./runtime/runner";

export type {
  AudioStreamingPluginOptions,
  AudioStreamingProgressEvent,
  AudioPreset,
  AudioStreamingFormat,
} from "./interfaces/options.interface";
export { DEFAULT_AUDIO_PRESETS, DEFAULT_AUDIO_MIME_TYPES } from "./constants/presets";
export { resolveAudioStreamingUrls } from "./playback/resolve-audio-streaming-urls";
export type {
  AudioStreamingUrlResult,
  ResolveAudioStreamingUrlsOptions,
} from "./playback/resolve-audio-streaming-urls";
export { resolveAudioStreamingStatus } from "./playback/resolve-audio-streaming-status";
export type {
  AudioStreamingStatus,
  ResolveAudioStreamingStatusOptions,
} from "./playback/resolve-audio-streaming-status";
export { createAudioStreamingProxy } from "./playback/create-audio-streaming-proxy";
export type {
  AudioStreamingProxyOptions,
  AudioProxyHandleOptions,
  AudioStreamingProxy,
} from "./playback/create-audio-streaming-proxy";

/**
 * Audio streaming plugin: HLS, DASH, and/or progressive transcoding via ffmpeg.
 *
 * Requires `fluent-ffmpeg` peer dependency and the `ffmpeg` binary in PATH.
 */
export function audioStreamingPlugin(opts: AudioStreamingPluginOptions = {}): PipelinePlugin {
  const executionMode = opts.executionMode ?? "background";

  return {
    name: "audio-streaming",
    runtimeManifest: {
      id: "better-media-audio-streaming",
      version: "0.8.0",
      trustLevel: "untrusted",
      capabilities: ["file.read", "metadata.write.own", "processing.write.own"],
      namespace: "audio-streaming",
    },
    executionMode,
    intensive: true,
    apply(runtime: MediaRuntime) {
      runtime.hooks["process:run"].tap(
        "audio-streaming",
        async (context: PipelineContext, api: PluginApi) => runAudioStreaming(context, api, opts),
        { mode: executionMode }
      );
    },
  };
}
