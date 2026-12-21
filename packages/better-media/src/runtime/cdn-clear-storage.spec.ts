import type { StorageAdapter } from "@better-media/core";
import { createBetterMedia, SafetyError, cdnUrl, type CdnConfig } from "../index";
import { fakeDatabase, fakeStorage } from "./test-fakes";

describe("cdn", () => {
  function setup(cdn?: CdnConfig, extra: Partial<StorageAdapter> = {}) {
    const db = fakeDatabase();
    const fake = fakeStorage();
    const getUrl = jest.fn(async (key: string) => `https://bucket.s3.amazonaws.com/${key}?sig=1`);
    Object.assign(fake.storage, { getUrl }, extra);
    const media = createBetterMedia({ storage: fake.storage, database: db, cdn });
    return { media, db, getUrl };
  }

  it("returns a CDN URL from files.getUrl without presigning", async () => {
    const { media, getUrl } = setup({ baseUrl: "https://cdn.example.com/" });
    const { id } = await media.upload.fromBuffer(Buffer.from("x"), { key: "uploads/a.jpg" });

    expect(await media.files.getUrl(id)).toBe("https://cdn.example.com/uploads/a.jpg");
    expect(getUrl).not.toHaveBeenCalled();
  });

  it("applies rewriteKey and encodes each path segment", () => {
    const cdn = {
      baseUrl: "https://cdn.example.com/media",
      rewriteKey: (k: string) => k.replace(/^uploads\//, ""),
    };
    expect(cdnUrl(cdn, "uploads/my photo#1.jpg")).toBe(
      "https://cdn.example.com/media/my%20photo%231.jpg"
    );
  });

  it("falls back to the storage URL with bypassCdn", async () => {
    const { media, getUrl } = setup({ baseUrl: "https://cdn.example.com" });
    const { id } = await media.upload.fromBuffer(Buffer.from("x"), { key: "a.jpg" });

    const url = await media.files.getUrl(id, { bypassCdn: true, expiresIn: 60 });
    expect(url).toBe("https://bucket.s3.amazonaws.com/a.jpg?sig=1");
    expect(getUrl).toHaveBeenCalledWith("a.jpg", { expiresIn: 60 });
  });

  it("uses the storage URL when no CDN is configured", async () => {
    const { media } = setup();
    const { id } = await media.upload.fromBuffer(Buffer.from("x"), { key: "a.jpg" });
    expect(await media.files.getUrl(id)).toBe("https://bucket.s3.amazonaws.com/a.jpg?sig=1");
  });

  it("serves streaming playback URLs from the CDN, even without storage getUrl", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage();
    const media = createBetterMedia({
      storage,
      database: db,
      cdn: { baseUrl: "https://cdn.example.com" },
    });
    await db.create({
      model: "media_versions",
      data: {
        id: "v1",
        mediaId: "m1",
        type: "compressed",
        storageKey: "streaming/m1/hls/master.m3u8",
        mimeType: "application/vnd.apple.mpegurl",
      },
    });

    const playback = await media.stream.getPlaybackUrl("m1");
    expect(playback?.url).toBe("https://cdn.example.com/streaming/m1/hls/master.m3u8");
    const [variant] = await media.stream.getVariants("m1");
    expect(variant?.url).toBe("https://cdn.example.com/streaming/m1/hls/master.m3u8");
  });

  it("rejects an invalid baseUrl at startup", () => {
    const { storage } = fakeStorage();
    const database = fakeDatabase();
    expect(() =>
      createBetterMedia({ storage, database, cdn: { baseUrl: "cdn.example.com" } })
    ).toThrow(/not a valid URL/);
    expect(() =>
      createBetterMedia({ storage, database, cdn: { baseUrl: "ftp://cdn.example.com" } })
    ).toThrow(/http\(s\)/);
  });
});

describe("system.clearStorage", () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
  });

  function setup() {
    const db = fakeDatabase();
    const fake = fakeStorage();
    const clear = jest.fn(async () => fake.store.clear());
    const list = jest.fn(async () => ({
      items: [...fake.store.keys()].map((key) => ({ key })),
    }));
    Object.assign(fake.storage, { clear, list });
    const media = createBetterMedia({ storage: fake.storage, database: db });
    return { media, db, clear, ...fake };
  }

  async function refusal(p: Promise<unknown>): Promise<SafetyError> {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(SafetyError);
    return err as SafetyError;
  }

  it("refuses without confirm and deletes nothing", async () => {
    const { media, db, store, clear } = setup();
    await media.upload.fromBuffer(Buffer.from("x"), { key: "a.jpg" });

    const err = await refusal(media.system.clearStorage());
    expect(err.message).toMatch(/confirm: true/);
    expect(err.code).toBe("SAFETY_CHECK_FAILED");
    expect(clear).not.toHaveBeenCalled();
    expect(store.size).toBe(1);
    expect(db.rows("media")).toHaveLength(1);
  });

  it("wipes storage and every table with confirm in test", async () => {
    const { media, db, store } = setup();
    await media.upload.fromBuffer(Buffer.from("x"), { key: "a.jpg" });
    await db.create({ model: "media_jobs", data: { id: "j1" } });

    const result = await media.system.clearStorage({ confirm: true });
    expect(result).toMatchObject({ dryRun: false, storageObjects: null });
    expect(result.records).toMatchObject({ media: 1, media_jobs: 1 });
    expect(store.size).toBe(0);
    expect(db.rows("media")).toEqual([]);
    expect(db.rows("media_jobs")).toEqual([]);
  });

  it.each(["production", "staging", undefined])(
    "refuses NODE_ENV=%s without force, even with confirm",
    async (value) => {
      if (value === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = value;
      const { media, clear } = setup();

      const err = await refusal(media.system.clearStorage({ confirm: true }));
      expect(err.message).toMatch(/force: true/);
      expect(clear).not.toHaveBeenCalled();
    }
  );

  it("runs in production with confirm and force", async () => {
    process.env.NODE_ENV = "production";
    const { media, clear } = setup();
    await media.system.clearStorage({ confirm: true, force: true });
    expect(clear).toHaveBeenCalled();
  });

  it("force alone is not enough", async () => {
    process.env.NODE_ENV = "production";
    const { media } = setup();
    await refusal(media.system.clearStorage({ force: true }));
  });

  it("dryRun counts without deleting, in any environment", async () => {
    process.env.NODE_ENV = "production";
    const { media, db, store, clear } = setup();
    await media.upload.fromBuffer(Buffer.from("x"), { key: "a.jpg" });
    await media.upload.fromBuffer(Buffer.from("y"), { key: "b.jpg" });

    const result = await media.system.clearStorage({ dryRun: true });
    expect(result).toMatchObject({ dryRun: true, storageObjects: 2 });
    expect(result.records.media).toBe(2);
    expect(clear).not.toHaveBeenCalled();
    expect(store.size).toBe(2);
    expect(db.rows("media")).toHaveLength(2);
  });
});
