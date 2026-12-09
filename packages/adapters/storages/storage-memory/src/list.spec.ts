import { memoryStorage } from "./index";

describe("memoryStorage list", () => {
  it("lists keys under a prefix in sorted pages", async () => {
    const storage = memoryStorage();
    for (const key of ["b/2.jpg", "a/1.jpg", "b/1.jpg", "b/3.jpg"]) {
      await storage.put(key, Buffer.from(key));
    }

    const first = await storage.list!("b/", { limit: 2 });
    expect(first.items.map((i) => i.key)).toEqual(["b/1.jpg", "b/2.jpg"]);
    expect(first.items[0]).toMatchObject({ size: 7, lastModified: expect.any(Date) });
    expect(first.nextToken).toBe("b/2.jpg");

    const second = await storage.list!("b/", { limit: 2, continuationToken: first.nextToken });
    expect(second.items.map((i) => i.key)).toEqual(["b/3.jpg"]);
    expect(second.nextToken).toBeUndefined();
  });

  it("lists everything with an empty prefix and forgets deleted keys", async () => {
    const storage = memoryStorage();
    await storage.put("x", Buffer.from("1"));
    await storage.put("y", Buffer.from("1"));
    await storage.delete("x");

    const { items } = await storage.list!("");
    expect(items.map((i) => i.key)).toEqual(["y"]);
  });
});
