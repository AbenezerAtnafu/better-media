import { type StorageAdapter, type DatabaseAdapter } from "@better-media/core";
import { createBetterMedia } from "../index";
import { mergeBatchMetadata, runBatchIngest } from "./batch-ingest";
import type { IngestInput, MediaResult } from "./runtime.interface";

const input = (name: string, metadata: Record<string, unknown> = {}): IngestInput => ({
  file: { buffer: Buffer.from(name) },
  key: name,
  metadata,
});

const okResult = (i: IngestInput): MediaResult => ({
  id: `id-${i.key}`,
  key: i.key!,
  status: "processed",
  metadata: i.metadata,
});

/** Ingest stub whose calls resolve/reject only when the test says so. */
function controlledIngest() {
  const pending = new Map<
    string,
    { input: IngestInput; resolve: () => void; reject: (e: unknown) => void }
  >();
  let active = 0;
  let maxActive = 0;
  const ingest = jest.fn(
    (i: IngestInput) =>
      new Promise<MediaResult>((resolve, reject) => {
        active++;
        maxActive = Math.max(maxActive, active);
        pending.set(i.key!, {
          input: i,
          resolve: () => {
            active--;
            resolve(okResult(i));
          },
          reject: (e) => {
            active--;
            reject(e);
          },
        });
      })
  );
  return { ingest, pending, maxActive: () => maxActive };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("runBatchIngest", () => {
  it("returns empty results for no inputs without calling onProgress", async () => {
    const onProgress = jest.fn();
    const result = await runBatchIngest([], jest.fn(), { onProgress });
    expect(result).toEqual({ succeeded: [], failed: [], skipped: [] });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("never runs more than `concurrency` ingests at once (default 3)", async () => {
    const c = controlledIngest();
    const inputs = ["a", "b", "c", "d", "e"].map((n) => input(n));
    const done = runBatchIngest(inputs, c.ingest);

    await flush();
    expect(c.ingest).toHaveBeenCalledTimes(3);

    c.pending.get("a")!.resolve();
    await flush();
    expect(c.ingest).toHaveBeenCalledTimes(4);

    for (const k of ["b", "c", "d", "e"]) {
      c.pending.get(k)!.resolve();
      await flush();
    }
    const result = await done;
    expect(c.maxActive()).toBe(3);
    expect(result.succeeded).toHaveLength(5);
  });

  it("honours a custom concurrency", async () => {
    const c = controlledIngest();
    const done = runBatchIngest(
      ["a", "b", "c"].map((n) => input(n)),
      c.ingest,
      { concurrency: 1 }
    );
    for (const k of ["a", "b", "c"]) {
      await flush();
      c.pending.get(k)!.resolve();
    }
    await done;
    expect(c.maxActive()).toBe(1);
  });

  it("rejects invalid concurrency", async () => {
    await expect(runBatchIngest([input("a")], jest.fn(), { concurrency: 0 })).rejects.toThrow(
      RangeError
    );
    await expect(runBatchIngest([input("a")], jest.fn(), { concurrency: 1.5 })).rejects.toThrow(
      RangeError
    );
  });

  it("continues past failures and reports results in input order (failFast: false)", async () => {
    const c = controlledIngest();
    const inputs = ["a", "b", "c", "d"].map((n) => input(n));
    const done = runBatchIngest(inputs, c.ingest, { concurrency: 4 });
    await flush();

    // Settle out of order, with two failures.
    c.pending.get("d")!.resolve();
    c.pending.get("b")!.reject(new Error("b broke"));
    c.pending.get("a")!.resolve();
    c.pending.get("c")!.reject("not an Error");

    const result = await done;
    expect(result.succeeded.map((r) => r.key)).toEqual(["a", "d"]);
    expect(result.failed.map((f) => f.input.key)).toEqual(["b", "c"]);
    expect(result.failed[0]!.error.message).toBe("b broke");
    expect(result.failed[1]!.error).toBeInstanceOf(Error);
    expect(result.failed[1]!.error.message).toBe("not an Error");
    expect(result.skipped).toEqual([]);
  });

  it("failFast stops starting new inputs, lets in-flight finish, and reports skipped", async () => {
    const c = controlledIngest();
    const inputs = ["a", "b", "c", "d", "e"].map((n) => input(n));
    const done = runBatchIngest(inputs, c.ingest, { concurrency: 2, failFast: true });
    await flush();

    c.pending.get("a")!.reject(new Error("a broke"));
    await flush();
    // b is still in flight; nothing new may start.
    expect(c.ingest).toHaveBeenCalledTimes(2);
    c.pending.get("b")!.resolve();

    const result = await done;
    expect(result.failed.map((f) => f.input.key)).toEqual(["a"]);
    expect(result.succeeded.map((r) => r.key)).toEqual(["b"]);
    expect(result.skipped.map((i) => i.key)).toEqual(["c", "d", "e"]);
  });

  it("fires onProgress after every settled input, including failures", async () => {
    const onProgress = jest.fn();
    const ingest = jest.fn(async (i: IngestInput) => {
      if (i.key === "b") throw new Error("nope");
      return okResult(i);
    });
    await runBatchIngest(
      ["a", "b", "c"].map((n) => input(n)),
      ingest,
      { onProgress, concurrency: 1 }
    );
    expect(onProgress.mock.calls).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it("survives an onProgress handler that throws", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runBatchIngest(
      ["a", "b"].map((n) => input(n)),
      async (i) => okResult(i),
      {
        onProgress: () => {
          throw new Error("ui bug");
        },
      }
    );
    expect(result.succeeded).toHaveLength(2);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("applies shared metadata, letting per-file values override and merging context", async () => {
    const ingest = jest.fn(async (i: IngestInput) => okResult(i));
    const original = input("a", { mimeType: "image/png", context: { requestId: "r1" } });
    const result = await runBatchIngest([original, input("b")], ingest, {
      metadata: { mimeType: "image/jpeg", source: "bulk", context: { tenantId: "t1" } },
    });

    expect(ingest.mock.calls[0]![0].metadata).toEqual({
      mimeType: "image/png",
      source: "bulk",
      context: { tenantId: "t1", requestId: "r1" },
    });
    expect(ingest.mock.calls[1]![0].metadata).toEqual({
      mimeType: "image/jpeg",
      source: "bulk",
      context: { tenantId: "t1" },
    });
    // The caller's input objects are not mutated.
    expect(original.metadata).toEqual({ mimeType: "image/png", context: { requestId: "r1" } });
    expect(result.succeeded).toHaveLength(2);
  });
});

describe("mergeBatchMetadata", () => {
  it("handles missing sides", () => {
    expect(mergeBatchMetadata(undefined, undefined)).toBeUndefined();
    expect(mergeBatchMetadata(undefined, { a: 1 })).toEqual({ a: 1 });
    expect(mergeBatchMetadata({ a: 1 }, undefined)).toEqual({ a: 1 });
  });

  it("does not add a context key when neither side has one", () => {
    expect(mergeBatchMetadata({ a: 1 }, { b: 2 })).toEqual({ a: 1, b: 2 });
  });
});

describe("media.upload.ingestMany (runtime)", () => {
  it("ingests through the real pipeline and collects a storage failure", async () => {
    const storage = {
      put: jest.fn(async (key: string) => {
        if (key === "bad.txt") throw new Error("disk full");
      }),
      get: jest.fn().mockResolvedValue(Buffer.from("")),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const database = {
      create: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      findOne: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    const onError = jest.fn();
    const onUploadComplete = jest.fn();
    const media = createBetterMedia({
      storage: storage as unknown as StorageAdapter,
      database: database as unknown as DatabaseAdapter,
      plugins: [],
      events: { onError, onUploadComplete },
    });

    const result = await media.upload.ingestMany(
      ["one.txt", "bad.txt", "two.txt"].map((key) => ({
        file: { buffer: Buffer.from(key) },
        key,
      })),
      { metadata: { context: { tenantId: "t1" } } }
    );

    expect(result.succeeded.map((r) => r.key)).toEqual(["one.txt", "two.txt"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.input.key).toBe("bad.txt");
    expect(result.failed[0]!.error.message).toBe("disk full");
    expect(storage.put).toHaveBeenCalledTimes(3);
    expect(onUploadComplete).toHaveBeenCalledTimes(2);
    expect(result.succeeded[0]!.metadata?.context).toEqual(
      expect.objectContaining({ tenantId: "t1" })
    );
  });
});
