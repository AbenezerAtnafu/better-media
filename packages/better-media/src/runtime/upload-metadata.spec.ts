import type { DatabaseAdapter } from "@better-media/core";
import { createBetterMedia } from "../index";
import { fakeDatabase, fakeStorage } from "./test-fakes";

function setup() {
  const { storage, store } = fakeStorage();
  const db = fakeDatabase();
  const media = createBetterMedia({
    storage,
    database: db as unknown as DatabaseAdapter,
    plugins: [],
  });
  return { media, store };
}

describe("metadata.filename", () => {
  it("is saved as the record's filename on ingest", async () => {
    const { media } = setup();
    const result = await media.upload.ingest({
      file: { buffer: Buffer.from("x") },
      key: "uploads/abc.bin",
      metadata: { filename: "report.pdf" },
    });
    expect(await media.files.get(result.id)).toMatchObject({
      filename: "report.pdf",
      extension: ".pdf",
    });
  });

  it("is saved as the record's filename on complete", async () => {
    const { media, store } = setup();
    store.set("uploads/def", Buffer.from("x"));
    const result = await media.upload.complete("uploads/def", { filename: "clip.mp4" });
    expect(await media.files.get(result.id)).toMatchObject({
      filename: "clip.mp4",
      extension: ".mp4",
    });
  });
});
