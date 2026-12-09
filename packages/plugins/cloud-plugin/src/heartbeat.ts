/**
 * Tells the better-media dashboard that this app is running, so it can show
 * a live connection status. Sends a hello when the app starts, a beat every
 * minute (the API can ask for a different pace), and a goodbye on graceful
 * shutdown. Only describes the reporter itself: versions, runtime, plugin
 * names. Never file data, hostnames or environment values.
 */

export type HeartbeatReason = "start" | "interval" | "activity" | "shutdown";

export interface HeartbeatInfo {
  reporter: { version: string; mode?: "wrapped" | "unwrapped" };
  plugins?: string[];
  previewHandler?: boolean;
  /** Answer requests from the dashboard (connection tests). */
  commands?: boolean;
  /** Request types this reporter handles, e.g. ["ping", "sync"]. */
  capabilities?: string[];
}

/** A request from the dashboard, delivered in a heartbeat response. */
type Command = { id: string; type: string };
/** Remembered request ids, so a request delivered twice is answered once. */
const MAX_SEEN = 100;

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 10 * 60_000;
const TIMEOUT_MS = 5_000;

type Runtime = {
  name: "node" | "bun" | "deno" | "edge" | "unknown";
  version?: string;
  platform?: string;
  serverless?: boolean;
};

/** Which JavaScript runtime and hosting platform we're on, from well-known globals and env vars. */
export function detectRuntime(): Runtime {
  const g = globalThis as Record<string, unknown> & {
    Bun?: { version?: string };
    Deno?: { version?: { deno?: string } };
    EdgeRuntime?: unknown;
    process?: { versions?: { node?: string }; env?: Record<string, string | undefined> };
  };
  const env = g.process?.env ?? {};
  const platform = env.VERCEL
    ? "vercel"
    : env.AWS_LAMBDA_FUNCTION_NAME
      ? "aws-lambda"
      : env.NETLIFY
        ? "netlify"
        : env.K_SERVICE
          ? "cloud-run"
          : env.FUNCTIONS_WORKER_RUNTIME
            ? "azure-functions"
            : env.RENDER
              ? "render"
              : env.FLY_APP_NAME
                ? "fly"
                : env.RAILWAY_ENVIRONMENT
                  ? "railway"
                  : undefined;
  // Platforms whose instances sleep or scale to zero between requests.
  const serverless = ["vercel", "aws-lambda", "netlify", "cloud-run", "azure-functions"].includes(
    platform ?? ""
  );
  const extra = { ...(platform ? { platform } : {}), serverless };

  if (typeof g.EdgeRuntime !== "undefined") return { name: "edge", ...extra, serverless: true };
  if (g.Bun) return { name: "bun", version: g.Bun.version, ...extra };
  if (g.Deno) return { name: "deno", version: g.Deno.version?.deno, ...extra };
  if (g.process?.versions?.node)
    return { name: "node", version: g.process.versions.node, ...extra };
  return { name: "unknown", ...extra };
}

function randomId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export class Heartbeat {
  readonly instanceId = randomId();
  private readonly startedAt = new Date().toISOString();
  private readonly runtime = detectRuntime();
  private intervalMs = DEFAULT_INTERVAL_MS;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastBeat = 0;
  private started = false;
  /** The API doesn't know heartbeats (older self-hosted API): stop trying. */
  private disabled = false;
  private warnedKey = false;
  private readonly seen = new Set<string>();

  constructor(
    private readonly apiKey: string,
    private readonly url: string,
    private readonly info: () => HeartbeatInfo,
    /** Runs a "sync" request in the background (the reporter reports its progress itself). */
    private readonly onSync?: (syncId: string) => void
  ) {}

  /** Says hello and starts beating. Safe to call more than once. */
  start(): void {
    if (this.started || this.disabled) return;
    this.started = true;
    void this.beat("start");
  }

  /** After events were sent: beat if one is due. Keeps serverless apps, whose timers don't run while frozen, up to date. */
  touch(): void {
    if (!this.started || this.disabled) return;
    if (Date.now() - this.lastBeat >= this.intervalMs) void this.beat("activity");
  }

  /** Says goodbye and stops. */
  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.started || this.disabled) return;
    this.started = false;
    await this.beat("shutdown");
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.started || this.disabled) return;
    this.timer = setTimeout(() => void this.beat("interval"), this.intervalMs);
    // Don't keep the process alive just for the heartbeat.
    if (typeof this.timer === "object" && this.timer && "unref" in this.timer) this.timer.unref();
  }

  private async beat(reason: HeartbeatReason): Promise<void> {
    this.lastBeat = Date.now();
    const info = this.info();
    const sentAt = Date.now();
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          instanceId: this.instanceId,
          reason,
          startedAt: this.startedAt,
          reporter: info.reporter,
          runtime: this.runtime,
          ...(info.plugins?.length ? { plugins: info.plugins.slice(0, 50) } : {}),
          previewHandler: Boolean(info.previewHandler),
          commands: Boolean(info.commands),
          ...(info.capabilities?.length ? { capabilities: info.capabilities } : {}),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) {
        const latencyMs = Date.now() - sentAt;
        const body = (await res.json().catch(() => null)) as {
          nextHeartbeatMs?: unknown;
          commands?: unknown;
        } | null;
        const next = Number(body?.nextHeartbeatMs);
        if (Number.isFinite(next))
          this.intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, next));
        if (info.commands && Array.isArray(body?.commands)) {
          await Promise.allSettled(
            (body.commands as Command[]).map((cmd) => this.handle(cmd, latencyMs))
          );
        }
      } else if (res.status === 404 || res.status === 405) {
        this.disabled = true;
      } else if (res.status === 401 && !this.warnedKey) {
        this.warnedKey = true;
        console.warn(
          "[better-media/cloud] API key rejected: check BETTER_MEDIA_API_KEY and that the key isn't revoked."
        );
      }
    } catch {
      // Network trouble: try again at the next beat.
    }
    if (reason !== "shutdown") this.schedule();
  }

  /**
   * Runs one request:
   * - "ping": answering it is the whole connection test.
   * - "sync": send the app's existing records to the dashboard (only when the
   *   reporter offered it: it can read the records and remoteCommands is on).
   * Unknown types are ignored, so a newer API can't make an older reporter do anything.
   */
  private async handle(cmd: Command, latencyMs: number): Promise<void> {
    if (!cmd || typeof cmd.id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(cmd.id)) return;
    if (this.seen.has(cmd.id)) return;
    if (cmd.type === "sync") {
      if (!this.onSync) return;
      this.remember(cmd.id);
      this.onSync(cmd.id);
      return;
    }
    if (cmd.type !== "ping") return;
    this.remember(cmd.id);
    await fetch(`${this.url}/commands/${cmd.id}/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ instanceId: this.instanceId, latencyMs }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => {});
  }

  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value as string);
  }
}
