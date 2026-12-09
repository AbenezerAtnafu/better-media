import type { MediaRuntime, PipelineContext, PipelinePlugin } from "@better-media/core";
import { cloudReporter, REPORTER_VERSION } from "./index";
import { Heartbeat, detectRuntime } from "./heartbeat";

type Call = { url: string; body: Record<string, unknown> };
let calls: Call[];
let reply: (url: string) => Response;

beforeEach(() => {
  calls = [];
  reply = (url) =>
    url.endsWith("/v1/heartbeat")
      ? new Response(JSON.stringify({ ok: true, nextHeartbeatMs: 60_000 }), { status: 200 })
      : new Response("{}", { status: 202 });
  global.fetch = jest.fn(async (url: unknown, init?: { body?: unknown }) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return reply(String(url));
  }) as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

const beats = () => calls.filter((c) => c.url.endsWith("/v1/heartbeat")).map((c) => c.body);
const settle = () => new Promise((r) => setImmediate(r));

const fakeRuntime = () => {
  const hooks = new Proxy({}, { get: () => ({ tap: () => {} }) });
  return { hooks } as unknown as MediaRuntime;
};
const named = (name: string) =>
  ({ name, runtimeManifest: { id: name } }) as unknown as PipelinePlugin;

describe("cloudReporter heartbeat", () => {
  it("says hello when the framework applies the reporter, with version, mode and plugin names", async () => {
    const reporter = cloudReporter({
      apiKey: "bm_test",
      endpoint: "https://api.example.test/v1/ingest",
    });
    const list = reporter.wrap([named("validation"), named("virus-scan")]);
    list.at(-1)!.apply!(fakeRuntime());
    list.at(-1)!.apply!(fakeRuntime()); // applied twice: still one hello
    await settle();

    expect(calls.map((c) => c.url)).toEqual(["https://api.example.test/v1/heartbeat"]);
    const [hello] = beats();
    expect(hello).toMatchObject({
      reason: "start",
      reporter: { version: REPORTER_VERSION, mode: "wrapped" },
      plugins: ["validation", "virus-scan"],
      previewHandler: false,
      runtime: { name: "node" },
    });
    expect(String(hello?.instanceId)).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("reports unwrapped mode and a mounted preview handler", async () => {
    const reporter = cloudReporter({
      apiKey: "bm_test",
      endpoint: "https://api.example.test/v1/ingest",
    });
    reporter.previewHandler({ storage: { get: async () => null } as never });
    reporter.apply!(fakeRuntime());
    await settle();
    expect(beats()[0]).toMatchObject({ reporter: { mode: "unwrapped" }, previewHandler: true });
    expect(beats()[0]?.plugins).toBeUndefined();
  });

  it("sends nothing when turned off", async () => {
    const reporter = cloudReporter({
      apiKey: "bm_test",
      endpoint: "http://ingest.test",
      heartbeat: false,
    });
    reporter.apply!(fakeRuntime());
    await settle();
    expect(beats()).toHaveLength(0);
  });
});

describe("Heartbeat", () => {
  const info = () => ({ reporter: { version: "9.9.9" } });

  it("beats on the interval the API asks for, within limits", async () => {
    jest.useFakeTimers();
    reply = () => new Response(JSON.stringify({ nextHeartbeatMs: 1 }), { status: 200 }); // clamped to 5s
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", info);
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(beats()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(4_999);
    expect(beats()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(beats().map((b) => b.reason)).toEqual(["start", "interval"]);
    await hb.stop();
  });

  it("beats after activity only when one is due", async () => {
    jest.useFakeTimers();
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", info);
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    hb.touch();
    await jest.advanceTimersByTimeAsync(0);
    expect(beats()).toHaveLength(1);
    jest.setSystemTime(Date.now() + 61_000); // the timer didn't run (frozen serverless instance)
    hb.touch();
    await jest.advanceTimersByTimeAsync(0);
    expect(beats().map((b) => b.reason)).toEqual(["start", "activity"]);
    await hb.stop();
  });

  it("says goodbye on stop and then stays quiet", async () => {
    jest.useFakeTimers();
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", info);
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    await hb.stop();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(beats().map((b) => b.reason)).toEqual(["start", "shutdown"]);
  });

  it("stops trying against an API without heartbeats (404)", async () => {
    jest.useFakeTimers();
    reply = () => new Response("not found", { status: 404 });
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", info);
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    hb.touch();
    await hb.stop();
    expect(beats()).toHaveLength(1);
  });

  it("warns once about a rejected key and keeps going", async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    reply = () => new Response("nope", { status: 401 });
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", info);
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(beats()).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/API key rejected/);
    await hb.stop();
    warn.mockRestore();
  });

  it("survives network errors", async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", info);
    hb.start();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    await hb.stop();
  });
});

describe("Heartbeat requests from the dashboard", () => {
  const acks = () => calls.filter((c) => c.url.includes("/commands/"));
  const withCommands = (commands: unknown[]) => (url: string) =>
    url.endsWith("/v1/heartbeat")
      ? new Response(JSON.stringify({ nextHeartbeatMs: 5_000, commands }), { status: 200 })
      : new Response(JSON.stringify({ ok: true, first: true }), { status: 200 });

  it("answers a ping once, with its instance id and measured round trip", async () => {
    jest.useFakeTimers();
    reply = withCommands([{ id: "test-1", type: "ping" }]);
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", () => ({
      reporter: { version: "1" },
      commands: true,
    }));
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(beats()[0]?.commands).toBe(true);
    expect(acks().map((a) => a.url)).toEqual(["http://x/v1/heartbeat/commands/test-1/ack"]);
    expect(acks()[0]?.body).toMatchObject({ instanceId: hb.instanceId });
    expect(typeof acks()[0]?.body.latencyMs).toBe("number");

    // Delivered again on the next beat: not answered twice.
    await jest.advanceTimersByTimeAsync(5_000);
    expect(beats()).toHaveLength(2);
    expect(acks()).toHaveLength(1);
    await hb.stop();
  });

  it("ignores unknown request types and malformed ids", async () => {
    jest.useFakeTimers();
    reply = withCommands([
      { id: "a", type: "delete-everything" },
      { id: "../../x", type: "ping" },
      null,
      "ping",
    ]);
    const hb = new Heartbeat("k", "http://x/v1/heartbeat", () => ({
      reporter: { version: "1" },
      commands: true,
    }));
    hb.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(acks()).toHaveLength(0);
    await hb.stop();
  });

  it("doesn't answer with remoteCommands: false", async () => {
    reply = withCommands([{ id: "test-2", type: "ping" }]);
    const reporter = cloudReporter({
      apiKey: "bm_test",
      endpoint: "https://api.example.test/v1/ingest",
      remoteCommands: false,
    });
    reporter.apply!(fakeRuntime());
    await settle();
    await settle();
    expect(beats()[0]?.commands).toBe(false);
    expect(acks()).toHaveLength(0);
  });
});

describe("detectRuntime", () => {
  const env = process.env;
  afterEach(() => {
    process.env = env;
  });
  it("detects Node and serverless platforms", () => {
    process.env = { ...env, VERCEL: "1" };
    expect(detectRuntime()).toMatchObject({ name: "node", platform: "vercel", serverless: true });
    process.env = {
      ...env,
      FLY_APP_NAME: "x",
      VERCEL: undefined,
      AWS_LAMBDA_FUNCTION_NAME: undefined,
      NETLIFY: undefined,
      K_SERVICE: undefined,
    };
    expect(detectRuntime()).toMatchObject({ platform: "fly", serverless: false });
  });
});

// Keep the type import used.
export type _ctx = PipelineContext;
