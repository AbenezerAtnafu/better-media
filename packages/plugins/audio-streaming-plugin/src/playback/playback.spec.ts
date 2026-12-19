import type { DatabaseAdapter, StorageAdapter } from "@better-media/core";
import { memoryStorage } from "@better-media/adapter-storage-memory";
import { resolveAudioStreamingUrls } from "./resolve-audio-streaming-urls";
import { resolveAudioStreamingStatus } from "./resolve-audio-streaming-status";
import {
  createAudioStreamingProxy,
  type AudioStreamingProxyOptions,
} from "./create-audio-streaming-proxy";

const id = "rec-1";

function db(rows: { storageKey: string; mimeType: string }[]): DatabaseAdapter {
  return { findMany: jest.fn().mockResolvedValue(rows) } as unknown as DatabaseAdapter;
}

describe("resolveAudioStreamingUrls", () => {
  const getUrl = jest.fn(async (key: string) => `https://cdn.test/${key}`);
  const storage = { getUrl, exists: jest.fn() } as unknown as StorageAdapter;
  beforeEach(() => getUrl.mockClear());

  it("throws without storage.getUrl", async () => {
    await expect(
      resolveAudioStreamingUrls(id, { database: db([]), storage: {} as StorageAdapter })
    ).rejects.toThrow(/getUrl/);
  });

  it("returns hls, dash and progressive URLs, ignoring variant playlists and other prefixes", async () => {
    const result = await resolveAudioStreamingUrls(id, {
      storage,
      database: db([
        { storageKey: `audio/${id}/hls/master.m3u8`, mimeType: "application/x-mpegURL" },
        { storageKey: `audio/${id}/hls/high/index.m3u8`, mimeType: "application/x-mpegURL" },
        { storageKey: `audio/${id}/dash/master.mpd`, mimeType: "application/dash+xml" },
        { storageKey: `audio/${id}/progressive/high.aac`, mimeType: "audio/aac" },
        { storageKey: `audio/${id}/progressive/low.mp3`, mimeType: "audio/mpeg" },
        { storageKey: `uploads/${id}.mp3`, mimeType: "audio/mpeg" },
      ]),
    });
    expect(result).toEqual({
      hls: `https://cdn.test/audio/${id}/hls/master.m3u8`,
      dash: `https://cdn.test/audio/${id}/dash/master.mpd`,
      progressive: {
        high: `https://cdn.test/audio/${id}/progressive/high.aac`,
        low: `https://cdn.test/audio/${id}/progressive/low.mp3`,
      },
    });
    expect(getUrl).toHaveBeenCalledTimes(4);
  });

  it("respects derivativePrefix and expiresIn", async () => {
    const result = await resolveAudioStreamingUrls(id, {
      storage,
      derivativePrefix: "tracks",
      expiresIn: 60,
      database: db([
        { storageKey: `audio/${id}/hls/master.m3u8`, mimeType: "application/x-mpegURL" },
        { storageKey: `tracks/${id}/hls/master.m3u8`, mimeType: "application/x-mpegURL" },
      ]),
    });
    expect(result).toEqual({ hls: `https://cdn.test/tracks/${id}/hls/master.m3u8` });
    expect(getUrl).toHaveBeenCalledWith(`tracks/${id}/hls/master.m3u8`, { expiresIn: 60 });
  });
});

describe("resolveAudioStreamingStatus", () => {
  it("reports each format and ready", async () => {
    const storage = memoryStorage();
    expect(await resolveAudioStreamingStatus(id, { storage })).toEqual({
      hls: false,
      dash: false,
      progressive: false,
      ready: false,
    });
    await storage.put(`audio/${id}/progressive/high.aac`, Buffer.from("x"));
    expect(await resolveAudioStreamingStatus(id, { storage })).toEqual({
      hls: false,
      dash: false,
      progressive: true,
      ready: true,
    });
  });

  it("checks the first configured preset's progressive file", async () => {
    const storage = memoryStorage();
    await storage.put(`audio/${id}/progressive/best.mp3`, Buffer.from("x"));
    const status = await resolveAudioStreamingStatus(id, {
      storage,
      presets: [{ name: "best", codec: "libmp3lame" }],
    });
    expect(status.progressive).toBe(true);
  });
});

describe("createAudioStreamingProxy", () => {
  const body = Buffer.from("0123456789");
  async function setup(opts: Partial<AudioStreamingProxyOptions> = {}) {
    const storage = memoryStorage();
    await storage.put(`audio/${id}/progressive/high.aac`, body);
    await storage.put(`audio/${id}/hls/master.m3u8`, Buffer.from("#EXTM3U\n"));
    return createAudioStreamingProxy({ storage, ...opts });
  }

  it("serves playlists uncached with the right content type", async () => {
    const res = await (await setup()).handle({ recordId: id, filePath: "hls/master.m3u8" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-mpegURL");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-store");
    expect(await res.text()).toBe("#EXTM3U\n");
  });

  it("serves full files with Accept-Ranges", async () => {
    const res = await (await setup()).handle({ recordId: id, filePath: "progressive/high.aac" });
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-type")).toBe("audio/aac");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("0123456789");
  });

  it.each([
    ["bytes=2-5", "bytes 2-5/10", "2345"],
    ["bytes=7-", "bytes 7-9/10", "789"],
    ["bytes=-3", "bytes 7-9/10", "789"],
    ["bytes=8-100", "bytes 8-9/10", "89"],
  ])("serves Range %s", async (range, contentRange, text) => {
    const res = await (
      await setup()
    ).handle({
      recordId: id,
      filePath: "progressive/high.aac",
      range,
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(contentRange);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe(text);
  });

  it("returns 416 for unsatisfiable ranges", async () => {
    const res = await (
      await setup()
    ).handle({
      recordId: id,
      filePath: "progressive/high.aac",
      range: "bytes=20-30",
    });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */10");
  });

  it("HEAD returns headers only", async () => {
    const res = await (
      await setup()
    ).handle({
      recordId: id,
      filePath: "progressive/high.aac",
      method: "HEAD",
    });
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("rejects path traversal, missing files and failed auth", async () => {
    const proxy = await setup({
      authenticate: async (req) => {
        if (req !== "ok") throw new Error("no");
      },
    });
    expect((await proxy.handle({ recordId: id, filePath: "../x", req: "ok" })).status).toBe(400);
    expect((await proxy.handle({ recordId: "../a", filePath: "x", req: "ok" })).status).toBe(400);
    expect((await proxy.handle({ recordId: id, filePath: "hls/master.m3u8" })).status).toBe(403);
    expect((await proxy.handle({ recordId: id, filePath: "nope.aac", req: "ok" })).status).toBe(
      404
    );
    expect(
      (await proxy.handle({ recordId: id, filePath: "hls/master.m3u8", req: "ok" })).status
    ).toBe(200);
  });
});
