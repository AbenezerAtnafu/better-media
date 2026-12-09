import type { PipelineContext } from "@better-media/core";
import { mediaFacts } from "./media";

const ctx = (o: Partial<PipelineContext>) =>
  ({
    recordId: "r",
    file: { key: "k" },
    storageLocation: { key: "k" },
    processing: {},
    metadata: {},
    ...o,
  }) as PipelineContext;

describe("mediaFacts", () => {
  it("is undefined when nothing is known", () => {
    expect(mediaFacts(ctx({}))).toBeUndefined();
  });

  it("collects facts from trusted metadata, plugin metadata and processing results", () => {
    const facts = mediaFacts(
      ctx({
        trusted: { media: { width: 1920, height: 1080 } },
        metadata: {
          "video-processing": {
            duration: 102.43219,
            videoCodec: "h264",
            audioCodec: "aac",
            framerate: 29.97,
            bitrate: 19500000.4,
            width: 1,
          },
          antivirus: { infected: false },
        },
        processing: {
          "video-processing": {
            thumbnails: [{ key: "t/0.jpg", format: "jpg", width: 320 }],
            transcode: [
              { key: "v/720.mp4", name: "720p", format: "mp4", width: 1280, height: 720 },
            ],
          },
          "video-streaming": {
            variants: { streaming: [{ key: "s/hls/master.m3u8", format: "hls" }] },
            "video-streaming": { duration: 102, presets: ["720p"] },
          },
          "media-processing": {
            thumbnails: { default: [{ key: "t/0.jpg" }, { key: "t/1.webp", width: 1200 }] },
          },
        },
      })
    );
    expect(facts).toEqual({
      width: 1920,
      height: 1080,
      durationSec: 102.432,
      videoCodec: "h264",
      audioCodec: "aac",
      bitrate: 19500000,
      frameRate: 29.97,
      thumbnails: [
        { key: "t/0.jpg", format: "jpg", width: 320 },
        { key: "t/1.webp", width: 1200 },
      ],
      variants: [
        { key: "v/720.mp4", label: "720p", format: "mp4", width: 1280, height: 720 },
        { key: "s/hls/master.m3u8", format: "hls" },
      ],
    });
  });

  it("drops values the API would refuse, so a batch is never rejected", () => {
    const facts = mediaFacts(
      ctx({
        metadata: {
          x: {
            width: -5,
            height: Infinity,
            duration: "long",
            videoCodec: "",
            bitrate: "192k",
            channels: 900,
          },
        },
        processing: {
          p: {
            thumbnails: [{ key: "" }, { nokey: 1 }, { key: "a".repeat(2000) }],
            variants: Array.from({ length: 80 }, (_, i) => ({ key: `v${i}` })),
          },
        },
      })
    );
    expect(facts?.bitrate).toBe(192000);
    expect(facts?.width).toBeUndefined();
    expect(facts?.channels).toBeUndefined();
    expect(facts?.thumbnails).toBeUndefined();
    expect(facts?.variants).toHaveLength(50);
  });
});
