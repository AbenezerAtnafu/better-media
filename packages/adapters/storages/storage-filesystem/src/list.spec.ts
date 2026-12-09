import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileSystemStorageAdapter } from "./index";

describe("FileSystemStorageAdapter list", () => {
  let baseDir: string;
  let storage: FileSystemStorageAdapter;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-fs-list-"));
    storage = new FileSystemStorageAdapter({ baseDir });
    for (const key of ["uploads/b.jpg", "uploads/a.jpg", "uploads/2024/c.png", "other/d.txt"]) {
      await storage.put(key, Buffer.from(key));
    }
  });

  afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it("lists nested files with forward-slash keys in sorted order", async () => {
    const { items, nextToken } = await storage.list("");
    expect(items.map((i) => i.key)).toEqual([
      "other/d.txt",
      "uploads/2024/c.png",
      "uploads/a.jpg",
      "uploads/b.jpg",
    ]);
    expect(items[0]!.size).toBe(11);
    // fs builds its Date in another realm, so check the shape rather than instanceof.
    expect(items[0]!.lastModified!.getTime()).toBeGreaterThan(0);
    expect(nextToken).toBeUndefined();
  });

  it("filters by prefix, including partial file names", async () => {
    expect((await storage.list("uploads/")).items.map((i) => i.key)).toEqual([
      "uploads/2024/c.png",
      "uploads/a.jpg",
      "uploads/b.jpg",
    ]);
    expect((await storage.list("uploads/a")).items.map((i) => i.key)).toEqual(["uploads/a.jpg"]);
  });

  it("pages with a continuation token", async () => {
    const first = await storage.list("uploads/", { limit: 2 });
    expect(first.items.map((i) => i.key)).toEqual(["uploads/2024/c.png", "uploads/a.jpg"]);
    const second = await storage.list("uploads/", {
      limit: 2,
      continuationToken: first.nextToken,
    });
    expect(second.items.map((i) => i.key)).toEqual(["uploads/b.jpg"]);
    expect(second.nextToken).toBeUndefined();
  });

  it("returns nothing for a folder that does not exist", async () => {
    expect((await storage.list("missing/")).items).toEqual([]);
  });

  it("refuses a prefix outside the base directory", async () => {
    await expect(storage.list("../etc/")).rejects.toThrow(/outside base directory/);
  });
});
