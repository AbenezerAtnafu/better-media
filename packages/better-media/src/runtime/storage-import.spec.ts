import type {
  DatabaseAdapter,
  ListOptions,
  ListResult,
  StorageAdapter,
  WhereClause,
} from "@better-media/core";
import { createBetterMedia } from "../index";
import type { ImportFileResult } from "./runtime.interface";
import { importFromStorage, importRecordId, type ImportDeps } from "./storage-import";

type Row = Record<string, unknown>;

/** Just enough of a database for the importer and the pipeline. */
function fakeDatabase() {
  const tables = new Map<string, Row[]>();
  const rows = (model: string) => {
    if (!tables.has(model)) tables.set(model, []);
    return tables.get(model)!;
  };
  const matches = (row: Row, where: WhereClause = []) =>
    where.every((c) =>
      c.operator === "in" ? (c.value as unknown[]).includes(row[c.field]) : row[c.field] === c.value
    );

  const db = {
    tables,
    rows,
    lookups: 0,
    async create({ model, data }: { model: string; data: Row }) {
      if (rows(model).some((r) => r.id === data.id)) throw new Error(`duplicate id ${data.id}`);
      rows(model).push({ ...data });
      return data;
    },
    async findOne({ model, where }: { model: string; where?: WhereClause }) {
      return rows(model).find((r) => matches(r, where)) ?? null;
    },
    async findMany({ model, where }: { model: string; where?: WhereClause }) {
      db.lookups++;
      return rows(model).filter((r) => matches(r, where));
    },
    async update({ model, where, update }: { model: string; where: WhereClause; update: Row }) {
      const row = rows(model).find((r) => matches(r, where));
      if (row) Object.assign(row, update);
      return row ?? null;
    },
    async delete({ model, where }: { model: string; where: WhereClause }) {
      tables.set(
        model,
        rows(model).filter((r) => !matches(r, where))
      );
    },
  };
  return db;
}

/** The fake database plus a multi-row insert that skips existing IDs, like Postgres. */
function batchingDatabase() {
  const db = fakeDatabase();
  const calls: number[] = [];
  const createMany = jest.fn(async ({ model, data }: { model: string; data: Row[] }) => {
    calls.push(data.length);
    // Yield first so two imports can interleave, like separate connections.
    await new Promise((r) => setTimeout(r, 1));
    const ids: unknown[] = [];
    for (const row of data) {
      if (db.rows(model).some((r) => r.id === row.id)) continue;
      db.rows(model).push({ ...row });
      ids.push(row.id);
    }
    return ids;
  });
  return Object.assign(db, { createMany, calls });
}

/** Storage that lists in sorted pages, like S3. */
function fakeStorage(files: Record<string, string>, extra: Partial<StorageAdapter> = {}) {
  const store = new Map<string, Buffer>(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
  const listCalls: (ListOptions | undefined)[] = [];
  const storage: StorageAdapter = {
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
    async exists(key) {
      return store.has(key);
    },
    async list(prefix: string, options?: ListOptions): Promise<ListResult> {
      listCalls.push(options);
      const after = options?.continuationToken;
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix) && (after === undefined || k > after))
        .sort();
      const limit = options?.limit ?? 1000;
      const page = keys.slice(0, limit);
      return {
        items: page.map((key) => ({
          key,
          size: store.get(key)!.length,
          lastModified: new Date("2024-03-01T10:00:00Z"),
          etag: `"etag-${key}"`,
        })),
        nextToken: keys.length > limit ? page[page.length - 1] : undefined,
      };
    },
    ...extra,
  };
  return { storage, store, listCalls };
}

function deps(
  storage: StorageAdapter,
  db: ReturnType<typeof fakeDatabase>,
  process: ImportDeps["process"] = jest.fn().mockResolvedValue(undefined)
): ImportDeps {
  return { storage, database: db as unknown as DatabaseAdapter, process };
}

describe("import.fromStorage", () => {
  it("creates a record for every stored file", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({
      "uploads/cat.JPG": "meow",
      "uploads/docs/report.pdf": "pdf!",
    });

    const report = await importFromStorage(deps(storage, db));

    expect(report).toMatchObject({ scanned: 2, imported: 2, existing: 0, failed: [] });
    const [cat, pdf] = db
      .rows("media")
      .sort((a, b) => String(a.filename).localeCompare(String(b.filename)));
    expect(cat).toMatchObject({
      filename: "cat.JPG",
      extension: ".jpg",
      mimeType: "image/jpeg",
      size: 4,
      storageKey: "uploads/cat.JPG",
      status: "PENDING_VERIFICATION",
      createdAt: new Date("2024-03-01T10:00:00Z"),
      metadata: {
        import: expect.objectContaining({
          source: "storage",
          etag: '"etag-uploads/cat.JPG"',
          lastModified: "2024-03-01T10:00:00.000Z",
        }),
      },
    });
    expect(typeof cat!.id).toBe("string");
    expect(pdf).toMatchObject({ filename: "report.pdf", mimeType: "application/pdf" });
  });

  it("skips files that already have a record when run again", async () => {
    const db = fakeDatabase();
    const { storage, store } = fakeStorage({ "a.png": "1", "b.png": "2" });

    await importFromStorage(deps(storage, db));
    store.set("c.png", Buffer.from("3"));
    const again = await importFromStorage(deps(storage, db));

    expect(again).toMatchObject({ scanned: 3, imported: 1, existing: 2 });
    expect(db.rows("media")).toHaveLength(3);
  });

  it("skips versions and files plugins derived from existing records", async () => {
    const db = fakeDatabase();
    db.rows("media").push({ id: "11111111-2222-4333-8444-555555555555", storageKey: "video.mp4" });
    db.rows("media_versions").push({ id: "v1", storageKey: "custom/thumb.jpg" });
    const { storage } = fakeStorage({
      "video.mp4": "v",
      "custom/thumb.jpg": "t",
      "streaming/11111111-2222-4333-8444-555555555555/hls/master.m3u8": "m",
      "versions/11111111-2222-4333-8444-555555555555/small.webp": "s",
      // Same layout, but no record owns it: a real file, so it is imported.
      "streaming/99999999-2222-4333-8444-555555555555/hls/master.m3u8": "m",
      // Not a record ID at all.
      "streaming/other/hls/master.m3u8": "m",
      // A user folder that happens to share a plugin prefix.
      "audio/song.mp3": "a",
    });

    const report = await importFromStorage(deps(storage, db));

    expect(report).toMatchObject({ scanned: 7, existing: 2, derivatives: 2, imported: 3 });
    expect(
      db
        .rows("media")
        .map((r) => r.storageKey)
        .sort()
    ).toEqual([
      "audio/song.mp3",
      "streaming/99999999-2222-4333-8444-555555555555/hls/master.m3u8",
      "streaming/other/hls/master.m3u8",
      "video.mp4",
    ]);
  });

  it("uses custom derivative prefixes", async () => {
    const db = fakeDatabase();
    db.rows("media").push({ id: "11111111-2222-4333-8444-555555555555", storageKey: "x.mp4" });
    const { storage } = fakeStorage({
      "x.mp4": "x",
      "derived/11111111-2222-4333-8444-555555555555/a.jpg": "a",
    });

    const report = await importFromStorage(deps(storage, db), {
      derivativePrefixes: ["derived"],
    });

    expect(report).toMatchObject({ derivatives: 1, imported: 0 });
  });

  it("ignores folder placeholders", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({ "photos/": "", "photos/a.jpg": "a" });

    const report = await importFromStorage(deps(storage, db));

    expect(report).toMatchObject({ scanned: 1, imported: 1 });
  });

  it("only lists under the prefix", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({ "uploads/a.jpg": "a", "tmp/b.jpg": "b" });

    const report = await importFromStorage(deps(storage, db), { prefix: "uploads/" });

    expect(report.imported).toBe(1);
    expect(db.rows("media")[0]!.storageKey).toBe("uploads/a.jpg");
  });

  describe("map", () => {
    it("sets fields from the app's old table and leaves files out", async () => {
      const db = fakeDatabase();
      const { storage } = fakeStorage({ "u/1.jpg": "1", "u/2.jpg": "2", "u/tmp.part": "x" });
      const legacy: Record<string, { userId: string; name: string; at: Date }> = {
        "u/1.jpg": { userId: "user-9", name: "Holiday.jpg", at: new Date("2019-05-05") },
      };

      const report = await importFromStorage(deps(storage, db), {
        map: async (object) => {
          if (object.key.endsWith(".part")) return null;
          const row = legacy[object.key];
          if (!row) return undefined;
          return {
            id: "legacy-1",
            ownerId: row.userId,
            filename: row.name,
            createdAt: row.at,
            visibility: "private",
            metadata: { album: "summer" },
          };
        },
      });

      expect(report).toMatchObject({ imported: 2, excluded: 1 });
      const mapped = db.rows("media").find((r) => r.storageKey === "u/1.jpg");
      expect(mapped).toMatchObject({
        id: "legacy-1",
        ownerId: "user-9",
        filename: "Holiday.jpg",
        createdAt: new Date("2019-05-05"),
        visibility: "private",
        metadata: { album: "summer", import: expect.objectContaining({ source: "storage" }) },
      });
      expect(db.rows("media").find((r) => r.storageKey === "u/2.jpg")).toMatchObject({
        filename: "2.jpg",
      });
    });

    it("reports a file whose map throws and carries on", async () => {
      const db = fakeDatabase();
      const { storage } = fakeStorage({ "a.jpg": "a", "b.jpg": "b" });

      const report = await importFromStorage(deps(storage, db), {
        map: (object) => {
          if (object.key === "a.jpg") throw new Error("lookup failed");
          return undefined;
        },
      });

      expect(report.imported).toBe(1);
      expect(report.failed).toEqual([{ key: "a.jpg", error: new Error("lookup failed") }]);
    });

    it("reports a record the database rejects", async () => {
      const db = fakeDatabase();
      db.rows("media").push({ id: "taken", storageKey: "elsewhere.jpg" });
      const { storage } = fakeStorage({ "a.jpg": "a" });

      const report = await importFromStorage(deps(storage, db), { map: () => ({ id: "taken" }) });

      expect(report.imported).toBe(0);
      expect(report.failed[0]!.error.message).toMatch(/duplicate id/);
    });
  });

  it("writes nothing on a dry run", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({ "a.jpg": "a", "b.jpg": "b" });

    const report = await importFromStorage(deps(storage, db), { dryRun: true });

    expect(report).toMatchObject({ imported: 2, dryRun: true });
    expect(db.rows("media")).toHaveLength(0);
  });

  it("pages through storage and reports progress", async () => {
    const db = fakeDatabase();
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.jpg`, "x"]));
    const { storage, listCalls } = fakeStorage(files);
    const onProgress = jest.fn();

    const report = await importFromStorage(deps(storage, db), { pageSize: 2, onProgress });

    expect(report.imported).toBe(5);
    expect(report.cursor).toBeUndefined();
    expect(listCalls.map((c) => c?.limit)).toEqual([2, 2, 2]);
    expect(onProgress.mock.calls.map(([p]) => [p.scanned, p.imported, p.cursor])).toEqual([
      [2, 2, "f1.jpg"],
      [4, 4, "f3.jpg"],
      [5, 5, undefined],
    ]);
  });

  it("stops on abort and resumes from the cursor", async () => {
    const db = fakeDatabase();
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.jpg`, "x"]));
    const { storage } = fakeStorage(files);
    const controller = new AbortController();

    const first = await importFromStorage(deps(storage, db), {
      pageSize: 2,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });
    expect(first).toMatchObject({ imported: 2, cursor: "f1.jpg" });

    const rest = await importFromStorage(deps(storage, db), { pageSize: 2, cursor: first.cursor });
    expect(rest).toMatchObject({ scanned: 3, imported: 3, existing: 0 });
    expect(db.rows("media")).toHaveLength(5);
  });

  it("looks up existing keys once per page, not per file", async () => {
    const db = fakeDatabase();
    const files = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}.jpg`, "x"]));
    const { storage } = fakeStorage(files);

    await importFromStorage(deps(storage, db), { pageSize: 10 });

    // media + media_versions per page; no derivative lookups.
    expect(db.lookups).toBe(4);
  });

  describe("process", () => {
    it("runs the pipeline for each new record", async () => {
      const db = fakeDatabase();
      const { storage } = fakeStorage({ "a.png": "a" });
      const process = jest.fn().mockResolvedValue(undefined);

      const report = await importFromStorage(deps(storage, db, process), { process: true });

      expect(report.imported).toBe(1);
      const record = db.rows("media")[0]!;
      expect(record.status).toBe("PROCESSING");
      expect(process).toHaveBeenCalledWith(
        record.id,
        "a.png",
        { originalName: "a.png", mimeType: "image/png", size: 1 },
        record.metadata
      );
    });

    it("removes the record when processing fails so a rerun retries it", async () => {
      const db = fakeDatabase();
      const { storage } = fakeStorage({ "bad.png": "a", "good.png": "b" });
      const process = jest.fn(async (_id: string, key: string) => {
        if (key === "bad.png") throw new Error("virus found");
      });

      const report = await importFromStorage(deps(storage, db, process), { process: true });

      expect(report.imported).toBe(1);
      expect(report.failed).toEqual([{ key: "bad.png", error: new Error("virus found") }]);
      expect(db.rows("media").map((r) => r.storageKey)).toEqual(["good.png"]);
    });

    it("limits how many files are processed at once", async () => {
      const db = fakeDatabase();
      const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.jpg`, "x"]));
      const { storage } = fakeStorage(files);
      let running = 0;
      let peak = 0;
      const process = jest.fn(async () => {
        peak = Math.max(peak, ++running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
      });

      await importFromStorage(deps(storage, db, process), { process: true, concurrency: 2 });

      expect(process).toHaveBeenCalledTimes(8);
      expect(peak).toBe(2);
    });
  });

  describe("which files are new and which are already there", () => {
    const OWNER = "11111111-2222-4333-8444-555555555555";

    it("reports every file's outcome and how existing ones got there", async () => {
      const db = fakeDatabase();
      db.rows("media").push(
        { id: OWNER, storageKey: "uploaded.mp4", metadata: {} },
        {
          id: "imp-1",
          storageKey: "imported.jpg",
          metadata: { import: { source: "storage", importedAt: "2026-01-02T00:00:00.000Z" } },
        }
      );
      db.rows("media_versions").push({ id: "v1", mediaId: OWNER, storageKey: "thumbs/v.jpg" });
      const { storage } = fakeStorage({
        "uploaded.mp4": "u",
        "imported.jpg": "i",
        "thumbs/v.jpg": "v",
        [`streaming/${OWNER}/master.m3u8`]: "m",
        "skip.tmp": "x",
        "fresh.png": "f",
      });
      const files: ImportFileResult[] = [];

      const report = await importFromStorage(deps(storage, db), {
        map: (o) => (o.key.endsWith(".tmp") ? null : undefined),
        onFile: (f) => files.push(f),
      });

      const byKey = Object.fromEntries(files.map((f) => [f.key, f]));
      expect(byKey["uploaded.mp4"]).toEqual({
        key: "uploaded.mp4",
        status: "existing",
        recordId: OWNER,
        previously: "upload",
      });
      expect(byKey["imported.jpg"]).toEqual({
        key: "imported.jpg",
        status: "existing",
        recordId: "imp-1",
        previously: "import",
        importedAt: "2026-01-02T00:00:00.000Z",
      });
      expect(byKey["thumbs/v.jpg"]).toMatchObject({ status: "existing", previously: "version" });
      expect(byKey[`streaming/${OWNER}/master.m3u8`]).toEqual({
        key: `streaming/${OWNER}/master.m3u8`,
        status: "derivative",
        recordId: OWNER,
      });
      expect(byKey["skip.tmp"]).toEqual({ key: "skip.tmp", status: "excluded" });
      expect(byKey["fresh.png"]).toEqual({
        key: "fresh.png",
        status: "new",
        recordId: importRecordId("fresh.png"),
      });
      expect(files).toHaveLength(6);
      expect(report).toMatchObject({ imported: 1, existing: 3, derivatives: 1, excluded: 1 });
    });

    it("gives each key a stable ID", () => {
      expect(importRecordId("a/b.jpg")).toBe(importRecordId("a/b.jpg"));
      expect(importRecordId("a/b.jpg")).not.toBe(importRecordId("a/c.jpg"));
      expect(importRecordId("a/b.jpg")).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    });

    it("never creates two records when two imports run at once", async () => {
      const db = fakeDatabase();
      const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.jpg`, "x"]));
      const { storage } = fakeStorage(files);

      const [a, b] = await Promise.all([
        importFromStorage(deps(storage, db), { pageSize: 7 }),
        importFromStorage(deps(storage, db), { pageSize: 7 }),
      ]);

      expect(db.rows("media")).toHaveLength(30);
      expect(new Set(db.rows("media").map((r) => r.storageKey)).size).toBe(30);
      expect(a.imported + b.imported).toBe(30);
      expect(a.imported + a.existing).toBe(30);
      expect(b.imported + b.existing).toBe(30);
      expect([...a.failed, ...b.failed]).toEqual([]);
    });
  });

  describe("force", () => {
    it("re-imports files that already have a record, keeping their ID and name", async () => {
      const db = fakeDatabase();
      db.rows("media").push({
        id: "rec-up",
        storageKey: "photo.jpg",
        status: "PROCESSING",
        filename: "My holiday.jpg",
        size: 1,
        metadata: { album: "summer" },
        createdAt: new Date("2020-01-01"),
      });
      db.rows("media_versions").push({ id: "v1", mediaId: "rec-up", storageKey: "v/small.jpg" });
      const { storage } = fakeStorage({
        "photo.jpg": "bigger now",
        "v/small.jpg": "s",
        "new.jpg": "n",
      });
      const files: ImportFileResult[] = [];

      const report = await importFromStorage(deps(storage, db), {
        force: true,
        map: () => ({ ownerId: "user-7" }),
        onFile: (f) => files.push(f),
      });

      expect(report).toMatchObject({ imported: 1, replaced: 1, existing: 1 });
      expect(files.find((f) => f.key === "photo.jpg")).toEqual({
        key: "photo.jpg",
        status: "replaced",
        recordId: "rec-up",
        previously: "upload",
      });
      // The version stays part of its record.
      expect(files.find((f) => f.key === "v/small.jpg")).toMatchObject({ previously: "version" });
      expect(db.rows("media")).toHaveLength(2);
      expect(db.rows("media").find((r) => r.id === "rec-up")).toMatchObject({
        filename: "My holiday.jpg",
        createdAt: new Date("2020-01-01"),
        // Not processed again, so the status it had stays.
        status: "PROCESSING",
        size: 10,
        ownerId: "user-7",
        metadata: { album: "summer", import: expect.objectContaining({ source: "storage" }) },
      });
    });

    it("only reports what it would replace on a dry run", async () => {
      const db = fakeDatabase();
      db.rows("media").push({ id: "r1", storageKey: "a.jpg", size: 1, metadata: {} });
      const { storage } = fakeStorage({ "a.jpg": "changed" });

      const report = await importFromStorage(deps(storage, db), { force: true, dryRun: true });

      expect(report).toMatchObject({ replaced: 1, imported: 0 });
      expect(db.rows("media")[0]).toMatchObject({ size: 1 });
    });

    it("runs the plugins again and keeps the record if they fail", async () => {
      const db = fakeDatabase();
      db.rows("media").push({ id: "r1", storageKey: "a.jpg", metadata: {} });
      const { storage } = fakeStorage({ "a.jpg": "a" });
      const process = jest.fn().mockRejectedValue(new Error("scanner down"));

      const report = await importFromStorage(deps(storage, db, process), {
        force: true,
        process: true,
      });

      expect(process).toHaveBeenCalledWith("r1", "a.jpg", expect.anything(), expect.anything());
      expect(report.failed).toEqual([{ key: "a.jpg", error: new Error("scanner down") }]);
      expect(db.rows("media")).toHaveLength(1);
    });
  });

  describe("at scale", () => {
    it("inserts each page's new records in one statement", async () => {
      const db = batchingDatabase();
      const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`f${i}.jpg`, "x"]));
      const { storage } = fakeStorage(files);
      const create = jest.spyOn(db, "create");

      const report = await importFromStorage(deps(storage, db), { pageSize: 10 });

      expect(report).toMatchObject({ imported: 25, failed: [] });
      expect(db.calls).toEqual([10, 10, 5]);
      expect(create).not.toHaveBeenCalled();
      expect(db.rows("media")).toHaveLength(25);
    });

    it("reports a record another import inserted first as already there", async () => {
      const db = batchingDatabase();
      const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.jpg`, "x"]));
      const { storage } = fakeStorage(files);

      const [a, b] = await Promise.all([
        importFromStorage(deps(storage, db), { pageSize: 7 }),
        importFromStorage(deps(storage, db), { pageSize: 7 }),
      ]);

      expect(db.rows("media")).toHaveLength(30);
      expect(a.imported + b.imported).toBe(30);
      expect(a.imported + a.existing).toBe(30);
      expect(b.imported + b.existing).toBe(30);
      expect([...a.failed, ...b.failed]).toEqual([]);
    });

    it("fails a file whose chosen ID belongs to another file", async () => {
      const db = batchingDatabase();
      db.rows("media").push({ id: "taken", storageKey: "elsewhere.jpg" });
      const { storage } = fakeStorage({ "a.jpg": "a", "b.jpg": "b" });

      const report = await importFromStorage(deps(storage, db), {
        map: (o) => (o.key === "a.jpg" ? { id: "taken" } : undefined),
      });

      expect(report.imported).toBe(1);
      expect(report.failed).toEqual([
        { key: "a.jpg", error: new Error("Another file's record already has the ID taken") },
      ]);
    });

    it("falls back to one insert per file when a batch fails", async () => {
      const db = batchingDatabase();
      db.createMany.mockRejectedValue(new Error("value too long"));
      const create = jest.spyOn(db, "create");
      const { storage } = fakeStorage({ "a.jpg": "a", "b.jpg": "b" });

      const report = await importFromStorage(deps(storage, db), { retries: 0 });

      expect(report).toMatchObject({ imported: 2, failed: [] });
      expect(create).toHaveBeenCalledTimes(2);
    });

    it("retries a listing that fails, then carries on", async () => {
      const db = fakeDatabase();
      const { storage } = fakeStorage({ "a.jpg": "a" });
      const list = storage.list!.bind(storage);
      storage.list = jest
        .fn()
        .mockRejectedValueOnce(new Error("ECONNRESET"))
        .mockImplementation(list);

      const report = await importFromStorage(deps(storage, db), { retries: 1 });

      expect(report.imported).toBe(1);
      expect(storage.list).toHaveBeenCalledTimes(2);
    });

    it("gives up after the retries", async () => {
      const db = fakeDatabase();
      const { storage } = fakeStorage({ "a.jpg": "a" });
      storage.list = jest.fn().mockRejectedValue(new Error("ECONNRESET"));

      await expect(importFromStorage(deps(storage, db), { retries: 1 })).rejects.toThrow(
        "ECONNRESET"
      );
      expect(storage.list).toHaveBeenCalledTimes(2);
    });

    it("warns when storage keys have no index", async () => {
      const db = Object.assign(fakeDatabase(), {
        __getMetadata: async () => [
          { name: "media", indexes: [{ columns: ["checksumSha256", "storageKey"] }] },
          { name: "media_versions", indexes: [{ columns: ["storageKey"] }] },
        ],
      });
      const { storage } = fakeStorage({});
      const onWarning = jest.fn();

      await importFromStorage(deps(storage, db), { onWarning });

      expect(onWarning).toHaveBeenCalledTimes(1);
      expect(onWarning.mock.calls[0]![0]).toMatch(
        /No index on storage_key in media:.*media migrate/
      );
    });

    it("stays quiet when the indexes are there", async () => {
      const db = Object.assign(fakeDatabase(), {
        __getMetadata: async () => [
          { name: "media", indexes: [{ columns: ["storageKey"] }] },
          { name: "media_versions", indexes: [{ columns: ["storageKey"] }] },
        ],
      });
      const onWarning = jest.fn();

      await importFromStorage(deps(fakeStorage({}).storage, db), { onWarning });

      expect(onWarning).not.toHaveBeenCalled();
    });
  });

  it("explains when the storage adapter cannot list", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({}, { list: undefined });

    await expect(importFromStorage(deps(storage, db))).rejects.toThrow(/list\(\)/);
  });

  it("rejects a bad page size", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({});

    await expect(importFromStorage(deps(storage, db), { pageSize: 0 })).rejects.toThrow(RangeError);
  });

  it("is available on the runtime and runs real plugins", async () => {
    const db = fakeDatabase();
    const { storage } = fakeStorage({ "old/photo.png": "png-bytes" });
    const seen: { key: string; metadata: Record<string, unknown> }[] = [];
    const media = createBetterMedia({
      storage,
      database: db as unknown as DatabaseAdapter,
      plugins: [
        {
          name: "spy",
          runtimeManifest: {
            id: "test-spy",
            version: "0.0.0",
            trustLevel: "untrusted",
            capabilities: ["file.read"],
            namespace: "spy",
          },
          apply(runtime) {
            runtime.hooks["upload:complete"].tap("spy", async (context) => {
              seen.push({ key: context.file.key, metadata: context.metadata });
            });
          },
        },
      ],
    });

    const report = await media.import.fromStorage({
      process: true,
      map: () => ({ ownerId: "user-1" }),
    });

    expect(report).toMatchObject({ imported: 1, failed: [] });
    expect(seen).toEqual([
      {
        key: "old/photo.png",
        metadata: expect.objectContaining({
          import: expect.objectContaining({ source: "storage" }),
        }),
      },
    ]);
    expect(db.rows("media")[0]).toMatchObject({ ownerId: "user-1", storageKey: "old/photo.png" });
  });
});
