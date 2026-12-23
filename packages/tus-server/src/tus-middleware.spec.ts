import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { FileStore, MemoryConfigstore } from "@tus/file-store";
import { Upload } from "tus-js-client";
import type { PipelinePlugin } from "@better-media/core";
import { createBetterMedia } from "@better-media/framework";
import { FileSystemStorageAdapter } from "@better-media/adapter-storage-filesystem";
import { memoryDatabase } from "@better-media/adapter-db-memory";
import { createTusMiddleware, tusError, type TusMiddlewareOptions } from "./index";

/** Rejects any file whose bytes start with "bad". */
const gatekeeper: PipelinePlugin = {
  name: "gatekeeper",
  runtimeManifest: {
    id: "test-gatekeeper",
    version: "0.0.0",
    trustLevel: "untrusted",
    capabilities: ["file.read"],
    namespace: "gatekeeper",
  },
  apply(runtime) {
    runtime.hooks["validation:run"].tap(
      "gatekeeper",
      async (context) => {
        const bytes = (await context.storage.get(context.file.key))?.toString() ?? "";
        if (bytes.startsWith("bad")) return { valid: false, message: "rejected by gatekeeper" };
      },
      { mode: "sync" }
    );
  },
};

let dir: string;
let http: HttpServer | undefined;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "bm-tus-"));
});

afterEach(async () => {
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
  http = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function setup(options: Partial<TusMiddlewareOptions> = {}, datastoreDir = dir) {
  const database = memoryDatabase();
  const storage = new FileSystemStorageAdapter({ baseDir: dir });
  const media = createBetterMedia({ storage, database, plugins: [gatekeeper] });
  // Same directory as the storage adapter; upload info kept in memory, not as .json files.
  const datastore = new FileStore({
    directory: datastoreDir,
    configstore: new MemoryConfigstore(),
  });
  const tus = createTusMiddleware(media, { datastore, storage, ...options });
  http = createServer((req, res) => void tus(req, res));
  await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(http.address() as AddressInfo).port}/files`;
  return { media, database, endpoint };
}

type Outcome = { ok: true; id: string | null; url: string } | { ok: false; status?: number };

function upload(
  endpoint: string,
  data: Buffer,
  opts: {
    metadata?: Record<string, string>;
    chunkSize?: number;
    headers?: Record<string, string>;
  } = {}
): Promise<Outcome> {
  return new Promise((resolve) => {
    const u = new Upload(data, {
      endpoint,
      chunkSize: opts.chunkSize ?? 64 * 1024,
      metadata: opts.metadata ?? { filename: "clip.mp4", filetype: "video/mp4" },
      headers: opts.headers,
      retryDelays: [],
      onSuccess: (payload) =>
        resolve({
          ok: true,
          id: payload.lastResponse.getHeader("Better-Media-Id") ?? null,
          url: u.url!,
        }),
      onError: (err) => {
        const res = (err as { originalResponse?: { getStatus(): number } }).originalResponse;
        resolve({ ok: false, status: res?.getStatus() });
      },
    });
    u.start();
  });
}

describe("createTusMiddleware", () => {
  it("uploads in chunks and records the file through media.upload.complete", async () => {
    const onComplete = jest.fn();
    const { media, endpoint } = await setup({
      metadata: () => ({ ownerId: "user-1" }),
      onComplete,
    });
    const data = Buffer.alloc(200 * 1024, 7);

    const result = await upload(endpoint, data);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.id).toEqual(expect.any(String));
    const record = await media.files.get(result.id!);
    expect(record).toMatchObject({
      filename: "clip.mp4",
      mimeType: "video/mp4",
      size: 200 * 1024,
      ownerId: "user-1",
    });
    const key = record!.storageKey as string;
    expect(key).toMatch(/^[0-9a-f-]{36}\.mp4$/);
    expect(await readFile(path.join(dir, key))).toEqual(data);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({ id: result.id, key }),
      expect.objectContaining({ upload: expect.objectContaining({ id: key }) })
    );
    // No tus .json sidecars next to the media with an in-memory configstore.
    expect(await readdir(dir)).toEqual([key]);
  });

  it("resumes an interrupted upload from the server's offset", async () => {
    const { media, endpoint } = await setup();
    const data = Buffer.alloc(300 * 1024, 3);

    // First attempt: send one chunk, then abort.
    const url = await new Promise<string>((resolve, reject) => {
      const first = new Upload(data, {
        endpoint,
        chunkSize: 100 * 1024,
        metadata: { filename: "big.bin" },
        retryDelays: [],
        onChunkComplete: () => {
          void first.abort().then(() => resolve(first.url!));
        },
        onError: reject,
      });
      first.start();
    });

    const sent: number[] = [];
    const id = await new Promise<string | null>((resolve, reject) => {
      const second = new Upload(data, {
        uploadUrl: url,
        chunkSize: 100 * 1024,
        retryDelays: [],
        onChunkComplete: (_size, accepted) => sent.push(accepted),
        onSuccess: (p) => resolve(p.lastResponse.getHeader("Better-Media-Id") ?? null),
        onError: reject,
      });
      second.start();
    });

    // The resumed upload started from 100 KiB instead of 0.
    expect(sent[0]).toBe(200 * 1024);
    const record = await media.files.get(id!);
    expect(await readFile(path.join(dir, record!.storageKey as string))).toEqual(data);
  });

  it("supports keys with slashes", async () => {
    const { media, endpoint } = await setup({ key: () => "users/u1/avatar.png" });

    const result = await upload(endpoint, Buffer.from("png-bytes"), {
      metadata: { filename: "me.png", filetype: "image/png" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new URL(result.url).pathname).not.toContain("users/u1");
    const record = await media.files.get(result.id!);
    expect(record?.storageKey).toBe("users/u1/avatar.png");
    expect((await readFile(path.join(dir, "users/u1/avatar.png"))).toString()).toBe("png-bytes");
  });

  it("rejects keys that escape the storage root", async () => {
    const { endpoint } = await setup({ key: () => "../outside.bin" });
    expect(await upload(endpoint, Buffer.from("x"))).toEqual({ ok: false, status: 400 });
  });

  it("rejects requests that authorize() refuses", async () => {
    const { endpoint } = await setup({
      authorize: ({ nodeRequest }) => {
        if (nodeRequest?.headers.authorization !== "Bearer ok") throw tusError(401, "Sign in");
      },
    });

    expect(await upload(endpoint, Buffer.from("x"))).toEqual({ ok: false, status: 401 });
    const ok = await upload(endpoint, Buffer.from("x"), {
      headers: { Authorization: "Bearer ok" },
    });
    expect(ok.ok).toBe(true);
  });

  it("returns 413 for an upload over maxSize, before storing anything", async () => {
    const { endpoint } = await setup({ maxSize: 1024 });
    expect(await upload(endpoint, Buffer.alloc(2048))).toEqual({ ok: false, status: 413 });
    expect(await readdir(dir)).toEqual([]);
  });

  it("returns 422 and removes the file when a plugin rejects it", async () => {
    const { database, endpoint } = await setup();

    const result = await upload(endpoint, Buffer.from("bad file"));

    expect(result).toEqual({ ok: false, status: 422 });
    expect(await readdir(dir)).toEqual([]);
    expect(await database.findMany({ model: "media" })).toEqual([]);
  });

  it("fails with 500 when the datastore writes where storage can't see (storage option)", async () => {
    const elsewhere = path.join(dir, "elsewhere");
    const { database, endpoint } = await setup({}, elsewhere);

    expect(await upload(endpoint, Buffer.from("x"))).toEqual({ ok: false, status: 500 });
    expect(await database.findMany({ model: "media" })).toEqual([]);
  });
});
