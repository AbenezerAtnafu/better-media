import type { PipelineContext, MediaRuntime, PluginApi } from "@better-media/core";
import { audioStreamingPlugin } from "./index";
import { runAudioStreaming } from "./runtime/runner";
import * as ffmpegMod from "./runtime/ffmpeg";

type TapFn = (ctx: PipelineContext, api: PluginApi) => Promise<void>;

function createMockRuntime(): { runtime: MediaRuntime; getTapFn: () => TapFn } {
  let captured: TapFn | null = null;
  const runtime: MediaRuntime = {
    hooks: {
      "upload:init": { tap: jest.fn() },
      "validation:run": { tap: jest.fn() },
      "scan:run": { tap: jest.fn() },
      "process:run": {
        tap: jest.fn((_name: string, fn: TapFn) => {
          captured = fn;
        }),
      },
      "upload:complete": { tap: jest.fn() },
    },
  };
  return {
    runtime,
    getTapFn: () => {
      if (!captured) throw new Error("tap was not called");
      return captured;
    },
  };
}

function baseApi(): PluginApi {
  return {
    emitMetadata: jest.fn(),
    emitProcessing: jest.fn(),
    proposeTrusted: jest.fn(),
  };
}

function baseContext(overrides: Partial<PipelineContext> = {}): PipelineContext {
  return {
    recordId: "test-record-id",
    file: { key: "uploads/test.mp3", mimeType: "audio/mpeg", extension: ".mp3" },
    storageLocation: { key: "uploads/test.mp3" },
    processing: {},
    metadata: {},
    trusted: {},
    storage: {
      get: jest.fn().mockResolvedValue(Buffer.from("fake-audio")),
      put: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn(),
      exists: jest.fn().mockResolvedValue(false),
    } as unknown as PipelineContext["storage"],
    database: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
    } as unknown as PipelineContext["database"],
    jobs: { enqueue: jest.fn() } as unknown as PipelineContext["jobs"],
    ...overrides,
  };
}

describe("audioStreamingPlugin", () => {
  it("registers on process:run in background mode", () => {
    const plugin = audioStreamingPlugin();
    const { runtime } = createMockRuntime();
    plugin.apply!(runtime);
    expect(runtime.hooks["process:run"].tap).toHaveBeenCalledWith(
      "audio-streaming",
      expect.any(Function),
      { mode: "background" }
    );
  });

  it("respects executionMode sync override", () => {
    const plugin = audioStreamingPlugin({ executionMode: "sync" });
    const { runtime } = createMockRuntime();
    plugin.apply!(runtime);
    expect(runtime.hooks["process:run"].tap).toHaveBeenCalledWith(
      "audio-streaming",
      expect.any(Function),
      { mode: "sync" }
    );
  });

  it("has intensive: true", () => {
    expect(audioStreamingPlugin().intensive).toBe(true);
  });
});

describe("runAudioStreaming", () => {
  it("skips on reference-url mode", async () => {
    const api = baseApi();
    const ctx = baseContext({
      file: { key: "https://cdn.example.com/audio.mp3", mimeType: "audio/mpeg" },
      storageLocation: {
        key: "https://cdn.example.com/audio.mp3",
        url: "https://cdn.example.com/audio.mp3",
      },
    });
    await runAudioStreaming(ctx, api, {});
    expect(api.emitMetadata).toHaveBeenCalledWith({ skipped: "reference-url" });
    expect(api.emitProcessing).not.toHaveBeenCalled();
  });

  it("skips on disallowed MIME type", async () => {
    const api = baseApi();
    const ctx = baseContext({
      file: { key: "uploads/video.mp4", mimeType: "video/mp4" },
    });
    await runAudioStreaming(ctx, api, {});
    expect(api.emitMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ skipped: "mime-not-allowed", mimeType: "video/mp4" })
    );
  });

  it("skips when master playlist already exists", async () => {
    const api = baseApi();
    const ctx = baseContext({
      storage: {
        get: jest.fn().mockResolvedValue(Buffer.from("data")),
        put: jest.fn(),
        delete: jest.fn(),
        exists: jest.fn().mockResolvedValue(true),
      } as unknown as PipelineContext["storage"],
    });
    await runAudioStreaming(ctx, api, { skipExistingDerivatives: true });
    expect(api.emitMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ skipped: "already-processed" })
    );
  });

  it("emits ffmpeg-not-found when fluent-ffmpeg is missing", async () => {
    jest
      .spyOn(ffmpegMod, "transcodeHLS")
      .mockRejectedValueOnce(new ffmpegMod.FfmpegNotFoundError());

    const api = baseApi();
    const ctx = baseContext();
    await runAudioStreaming(ctx, api, {});
    expect(api.emitMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ error: "ffmpeg-not-found" })
    );
    expect(api.emitProcessing).not.toHaveBeenCalled();

    jest.restoreAllMocks();
  });

  it("skips when buffer is null", async () => {
    const api = baseApi();
    const ctx = baseContext({
      storage: {
        get: jest.fn().mockResolvedValue(null),
        put: jest.fn(),
        delete: jest.fn(),
        exists: jest.fn().mockResolvedValue(false),
      } as unknown as PipelineContext["storage"],
    });
    await runAudioStreaming(ctx, api, {});
    expect(api.emitMetadata).toHaveBeenCalledWith({ skipped: "no-file-content" });
  });

  it("uses progressive format when configured", async () => {
    jest.spyOn(ffmpegMod, "transcodeProgressive").mockResolvedValueOnce({ duration: 180 });

    const uploadMod = await import("./runtime/upload");
    jest.spyOn(uploadMod, "uploadDirectory").mockResolvedValueOnce([]);

    const dbMock = {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
    };
    const api = baseApi();
    const ctx = baseContext({
      database: dbMock as unknown as PipelineContext["database"],
    });

    await runAudioStreaming(ctx, api, { formats: ["progressive"] });

    expect(ffmpegMod.transcodeProgressive).toHaveBeenCalled();
    expect(api.emitProcessing).toHaveBeenCalledWith(
      expect.objectContaining({
        "audio-streaming": expect.objectContaining({ formats: ["progressive"], duration: 180 }),
      })
    );

    jest.restoreAllMocks();
  });

  describe("happy path", () => {
    let uploadMod: typeof import("./runtime/upload");
    beforeEach(async () => {
      uploadMod = await import("./runtime/upload");
      jest.spyOn(uploadMod, "uploadDirectory").mockResolvedValue([]);
    });
    afterEach(() => jest.restoreAllMocks());

    function dbMock() {
      return {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({}),
      };
    }
    const storedKeys = (db: ReturnType<typeof dbMock>) =>
      db.create.mock.calls.map((c) => (c[0] as { data: { storageKey: string } }).data.storageKey);

    it("HLS: persists master + one row per variant playlist", async () => {
      jest.spyOn(ffmpegMod, "transcodeHLS").mockResolvedValueOnce({ duration: 30 });
      const db = dbMock();
      const api = baseApi();
      await runAudioStreaming(
        baseContext({ database: db as unknown as PipelineContext["database"] }),
        api,
        {}
      );
      expect(storedKeys(db)).toEqual([
        "audio/test-record-id/hls/master.m3u8",
        "audio/test-record-id/hls/high/index.m3u8",
        "audio/test-record-id/hls/medium/index.m3u8",
        "audio/test-record-id/hls/low/index.m3u8",
      ]);
      expect(api.emitProcessing).toHaveBeenCalledWith({
        variants: { streaming: [{ key: "audio/test-record-id/hls/master.m3u8", format: "hls" }] },
        "audio-streaming": {
          formats: ["hls"],
          presets: ["high", "medium", "low"],
          duration: 30,
          segmentDuration: 6,
        },
      });
    });

    it("DASH: persists only the master manifest", async () => {
      jest.spyOn(ffmpegMod, "transcodeDASH").mockResolvedValueOnce({ duration: 30 });
      const db = dbMock();
      await runAudioStreaming(
        baseContext({ database: db as unknown as PipelineContext["database"] }),
        baseApi(),
        { formats: ["dash"] }
      );
      expect(storedKeys(db)).toEqual(["audio/test-record-id/dash/master.mpd"]);
      expect(db.create.mock.calls[0]![0].data.mimeType).toBe("application/dash+xml");
    });

    it("assigns increasing version numbers", async () => {
      jest.spyOn(ffmpegMod, "transcodeHLS").mockResolvedValueOnce({ duration: 1 });
      const db = dbMock();
      db.findMany.mockResolvedValue([{ versionNumber: 4 }]);
      await runAudioStreaming(
        baseContext({ database: db as unknown as PipelineContext["database"] }),
        baseApi(),
        {}
      );
      expect(db.create.mock.calls.map((c) => c[0].data.versionNumber)).toEqual([5, 6, 7, 8]);
    });

    it("forwards progress events tagged with the format", async () => {
      jest
        .spyOn(ffmpegMod, "transcodeHLS")
        .mockImplementationOnce(async (_i, _o, _p, _s, onProgress) => {
          onProgress?.({ preset: "high", percent: 50, currentTimeSecs: 10 });
          return { duration: 20 };
        });
      const onProgress = jest.fn();
      await runAudioStreaming(baseContext(), baseApi(), { onProgress });
      expect(onProgress).toHaveBeenCalledWith({
        format: "hls",
        preset: "high",
        percent: 50,
        currentTimeSecs: 10,
      });
    });

    it("applies resolvePreset before transcoding", async () => {
      const hls = jest.spyOn(ffmpegMod, "transcodeHLS").mockResolvedValueOnce({ duration: 1 });
      await runAudioStreaming(baseContext(), baseApi(), {
        presets: [{ name: "high", bitrate: "192k" }],
        resolvePreset: (_ctx, preset) => ({ ...preset, bitrate: "64k" }),
      });
      expect(hls.mock.calls[0]![2]).toEqual([{ name: "high", bitrate: "64k" }]);
    });

    it("writes no rows when persistMediaVersions is false", async () => {
      jest.spyOn(ffmpegMod, "transcodeHLS").mockResolvedValueOnce({ duration: 1 });
      const db = dbMock();
      const api = baseApi();
      await runAudioStreaming(
        baseContext({ database: db as unknown as PipelineContext["database"] }),
        api,
        { persistMediaVersions: false }
      );
      expect(db.create).not.toHaveBeenCalled();
      expect(api.emitProcessing).toHaveBeenCalled();
    });

    it("continues with other formats when one fails", async () => {
      jest.spyOn(ffmpegMod, "transcodeHLS").mockRejectedValueOnce(new Error("boom"));
      jest.spyOn(ffmpegMod, "transcodeDASH").mockResolvedValueOnce({ duration: 1 });
      const api = baseApi();
      await runAudioStreaming(baseContext(), api, { formats: ["hls", "dash"] });
      expect(api.emitMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ error: "transcode-failed", format: "hls" })
      );
      expect(api.emitProcessing).toHaveBeenCalledWith(
        expect.objectContaining({
          variants: {
            streaming: [{ key: "audio/test-record-id/dash/master.mpd", format: "dash" }],
          },
        })
      );
    });

    it("does not emit processing or upload when every format fails", async () => {
      jest.spyOn(ffmpegMod, "transcodeHLS").mockRejectedValueOnce(new Error("boom"));
      const api = baseApi();
      await runAudioStreaming(baseContext(), api, {});
      expect(api.emitProcessing).not.toHaveBeenCalled();
      expect(uploadMod.uploadDirectory).not.toHaveBeenCalled();
    });
  });
});

describe("ffmpeg helpers", () => {
  it("parses bitrates", () => {
    expect(ffmpegMod.parseBitrate("128k")).toBe(128_000);
    expect(ffmpegMod.parseBitrate("1.5M")).toBe(1_500_000);
    expect(ffmpegMod.parseBitrate("96000")).toBe(96_000);
    expect(ffmpegMod.parseBitrate(undefined)).toBe(128_000);
  });

  it("maps codecs to HLS CODECS strings", () => {
    expect(ffmpegMod.hlsCodecString(undefined)).toBe("mp4a.40.2");
    expect(ffmpegMod.hlsCodecString("libmp3lame")).toBe("mp4a.40.34");
    expect(ffmpegMod.hlsCodecString("libopus")).toBe("opus");
    expect(ffmpegMod.hlsCodecString("flac")).toBeUndefined();
  });
});
