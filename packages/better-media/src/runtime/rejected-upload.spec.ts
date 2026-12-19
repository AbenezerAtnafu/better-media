import type {
  DatabaseAdapter,
  PipelinePlugin,
  StorageAdapter,
  WhereClause,
} from "@better-media/core";
import { createBetterMedia, ValidationError } from "../index";

type Row = Record<string, unknown>;

function fakeDatabase() {
  const tables = new Map<string, Row[]>();
  const rows = (model: string) => {
    if (!tables.has(model)) tables.set(model, []);
    return tables.get(model)!;
  };
  const matches = (row: Row, where: WhereClause = []) =>
    where.every((c) => row[c.field] === c.value);
  const remove = (model: string, where: WhereClause) => {
    const before = rows(model).length;
    tables.set(
      model,
      rows(model).filter((r) => !matches(r, where))
    );
    return before - rows(model).length;
  };
  return {
    rows,
    async create({ model, data }: { model: string; data: Row }) {
      rows(model).push({ ...data });
      return data;
    },
    async findOne({ model, where }: { model: string; where?: WhereClause }) {
      return rows(model).find((r) => matches(r, where)) ?? null;
    },
    async findMany({ model, where }: { model: string; where?: WhereClause }) {
      return rows(model).filter((r) => matches(r, where));
    },
    async update({ model, where, update }: { model: string; where: WhereClause; update: Row }) {
      const row = rows(model).find((r) => matches(r, where));
      if (row) Object.assign(row, update);
      return row ?? null;
    },
    async delete({ model, where }: { model: string; where: WhereClause }) {
      remove(model, where);
    },
    async deleteMany({ model, where }: { model: string; where: WhereClause }) {
      return remove(model, where);
    },
  };
}

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.from(v)])
  );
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
  } as StorageAdapter;
  return { storage, store };
}

/** Rejects files whose content is "bad", like a sync validation or virus-scan plugin. */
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
        // Write a result row the way validation/scan plugins do, then reject.
        await context.database.create({
          model: "media_virus_scan_results",
          data: { id: `scan-${context.recordId}`, mediaId: context.recordId, status: "infected" },
        });
        const bytes = (await context.storage.get(context.file.key))?.toString() ?? "";
        if (bytes === "bad") return { valid: false, message: "rejected by gatekeeper" };
      },
      { mode: "sync" }
    );
  },
};

function setup(opts: { keep?: boolean; files?: Record<string, string> } = {}) {
  const db = fakeDatabase();
  const { storage, store } = fakeStorage(opts.files);
  const media = createBetterMedia({
    storage,
    database: db as unknown as DatabaseAdapter,
    plugins: [gatekeeper],
    ...(opts.keep ? { settings: { keepRejectedUploads: true } } : {}),
  });
  return { media, db, store };
}

describe("rejected uploads", () => {
  it("removes the stored object, the record and its result rows, then throws", async () => {
    const { media, db, store } = setup();

    const err = await media.upload
      .fromBuffer(Buffer.from("bad"), { key: "up/bad.png", metadata: { filename: "bad.png" } })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).message).toBe("rejected by gatekeeper");
    expect(store.has("up/bad.png")).toBe(false);
    expect(db.rows("media")).toEqual([]);
    expect(db.rows("media_virus_scan_results")).toEqual([]);
  });

  it("keeps accepted uploads", async () => {
    const { media, db, store } = setup();
    const result = await media.upload.fromBuffer(Buffer.from("good"), { key: "up/good.png" });
    expect(store.has("up/good.png")).toBe(true);
    expect(db.rows("media").map((r) => r.id)).toEqual([result.id]);
  });

  it("keeps rejected uploads with keepRejectedUploads", async () => {
    const { media, db, store } = setup({ keep: true });
    await expect(
      media.upload.fromBuffer(Buffer.from("bad"), { key: "up/bad.png" })
    ).rejects.toThrow(ValidationError);
    expect(store.has("up/bad.png")).toBe(true);
    expect(db.rows("media")).toHaveLength(1);
  });

  it("removes a rejected presigned upload on complete()", async () => {
    const { media, db, store } = setup({ files: { "direct/bad.png": "bad" } });
    await expect(media.upload.complete("direct/bad.png")).rejects.toThrow(ValidationError);
    expect(store.has("direct/bad.png")).toBe(false);
    expect(db.rows("media")).toEqual([]);
  });

  it("leaves a file that already had a record alone when complete() rejects it", async () => {
    const { media, db, store } = setup({ files: { "direct/bad.png": "bad" } });
    await db.create({ model: "media", data: { id: "existing", storageKey: "direct/bad.png" } });
    await expect(media.upload.complete("direct/bad.png")).rejects.toThrow(ValidationError);
    expect(store.has("direct/bad.png")).toBe(true);
    expect(db.rows("media").map((r) => r.id)).toEqual(["existing"]);
  });

  it("leaves existing files alone when reprocess() rejects them", async () => {
    const { media, db, store } = setup({ files: { "old/bad.png": "bad" } });
    await db.create({ model: "media", data: { id: "old", storageKey: "old/bad.png" } });
    await expect(media.files.reprocess("old")).rejects.toThrow(ValidationError);
    expect(store.has("old/bad.png")).toBe(true);
    expect(db.rows("media").map((r) => r.id)).toEqual(["old"]);
  });

  it("still throws the ValidationError when cleanup fails", async () => {
    const { media, db } = setup();
    db.deleteMany = async () => {
      throw new Error("db down");
    };
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await expect(media.upload.fromBuffer(Buffer.from("bad"), { key: "x.png" })).rejects.toThrow(
      ValidationError
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not fully remove rejected upload"),
      expect.any(Error)
    );
    warn.mockRestore();
  });
});
