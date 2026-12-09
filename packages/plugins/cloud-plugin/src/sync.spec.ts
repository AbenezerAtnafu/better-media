import type { MediaRecordReader, MediaRuntime } from "@better-media/core";
import { cloudReporter } from "./index";
import { syncRecords, syncedEvent } from "./sync";

type Call = { url: string; body: Record<string, unknown> };
let calls: Call[];
let reply: (url: string, body: Record<string, unknown>) => Response;

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

beforeEach(() => {
  calls = [];
  reply = (url) =>
    url.endsWith("/v1/heartbeat/syncs")
      ? json({ id: "sync-cli-1" }, 201)
      : url.includes("/progress")
        ? json({ ok: true, cancel: false })
        : json({ accepted: 1 }, 202);
  global.fetch = jest.fn(async (url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    return reply(String(url), body);
  }) as unknown as typeof fetch;
});

const API = "https://api.example.test";
const rows = (n: number, start = 1) =>
  Array.from({ length: n }, (_, i) => ({
    id: `rec-${String(start + i).padStart(4, "0")}`,
    filename: `f${start + i}.pdf`,
    mimeType: "application/pdf",
    size: 100 + i,
    storageKey: `business/address/f${start + i}.pdf`,
    createdAt: new Date("2026-03-01T08:00:00Z"),
  }));

/** Pages like the framework's reader: id > after, ascending. */
function reader(all: Record<string, unknown>[]): MediaRecordReader & { pages: number } {
  const r = {
    pages: 0,
    async page({ after, limit }: { after?: string; limit: number }) {
      r.pages++;
      return all.filter((x) => !after || String(x.id) > after).slice(0, limit);
    },
    async count() {
      return all.length;
    },
  };
  return r;
}

const ingests = () => calls.filter((c) => c.url.endsWith("/v1/ingest"));
const progress = () => calls.filter((c) => c.url.includes("/progress")).map((c) => c.body);

describe("syncedEvent", () => {
  it("maps a media record, keeping its date and leaving out what it doesn't have", () => {
    const e = syncedEvent(
      {
        id: "rec-1",
        filename: "id.jpeg",
        mimeType: "image/jpeg",
        size: "2048",
        storageProvider: "s3",
        storageKey: "kyc/rec-1/id.jpeg",
        checksumSha256: "A".repeat(64),
        width: 800,
        height: 600,
        createdAt: "2026-03-01T08:00:00Z",
      },
      { syncId: "s1", now: new Date("2026-12-09T10:00:00Z") }
    );
    expect(e).toEqual({
      event: "file.synced",
      fileId: "rec-1",
      filename: "id.jpeg",
      mimeType: "image/jpeg",
      sizeBytes: 2048,
      sha256: "a".repeat(64),
      storageProvider: "s3",
      storageLocation: "local",
      storageKey: "kyc/rec-1/id.jpeg",
      createdAt: "2026-03-01T08:00:00.000Z",
      media: { width: 800, height: 600 },
      syncId: "s1",
      timestamp: "2026-12-09T10:00:00.000Z",
    });
  });

  it("fills gaps from the key and skips records without an id", () => {
    const e = syncedEvent(
      { id: "r", storageKey: "a/b/c.bin", checksumSha256: "nope" },
      { storageProvider: "memory" }
    )!;
    expect(e.filename).toBe("c.bin");
    expect(e.mimeType).toBe("application/octet-stream");
    expect(e.sizeBytes).toBe(0);
    expect(e.sha256).toBeUndefined();
    expect(e.storageLocation).toBe("memory");
    expect(syncedEvent({ filename: "x" })).toBeNull();
    expect(syncedEvent({ id: "m1", deletedAt: new Date() })).toBeNull();
    expect(syncedEvent({ id: "m1", deletedAt: null })).not.toBeNull();
  });
});

describe("syncRecords", () => {
  it("registers a run, sends batches of 100 and reports progress until done", async () => {
    const result = await syncRecords({
      records: reader(rows(250)),
      apiKey: "bm_k",
      apiUrl: API,
      instanceId: "cli-run-0001",
    });

    expect(calls[0]).toEqual({
      url: `${API}/v1/heartbeat/syncs`,
      body: { instanceId: "cli-run-0001", total: 250 },
    });
    expect(ingests().map((c) => (c.body.events as unknown[]).length)).toEqual([100, 100, 50]);
    expect((ingests()[0]!.body.events as { syncId: string }[])[0]!.syncId).toBe("sync-cli-1");
    expect(progress().map((p) => p.sent)).toEqual([0, 100, 200, 250, 250]);
    expect(progress().at(-1)).toEqual({
      instanceId: "cli-run-0001",
      sent: 250,
      total: 250,
      done: true,
    });
    expect(result).toEqual({
      syncId: "sync-cli-1",
      sent: 250,
      total: 250,
      cursor: "rec-0250",
      stopped: false,
    });
  });

  it("uses the dashboard's sync without registering", async () => {
    await syncRecords({
      records: reader(rows(3)),
      apiKey: "bm_k",
      apiUrl: API,
      instanceId: "inst-0001",
      syncId: "dash-1",
    });
    expect(calls.some((c) => c.url.endsWith("/v1/heartbeat/syncs"))).toBe(false);
    expect(progress().at(-1)!.done).toBe(true);
  });

  it("stops when the dashboard cancels it", async () => {
    let reports = 0;
    reply = (url) =>
      url.includes("/progress")
        ? json({ ok: true, cancel: ++reports >= 2 })
        : json({ accepted: 1 }, 202);
    const result = await syncRecords({
      records: reader(rows(500)),
      apiKey: "bm_k",
      apiUrl: API,
      instanceId: "inst-0001",
      syncId: "dash-1",
    });
    expect(result.stopped).toBe(true);
    expect(ingests()).toHaveLength(1);
    expect(progress().some((p) => p.done)).toBe(false);
  });

  it("resumes after a cursor", async () => {
    const result = await syncRecords({
      records: reader(rows(5)),
      apiKey: "bm_k",
      apiUrl: API,
      instanceId: "inst-0001",
      syncId: "d",
      after: "rec-0003",
    });
    expect((ingests()[0]!.body.events as { fileId: string }[]).map((e) => e.fileId)).toEqual([
      "rec-0004",
      "rec-0005",
    ]);
    expect(result.sent).toBe(2);
  });

  it("sends nothing on a dry run", async () => {
    const result = await syncRecords({
      records: reader(rows(120)),
      apiKey: "bm_k",
      apiUrl: API,
      instanceId: "inst-0001",
      dryRun: true,
    });
    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ syncId: null, sent: 120, total: 120 });
  });

  it("reports a refused batch as the sync's error, and throws", async () => {
    reply = (url) =>
      url.endsWith("/v1/ingest")
        ? json({ error: "Invalid payload" }, 400)
        : json({ ok: true, cancel: false });
    await expect(
      syncRecords({
        records: reader(rows(2)),
        apiKey: "bm_k",
        apiUrl: API,
        instanceId: "inst-0001",
        syncId: "d",
      })
    ).rejects.toThrow("The API refused a batch: 400 Invalid payload");
    expect(progress().at(-1)!.error).toBe("The API refused a batch: 400 Invalid payload");
  });

  it("an interrupted run tells the dashboard it stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await syncRecords({
      records: reader(rows(2)),
      apiKey: "bm_k",
      apiUrl: API,
      instanceId: "inst-0001",
      syncId: "d",
      signal: controller.signal,
    });
    expect(result.stopped).toBe(true);
    expect(progress().at(-1)!.error).toMatch(/Stopped before finishing/);
  });
});

describe("reporter: Sync existing files", () => {
  const runtimeWith = (records?: MediaRecordReader) => {
    const hooks = new Proxy({}, { get: () => ({ tap: () => {} }) });
    return { hooks, ...(records ? { records } : {}) } as unknown as MediaRuntime;
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const beats = () => calls.filter((c) => c.url.endsWith("/v1/heartbeat")).map((c) => c.body);

  it("offers sync only when it can read the records", async () => {
    const withRecords = cloudReporter({ apiKey: "bm_a", endpoint: `${API}/v1/ingest` });
    withRecords.apply!(runtimeWith(reader(rows(1))));
    const without = cloudReporter({ apiKey: "bm_b", endpoint: `${API}/v1/ingest` });
    without.apply!(runtimeWith());
    const off = cloudReporter({
      apiKey: "bm_c",
      endpoint: `${API}/v1/ingest`,
      remoteCommands: false,
    });
    off.apply!(runtimeWith(reader(rows(1))));
    await settle();
    const caps = beats().map((b) => b.capabilities);
    expect(caps).toEqual([["ping", "sync"], ["ping"], undefined]);
  });

  it("runs a sync the heartbeat delivers, as that instance", async () => {
    reply = (url) =>
      url.endsWith("/v1/heartbeat")
        ? json({
            ok: true,
            nextHeartbeatMs: 60_000,
            commands: [{ id: "dash-sync-1", type: "sync" }],
          })
        : url.includes("/progress")
          ? json({ ok: true, cancel: false })
          : json({ accepted: 1 }, 202);
    const reporter = cloudReporter({
      apiKey: "bm_k",
      endpoint: `${API}/v1/ingest`,
      storageProvider: "s3",
    });
    reporter.apply!(runtimeWith(reader(rows(3))));
    await settle();

    const instanceId = beats()[0]!.instanceId;
    const sent = ingests().flatMap(
      (c) => c.body.events as { event: string; syncId: string; storageProvider: string }[]
    );
    expect(sent).toHaveLength(3);
    expect(
      sent.every(
        (e) => e.event === "file.synced" && e.syncId === "dash-sync-1" && e.storageProvider === "s3"
      )
    ).toBe(true);
    expect(progress().at(-1)).toEqual({ instanceId, sent: 3, total: 3, done: true });
  });
});
