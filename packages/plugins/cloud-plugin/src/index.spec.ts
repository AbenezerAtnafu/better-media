import type {
  HookName,
  MediaRuntime,
  PipelineContext,
  PipelinePlugin,
  PluginApi,
  ValidationResult,
} from "@better-media/core";
import { cloudReporter } from "./index";

type TapFn = (ctx: PipelineContext, api: PluginApi) => Promise<void | ValidationResult>;
const HOOKS: HookName[] = [
  "upload:init",
  "validation:run",
  "scan:run",
  "process:run",
  "upload:complete",
];
const SHA = "a".repeat(64);

/** Minimal stand-in for the framework: collects taps in registration order and runs them like the engine. */
function buildRuntime(plugins: PipelinePlugin[]) {
  const taps = new Map<HookName, TapFn[]>(HOOKS.map((h) => [h, []]));
  const runtime = {
    hooks: Object.fromEntries(
      HOOKS.map((h) => [h, { tap: (_name: string, fn: TapFn) => taps.get(h)!.push(fn) }])
    ),
  } as unknown as MediaRuntime;
  for (const p of plugins) {
    if (p.apply) p.apply(runtime);
    else if (p.execute) taps.get("process:run")!.push((ctx) => p.execute!(ctx) as Promise<void>);
  }
  return async (ctx: PipelineContext) => {
    for (const h of HOOKS) {
      for (const fn of taps.get(h)!) {
        const r = await fn(ctx, {} as PluginApi);
        if (r && r.valid === false) return r; // pipeline aborts
      }
    }
  };
}

function makeCtx(overrides: Partial<PipelineContext> = {}): PipelineContext {
  return {
    recordId: "rec-1",
    file: { key: "uploads/cat.png", originalName: "cat.png", mimeType: "image/png", size: 2048 },
    storageLocation: { key: "uploads/cat.png", bucket: "media-prod" },
    processing: {},
    metadata: {},
    trusted: { checksums: { sha256: SHA } },
    utilities: {},
    ...overrides,
  } as unknown as PipelineContext;
}

const plugin = (name: string, hook: HookName, fn: TapFn): PipelinePlugin =>
  ({
    name,
    runtimeManifest: {
      id: name,
      version: "1.0.0",
      trustLevel: "untrusted",
      capabilities: [],
      namespace: name,
    },
    apply(runtime: MediaRuntime) {
      runtime.hooks[hook].tap(name, fn);
    },
  }) as PipelinePlugin;

let sent: Record<string, unknown>[];
beforeEach(() => {
  sent = [];
  global.fetch = jest.fn(async (url: unknown, init?: { body?: unknown }) => {
    // Heartbeats go to their own endpoint (see heartbeat.spec.ts).
    if (String(url).endsWith("/v1/heartbeat")) return new Response("{}", { status: 200 });
    sent.push(...JSON.parse(String(init?.body)).events);
    return new Response("{}", { status: 202 });
  }) as unknown as typeof fetch;
});

async function run(plugins: PipelinePlugin[], ctx = makeCtx(), wrap = true) {
  const reporter = cloudReporter({ apiKey: "bm_test", endpoint: "http://ingest.test" });
  const list = wrap ? reporter.wrap(plugins) : [...plugins, reporter];
  const result = await buildRuntime(list)(ctx).catch((e: Error) => e);
  await reporter.flush();
  return { result, events: sent };
}

const types = (events: Record<string, unknown>[]) => events.map((e) => e.event);

describe("cloudReporter.wrap", () => {
  it("reports each stage with the plugin's name and real duration, then file.uploaded", async () => {
    const { events } = await run([
      plugin("validation", "validation:run", async () => {}),
      plugin("virus-scan", "scan:run", async (ctx) => {
        (ctx.metadata as Record<string, unknown>).antivirus = { infected: false, viruses: [] };
      }),
      plugin("media-processing", "process:run", async () => {
        await new Promise((r) => setTimeout(r, 25));
      }),
    ]);
    expect(types(events)).toEqual([
      "file.validation.started",
      "file.validation.passed",
      "file.scan.started",
      "file.scan.completed",
      "file.processing.started",
      "file.processing.completed",
      "file.uploaded",
    ]);
    const processed = events.find((e) => e.event === "file.processing.completed")!;
    expect(processed.plugin).toBe("media-processing");
    expect(processed.durationMs).toBeGreaterThanOrEqual(20);
    expect(events.find((e) => e.event === "file.scan.completed")).toMatchObject({
      plugin: "virus-scan",
      result: "clean",
    });
    expect(events.at(-1)).toMatchObject({
      fileId: "rec-1",
      filename: "cat.png",
      mimeType: "image/png",
      sizeBytes: 2048,
      sha256: SHA,
      storageProvider: "s3",
      storageLocation: "media-prod",
      storageKey: "uploads/cat.png",
    });
  });

  it("sends what processing learned with processing.completed and file.uploaded", async () => {
    const { events } = await run([
      plugin("media-processing", "process:run", async (ctx) => {
        (ctx.processing as Record<string, unknown>)["media-processing"] = {
          dimensions: { width: 800, height: 600 },
          thumbnails: { default: [{ key: "thumbs/rec-1/320.webp", width: 320, format: "webp" }] },
        };
      }),
    ]);
    const facts = {
      width: 800,
      height: 600,
      thumbnails: [{ key: "thumbs/rec-1/320.webp", width: 320, format: "webp" }],
    };
    expect(events.find((e) => e.event === "file.processing.completed")?.media).toEqual(facts);
    expect(events.at(-1)?.media).toEqual(facts);
    // Nothing learned, nothing sent.
    sent = [];
    const plain = await run([plugin("noop", "process:run", async () => {})]);
    expect(plain.events.find((e) => e.event === "file.processing.completed")).not.toHaveProperty(
      "media"
    );
  });

  it("builds a preview handler with the reporter's key and API", async () => {
    const reporter = cloudReporter({
      apiKey: "bm_test",
      endpoint: "https://api.example.test/v1/ingest",
    });
    const handler = reporter.previewHandler({ storage: { getStream: async () => null } });
    global.fetch = jest.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
      expect(String(url)).toBe("https://api.example.test/v1/preview/config");
      expect(init?.headers?.Authorization).toBe("Bearer bm_test");
      return new Response("{}", { status: 401 });
    }) as unknown as typeof fetch;
    const res = await handler.fetch(new Request("https://app.test/p?token=a.b.c"));
    expect(res.status).toBe(403); // malformed header, rejected before any network call
    const res2 = await handler.fetch(
      new Request(
        `https://app.test/p?token=${Buffer.from('{"alg":"EdDSA","kid":"x"}').toString("base64url")}.e30.c2ln`
      )
    );
    expect(res2.status).toBe(502); // config refused: reported, not thrown
  });

  it("sends the object key apart from the location, also for storage without buckets", async () => {
    const { events } = await run([], makeCtx({ storageLocation: { key: "users/u_1/avatar.png" } }));
    expect(events.at(-1)).toMatchObject({
      event: "file.uploaded",
      storageProvider: "filesystem",
      storageLocation: "local",
      storageKey: "users/u_1/avatar.png",
    });
  });

  it("reports a validation rejection with the file, and passes the result through", async () => {
    const { result, events } = await run([
      plugin("validation", "validation:run", async () => ({
        valid: false,
        message: "File exceeds 50 MB",
      })),
    ]);
    expect(result).toEqual({ valid: false, message: "File exceeds 50 MB" });
    expect(types(events)).toEqual(["file.validation.started", "file.validation.rejected"]);
    expect(events[1]).toMatchObject({
      fileId: "rec-1",
      plugin: "validation",
      message: "File exceeds 50 MB",
      reason: "other",
      filename: "cat.png",
      sizeBytes: 2048,
      file: {
        filename: "cat.png",
        sha256: SHA,
        storageProvider: "s3",
        storageLocation: "media-prod",
      },
    });
  });

  it("reports a thrown error as failed and rethrows it", async () => {
    const { result, events } = await run([
      plugin("media-processing", "process:run", async () => {
        throw new Error("sharp: unsupported image format");
      }),
    ]);
    expect(result).toBeInstanceOf(Error);
    expect(types(events)).toEqual(["file.processing.started", "file.processing.failed"]);
    expect(events[1]).toMatchObject({
      plugin: "media-processing",
      errorMessage: "sharp: unsupported image format",
    });
    expect(events[1]?.file).toBeDefined();
  });

  it("reports an infected file with the threat name", async () => {
    const { events } = await run([
      plugin("virus-scan", "scan:run", async (ctx) => {
        (ctx.metadata as Record<string, unknown>).antivirus = {
          infected: true,
          viruses: ["EICAR-Test-File"],
        };
        return { valid: false, message: "Virus detected" };
      }),
    ]);
    expect(types(events)).toEqual(["file.scan.started", "file.scan.completed"]);
    expect(events[1]).toMatchObject({ result: "infected", threatName: "EICAR-Test-File" });
    expect(events[1]?.file).toBeDefined();
  });

  it("reports a scanner that aborts without a threat as scan.failed", async () => {
    const { events } = await run([
      plugin("virus-scan", "scan:run", async () => ({
        valid: false,
        message: "Virus scan failed: clamd unreachable",
      })),
    ]);
    expect(events[1]).toMatchObject({
      event: "file.scan.failed",
      errorMessage: "Virus scan failed: clamd unreachable",
    });
  });

  it("reports a processing plugin that aborts as processing.failed", async () => {
    const { events } = await run([
      plugin("transcoder", "process:run", async () => ({ valid: false, message: "codec missing" })),
    ]);
    expect(events[1]).toMatchObject({
      event: "file.processing.failed",
      plugin: "transcoder",
      errorMessage: "codec missing",
    });
  });

  it("instruments legacy execute() plugins as processing", async () => {
    const legacy = {
      name: "legacy-thumbs",
      runtimeManifest: {
        id: "legacy",
        version: "1.0.0",
        trustLevel: "untrusted",
        capabilities: [],
        namespace: "legacy",
      },
      execute: async () => {},
    } as unknown as PipelinePlugin;
    const { events } = await run([legacy]);
    expect(types(events).slice(0, 2)).toEqual([
      "file.processing.started",
      "file.processing.completed",
    ]);
    expect(events[0]?.plugin).toBe("legacy-thumbs");
  });

  it("leaves non-stage hooks alone and doesn't duplicate the reporter's own stage events", async () => {
    const { events } = await run([
      plugin("init-only", "upload:init", async () => {}),
      plugin("validation", "validation:run", async () => {}),
    ]);
    expect(types(events)).toEqual([
      "file.validation.started",
      "file.validation.passed",
      "file.uploaded",
    ]);
  });

  it("gives every event a distinct, increasing timestamp", async () => {
    const { events } = await run([
      plugin("validation", "validation:run", async () => {}),
      plugin("virus-scan", "scan:run", async () => {}),
    ]);
    const times = events.map((e) => Date.parse(String(e.timestamp)));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(times).size).toBe(times.length);
  });

  it("skips file.uploaded when there's no hash", async () => {
    const { events } = await run([], makeCtx({ trusted: {} } as Partial<PipelineContext>));
    expect(events).toEqual([]);
  });
});

describe("cloudReporter without wrap", () => {
  it("reads the virus-scan plugin's { infected, viruses } result", async () => {
    const { events } = await run(
      [
        plugin("virus-scan", "scan:run", async (ctx) => {
          (ctx.metadata as Record<string, unknown>).antivirus = {
            infected: true,
            viruses: ["Win.Test"],
          };
        }),
      ],
      makeCtx(),
      false
    );
    expect(events.find((e) => e.event === "file.scan.completed")).toMatchObject({
      plugin: "pipeline",
      result: "infected",
      threatName: "Win.Test",
    });
  });

  it("measures stage durations between its own hooks", async () => {
    const { events } = await run(
      [
        plugin("media-processing", "process:run", async () => {
          await new Promise((r) => setTimeout(r, 25));
        }),
      ],
      makeCtx(),
      false
    );
    expect(types(events)).toEqual([
      "file.validation.passed",
      "file.processing.completed",
      "file.uploaded",
    ]);
    expect(events[1]?.durationMs).toBeGreaterThanOrEqual(20);
  });

  it("sends no scan event when no scanner ran", async () => {
    const { events } = await run([], makeCtx(), false);
    expect(types(events)).not.toContain("file.scan.completed");
  });
});

describe("EventBuffer", () => {
  it("drops a 4xx batch without retrying", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = jest.fn(async () => new Response("bad", { status: 400 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const reporter = cloudReporter({
      apiKey: "bm_test",
      endpoint: "http://ingest.test",
      heartbeat: false,
    });
    await buildRuntime(reporter.wrap([]))(makeCtx());
    await reporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("API URL", () => {
  const original = process.env.BETTER_MEDIA_API_URL;
  afterEach(() => {
    if (original === undefined) delete process.env.BETTER_MEDIA_API_URL;
    else process.env.BETTER_MEDIA_API_URL = original;
  });

  /** Every URL the reporter calls while reporting one upload. */
  async function calledUrls(opts: { endpoint?: string } = {}) {
    const fetchMock = jest.fn(async () => new Response("{}", { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const reporter = cloudReporter({ apiKey: "bm_test", ...opts });
    await buildRuntime(reporter.wrap([]))(makeCtx());
    await reporter.flush();
    return fetchMock.mock.calls.map((call) => String((call as unknown[])[0]));
  }

  it("reports to the hosted API by default", async () => {
    delete process.env.BETTER_MEDIA_API_URL;
    const urls = await calledUrls();
    expect(urls).toContain("https://api.better-media.dev/v1/ingest");
    expect(urls).toContain("https://api.better-media.dev/v1/heartbeat");
  });

  it("uses BETTER_MEDIA_API_URL for a self-hosted API", async () => {
    process.env.BETTER_MEDIA_API_URL = "https://media-api.example.test/";
    const urls = await calledUrls();
    expect(urls).toContain("https://media-api.example.test/v1/ingest");
    expect(urls).toContain("https://media-api.example.test/v1/heartbeat");
    expect(urls.every((u) => u.startsWith("https://media-api.example.test/"))).toBe(true);
  });

  it("prefers an explicit endpoint over BETTER_MEDIA_API_URL", async () => {
    process.env.BETTER_MEDIA_API_URL = "https://media-api.example.test";
    const urls = await calledUrls({ endpoint: "http://ingest.test" });
    expect(urls).toContain("http://ingest.test");
    expect(urls.some((u) => u.includes("media-api.example.test"))).toBe(false);
  });

  it("points the preview handler at BETTER_MEDIA_API_URL", async () => {
    process.env.BETTER_MEDIA_API_URL = "https://media-api.example.test";
    const reporter = cloudReporter({ apiKey: "bm_test" });
    const handler = reporter.previewHandler({ storage: { getStream: async () => null } });
    const fetchMock = jest.fn(async () => new Response("{}", { status: 401 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await handler.fetch(
      new Request(
        `https://app.test/p?token=${Buffer.from('{"alg":"EdDSA","kid":"x"}').toString("base64url")}.e30.c2ln`
      )
    );
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(
      "https://media-api.example.test/v1/preview/config"
    );
  });
});
