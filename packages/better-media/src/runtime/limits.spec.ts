import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { StorageAdapter } from "@better-media/core";
import { createBetterMedia, QuotaExceededError, type LimitsConfig } from "../index";
import { SlidingWindowLimiter } from "../limits/limits";
import { fakeDatabase, fakeStorage } from "./test-fakes";

function setup(limits: LimitsConfig, extra: Partial<StorageAdapter> = {}) {
  const db = fakeDatabase();
  const fake = fakeStorage();
  Object.assign(fake.storage, extra);
  const media = createBetterMedia({ storage: fake.storage, database: db, limits });
  return { media, db, ...fake };
}

const bytes = (n: number) => Buffer.alloc(n, 1);

async function rejection(p: Promise<unknown>): Promise<QuotaExceededError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(QuotaExceededError);
  return err as QuotaExceededError;
}

describe("upload limits", () => {
  describe("maxFileSizeBytes", () => {
    it("rejects a large buffer before anything is stored", async () => {
      const { media, db, puts } = setup({ maxFileSizeBytes: 10 });
      const err = await rejection(media.upload.fromBuffer(bytes(11), { key: "big.bin" }));

      expect(err).toMatchObject({ quota: "maxFileSizeBytes", limit: 10, size: 11 });
      expect(err.name).toBe("QuotaExceededError");
      expect(puts).toEqual([]);
      expect(db.rows("media")).toEqual([]);
    });

    it("accepts a file at the limit", async () => {
      const { media, puts } = setup({ maxFileSizeBytes: 10 });
      await media.upload.fromBuffer(bytes(10), { key: "ok.bin" });
      expect(puts).toEqual(["ok.bin"]);
    });

    it("stops reading a stream as soon as it passes the limit", async () => {
      const { media, puts } = setup({ maxFileSizeBytes: 10 });
      let pulled = 0;
      const stream = Readable.from(
        (function* () {
          for (let i = 0; i < 100; i++) {
            pulled++;
            yield bytes(4);
          }
        })()
      );
      await rejection(media.upload.fromStream(stream, { key: "s.bin" }));
      expect(pulled).toBeLessThan(5);
      expect(puts).toEqual([]);
    });

    it("checks a path's size without reading it, and removes the temp file", async () => {
      const { media, puts } = setup({ maxFileSizeBytes: 10 });
      const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "bm-limits-")), "u.bin");
      await fs.writeFile(file, bytes(20));

      const err = await rejection(media.upload.fromPath(file, { key: "p.bin" }));
      expect(err.size).toBe(20);
      expect(puts).toEqual([]);
      await expect(fs.access(file)).rejects.toThrow();
    });

    it("refuses a presigned upload allowing more than the limit", async () => {
      const createPresignedUpload = jest.fn(async () => ({ url: "https://x", method: "POST" }));
      const { media } = setup({ maxFileSizeBytes: 10 }, {
        createPresignedUpload,
      } as unknown as Partial<StorageAdapter>);
      await rejection(
        media.upload.requestPresignedUpload("k", { contentType: "image/png", maxSizeBytes: 11 })
      );
      await media.upload.requestPresignedUpload("k", { contentType: "image/png", method: "POST" });
      expect(createPresignedUpload).toHaveBeenCalledWith("k", {
        contentType: "image/png",
        method: "POST",
        maxSizeBytes: 10,
      });
    });

    it("removes an over-size object on complete()", async () => {
      const { media, store, db } = setup({ maxFileSizeBytes: 10 });
      store.set("direct.bin", bytes(50));
      await rejection(media.upload.complete("direct.bin"));
      expect(store.has("direct.bin")).toBe(false);
      expect(db.rows("media")).toEqual([]);
    });
  });

  describe("maxStorageBytes", () => {
    it("rejects when the owner's stored files leave too little room, with remainingBytes", async () => {
      const { media, puts } = setup({ maxStorageBytes: 100 });
      await media.upload.fromBuffer(bytes(70), { key: "a", metadata: { ownerId: "u1" } });
      // Another owner's files don't count.
      await media.upload.fromBuffer(bytes(90), { key: "b", metadata: { ownerId: "u2" } });

      const err = await rejection(
        media.upload.fromBuffer(bytes(40), { key: "c", metadata: { ownerId: "u1" } })
      );
      expect(err).toMatchObject({
        quota: "maxStorageBytes",
        scope: "u1",
        limit: 100,
        size: 40,
        remainingBytes: 30,
      });
      expect(puts).toEqual(["a", "b"]);
      await media.upload.fromBuffer(bytes(30), { key: "d", metadata: { ownerId: "u1" } });
    });

    it("saves ownerId on the record", async () => {
      const { media } = setup({});
      const { id } = await media.upload.fromBuffer(bytes(1), {
        key: "a",
        metadata: { ownerId: "u1" },
      });
      expect((await media.files.get(id))?.ownerId).toBe("u1");
    });

    it("uses resolveQuota's scope, limit and usedBytes", async () => {
      const resolveQuota = jest.fn(async () => ({
        scope: "tenant-1",
        maxStorageBytes: 1000,
        usedBytes: 990,
      }));
      const { media } = setup({ maxStorageBytes: 1e9, resolveQuota });
      const err = await rejection(
        media.upload.fromBuffer(bytes(20), {
          key: "x",
          metadata: { context: { tenantId: "tenant-1" } },
        })
      );
      expect(err).toMatchObject({ scope: "tenant-1", limit: 1000, remainingBytes: 10 });
      expect(resolveQuota).toHaveBeenCalledWith(
        expect.objectContaining({ key: "x", metadata: { context: { tenantId: "tenant-1" } } })
      );
    });

    it("doesn't count the record a re-completed file replaces", async () => {
      const { media, store } = setup({ maxStorageBytes: 100 });
      store.set("k", bytes(80));
      await media.upload.complete("k");
      store.set("k", bytes(90));
      await media.upload.complete("k");
    });
  });

  describe("maxFilesPerMinute", () => {
    it("rejects uploads past the limit per scope, with retryAfterMs", async () => {
      const { media } = setup({ maxFilesPerMinute: 2 });
      const upload = (key: string, ownerId?: string) =>
        media.upload.fromBuffer(bytes(1), { key, metadata: ownerId ? { ownerId } : {} });

      await upload("1", "u1");
      await upload("2", "u1");
      const err = await rejection(upload("3", "u1"));
      expect(err.quota).toBe("maxFilesPerMinute");
      expect(err.retryAfterMs).toBeGreaterThan(0);
      expect(err.retryAfterMs).toBeLessThanOrEqual(60_000);
      // Other scopes have their own window.
      await upload("4", "u2");
      await upload("5");
    });

    it("slides the window", () => {
      const limiter = new SlidingWindowLimiter(1000);
      expect(limiter.take("s", 2, 0).ok).toBe(true);
      expect(limiter.take("s", 2, 500).ok).toBe(true);
      expect(limiter.take("s", 2, 900)).toEqual({ ok: false, retryAfterMs: 100 });
      expect(limiter.take("s", 2, 1001).ok).toBe(true);
    });
  });

  it("checks nothing without limits", async () => {
    const { media, puts } = setup({});
    await media.upload.fromBuffer(bytes(1000), { key: "a" });
    expect(puts).toEqual(["a"]);
  });
});
