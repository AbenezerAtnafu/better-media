import type { JobAdapter, PipelinePlugin } from "@better-media/core";
import { createBetterMedia, type BackgroundJobPayload } from "../index";
import { eventually, fakeDatabase, fakeStorage } from "./test-fakes";

/** A background plugin on process:run that emits metadata; `failures` makes the first runs throw. */
function thumbnailer(state: { failures: number; runs: number }): PipelinePlugin {
  return {
    name: "thumbnailer",
    runtimeManifest: {
      id: "test-thumbnailer",
      version: "0.0.0",
      trustLevel: "untrusted",
      capabilities: ["file.read", "metadata.write.own"],
      namespace: "thumbnailer",
    },
    executionMode: "background",
    apply(runtime) {
      runtime.hooks["process:run"].tap(
        "thumbnailer",
        async (_context, api) => {
          state.runs++;
          if (state.failures > 0) {
            state.failures--;
            throw new Error("ffmpeg exploded");
          }
          api.emitMetadata({ width: 320, frames: 1 });
        },
        { mode: "background" }
      );
    },
  };
}

/** A sync plugin that emits metadata during upload. */
const tagger: PipelinePlugin = {
  name: "tagger",
  runtimeManifest: {
    id: "test-tagger",
    version: "0.0.0",
    trustLevel: "untrusted",
    capabilities: ["file.read", "metadata.write.own"],
    namespace: "tagger",
  },
  apply(runtime) {
    runtime.hooks["validation:run"].tap(
      "tagger",
      async (_context, api) => {
        api.emitMetadata({ tags: ["cat"] });
      },
      { mode: "sync" }
    );
  },
};

function setup(opts: { failures?: number; jobs?: JobAdapter } = {}) {
  const state = { failures: opts.failures ?? 0, runs: 0 };
  const db = fakeDatabase();
  const { storage } = fakeStorage();
  const errors: Error[] = [];
  const processed: string[] = [];
  const media = createBetterMedia({
    storage,
    database: db,
    plugins: [tagger, thumbnailer(state)],
    jobs: opts.jobs,
    events: {
      onError: (err) => void errors.push(err),
      onProcessingComplete: (e) => void processed.push(e.pluginName),
    },
  });
  return { media, db, state, errors, processed };
}

const jobsOf = (db: ReturnType<typeof fakeDatabase>) => db.rows("media_jobs");

describe("job status tracking", () => {
  it("records a background job from pending to completed", async () => {
    const { media, db, processed } = setup();
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), { key: "a.png" });

    // Recorded when queued, before the in-memory worker picks it up.
    expect(jobsOf(db)).toHaveLength(1);
    expect(jobsOf(db)[0]).toMatchObject({
      mediaId: id,
      hookName: "process:run",
      pluginName: "thumbnailer",
      type: "thumbnailer",
      status: "pending",
      attempts: 0,
    });
    expect((await media.files.getStatus(id))?.state).toBe("processing");

    await eventually(() => jobsOf(db)[0]!.status === "completed");
    const status = await media.files.getStatus(id);
    expect(status?.state).toBe("ready");
    expect(status?.jobs[0]).toMatchObject({
      status: "completed",
      attempts: 1,
      result: { width: 320, frames: 1 },
      error: null,
    });
    expect(status?.jobs[0]?.startedAt).toBeTruthy();
    expect(status?.jobs[0]?.completedAt).toBeTruthy();
    expect(processed).toEqual(["thumbnailer"]);
  });

  it("saves plugin metadata on the record, from sync and background plugins", async () => {
    const { media, db } = setup();
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), {
      key: "a.png",
      metadata: { context: { tenantId: "t1" } },
    });
    await eventually(() => jobsOf(db)[0]!.status === "completed");

    const record = await media.files.get(id);
    expect(record?.metadata).toEqual({
      tenantId: "t1",
      plugins: { tagger: { tags: ["cat"] }, thumbnailer: { width: 320, frames: 1 } },
    });
  });

  it("keeps the upload context when a file is reprocessed", async () => {
    const { media, db } = setup();
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), {
      key: "a.png",
      metadata: { context: { tenantId: "t1" } },
    });
    await media.files.reprocess(id);
    await eventually(() => jobsOf(db).every((j) => j.status === "completed"));

    expect(jobsOf(db)).toHaveLength(2);
    expect((await media.files.get(id))?.metadata).toMatchObject({ tenantId: "t1" });
  });

  it("marks a failing job failed without crashing the process", async () => {
    const { media, db, errors } = setup({ failures: 1 });
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), { key: "a.png" });
    await eventually(() => jobsOf(db)[0]!.status === "failed");

    const status = await media.files.getStatus(id);
    expect(status?.state).toBe("failed");
    expect(status?.jobs[0]?.error).toMatchObject({ message: "ffmpeg exploded", name: "Error" });
    expect(errors.map((e) => e.message)).toEqual(["ffmpeg exploded"]);
  });

  it("retries a failed job with its stored payload", async () => {
    const { media, db, state } = setup({ failures: 1 });
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), { key: "a.png" });
    await eventually(() => jobsOf(db)[0]!.status === "failed");

    const [failed] = await media.jobs.list({ status: "failed" });
    const queued = await media.jobs.retry(failed!.id);
    expect(queued.status).toBe("pending");

    await eventually(() => jobsOf(db)[0]!.status === "completed");
    expect(state.runs).toBe(2);
    expect(await media.jobs.get(failed!.id)).toMatchObject({ attempts: 2, error: null });
    expect((await media.files.getStatus(id))?.state).toBe("ready");
  });

  it("refuses to retry a queued job unless forced, and unknown jobs", async () => {
    const queued: Record<string, unknown>[] = [];
    const jobs: JobAdapter = { enqueue: async (_name, payload) => void queued.push(payload) };
    const { media } = setup({ jobs });
    await media.upload.fromBuffer(Buffer.from("img"), { key: "a.png" });
    const [job] = await media.jobs.list();

    await expect(media.jobs.retry(job!.id)).rejects.toThrow(/is pending/);
    await expect(media.jobs.retry(job!.id, { force: true })).resolves.toMatchObject({
      status: "pending",
    });
    expect(queued).toHaveLength(2);
    await expect(media.jobs.retry("nope")).rejects.toThrow("Job not found: nope");
  });

  it("tracks jobs run by an external worker through runBackgroundJob", async () => {
    const queued: Record<string, unknown>[] = [];
    const jobs: JobAdapter = { enqueue: async (_name, payload) => void queued.push(payload) };
    const { media, db } = setup({ jobs });
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), { key: "a.png" });

    const payload = queued[0] as unknown as BackgroundJobPayload;
    expect(payload.jobId).toBe(jobsOf(db)[0]!.id);
    // The stored payload doesn't carry the job ID; retry adds it.
    expect((jobsOf(db)[0]!.payload as BackgroundJobPayload).jobId).toBeUndefined();

    await media.runBackgroundJob(payload);
    expect(await media.jobs.list({ mediaId: id, status: ["completed"] })).toHaveLength(1);
  });

  it("counts only the latest job per plugin toward the state", async () => {
    const { media, db } = setup({ failures: 1 });
    const { id } = await media.upload.fromBuffer(Buffer.from("img"), { key: "a.png" });
    await eventually(() => jobsOf(db)[0]!.status === "failed");
    // A later run succeeds: the file is ready even though the old job stays failed.
    jobsOf(db)[0]!.createdAt = new Date(Date.now() - 1000);
    await media.files.reprocess(id);
    await eventually(() => jobsOf(db).some((j) => j.status === "completed"));

    expect((await media.files.getStatus(id))?.state).toBe("ready");
  });

  it("returns null status for a missing record", async () => {
    const { media } = setup();
    expect(await media.files.getStatus("missing")).toBeNull();
  });
});
