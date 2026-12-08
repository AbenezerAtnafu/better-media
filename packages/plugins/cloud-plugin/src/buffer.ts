export type CloudEvent = Record<string, unknown> & { event: string; timestamp: string };

const MAX_BUFFER = 50;
const FLUSH_INTERVAL_MS = 5_000;
const MAX_RETRIES = 3;

// One shutdown handler for every buffer in the process (avoids a listener per reporter).
const buffers = new Set<EventBuffer>();
let shutdownInstalled = false;
function installShutdownHandler() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  const drain = () => {
    Promise.allSettled([...buffers].map((b) => b.close())).finally(() => process.exit(0));
  };
  process.once("SIGTERM", drain);
  process.once("SIGINT", drain);
}

export interface EventBufferHooks {
  /** After a batch was accepted. */
  afterSend?: () => void;
  /** On close, after the last flush (e.g. the heartbeat's goodbye). */
  onClose?: () => Promise<void>;
}

const CLOSE_HOOK_TIMEOUT_MS = 2_000;

export class EventBuffer {
  private readonly queue: CloudEvent[] = [];
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly timer: ReturnType<typeof setInterval>;
  private inflight: Promise<void> | null = null;

  constructor(
    apiKey: string,
    endpoint: string,
    private readonly hooks: EventBufferHooks = {}
  ) {
    this.apiKey = apiKey;
    this.endpoint = endpoint;

    this.timer = setInterval(() => {
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    // Don't keep the process alive just for the flush timer
    if (typeof this.timer.unref === "function") this.timer.unref();

    buffers.add(this);
    installShutdownHandler();
  }

  /** Stops the timer and sends what's left. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    buffers.delete(this);
    await this.flush();
    if (this.hooks.onClose) {
      // Never hold up shutdown for long.
      await Promise.race([this.hooks.onClose().catch(() => {}), sleep(CLOSE_HOOK_TIMEOUT_MS)]);
    }
  }

  push(event: CloudEvent): void {
    this.queue.push(event);
    if (this.queue.length >= MAX_BUFFER) void this.flush();
  }

  /** Sends everything queued so far. Waits for a send already in progress. */
  async flush(): Promise<void> {
    while (this.inflight) await this.inflight;
    if (this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.queue.length);
    this.inflight = this.send(batch).finally(() => {
      this.inflight = null;
    });
    await this.inflight;
  }

  private async send(events: CloudEvent[], attempt = 1): Promise<void> {
    try {
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ events }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        this.hooks.afterSend?.();
        return;
      }
      // A 4xx (other than rate limiting) won't succeed on retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        console.warn(
          `[better-media/cloud] drop batch — ${res.status} ${await res.text().catch(() => "")}`.trim()
        );
        return;
      }
      if (attempt >= MAX_RETRIES) {
        console.warn(`[better-media/cloud] drop batch — ${res.status} after ${attempt} attempts`);
        return;
      }
    } catch {
      if (attempt >= MAX_RETRIES) {
        console.warn(`[better-media/cloud] drop batch — network error after ${attempt} attempts`);
        return;
      }
    }
    await sleep(2 ** (attempt - 1) * 1000); // 1s → 2s → 4s
    return this.send(events, attempt + 1);
  }
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}
