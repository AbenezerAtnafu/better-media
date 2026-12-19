import { memoryDatabase } from "./index";

describe("memoryDatabase()", () => {
  it("delete({ model, where }) deletes from that model, as media.files.delete calls it", async () => {
    const db = memoryDatabase();
    await db.create({ model: "media", data: { id: "a" } });
    await db.create({ model: "media", data: { id: "b" } });

    await db.delete({ model: "media", where: [{ field: "id", value: "a" }] });

    expect(await db.findOne({ model: "media", where: [{ field: "id", value: "a" }] })).toBeNull();
    expect(
      await db.findOne({ model: "media", where: [{ field: "id", value: "b" }] })
    ).not.toBeNull();
  });

  it("delete(key) still removes from the legacy key-value table", async () => {
    const db = memoryDatabase() as ReturnType<typeof memoryDatabase> & {
      put(key: string, data: Record<string, unknown>): Promise<void>;
      get(key: string): Promise<unknown>;
      delete(key: string): Promise<void>;
    };
    await db.put("k", { value: 1 });
    expect(await db.get("k")).toMatchObject({ id: "k", value: 1 });
    await db.delete("k");
    expect(await db.get("k")).toBeNull();
  });
});
