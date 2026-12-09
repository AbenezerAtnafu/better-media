import type { MediaRecordReader } from "@better-media/core";
import { defaultApiUrl } from "./api-url";

/**
 * Sends records that already exist in the app's database to the dashboard,
 * as file.synced events: files stored before the reporter was added. Used by
 * the reporter when the dashboard asks ("Sync existing files") and by the
 * `media sync` command. Nothing but what a record says is sent: no file data.
 * Safe to repeat: the dashboard leaves files it already knows as they are.
 */

export type SyncStorageProvider = "s3" | "gcs" | "filesystem" | "memory";

export interface SyncOptions {
  records: MediaRecordReader;
  apiKey: string;
  /** better-media API base URL. Defaults to BETTER_MEDIA_API_URL, else https://api.better-media.dev */
  apiUrl?: string;
  /** Identifies this process to the API (the reporter's instance id, or one per CLI run). */
  instanceId: string;
  /** A sync the dashboard started. Without it, the run registers itself so the dashboard shows it. */
  syncId?: string;
  /** Storage type, when records don't say. Same default as the reporter: "filesystem". */
  storageProvider?: SyncStorageProvider;
  /** Resume after this record id (a previous run's `cursor`). */
  after?: string;
  /** Records per request (max 100). Default 100. */
  batchSize?: number;
  /** Count and map records, send nothing. */
  dryRun?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: SyncProgress) => void;
}

export interface SyncProgress {
  sent: number;
  total: number | null;
  /** Last record id handled: pass it as `after` to resume. */
  cursor?: string;
}

export interface SyncResult extends SyncProgress {
  syncId: string | null;
  /** Stopped early: cancelled in the dashboard, or aborted. */
  stopped: boolean;
}

const MAX_BATCH = 100;
const RETRIES = 3;
const TIMEOUT_MS = 15_000;
const PROVIDERS = new Set<string>(["s3", "gcs", "filesystem", "memory"]);
const SHA256 = /^[0-9a-f]{64}$/i;

export class SyncError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "SyncError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length ? v : undefined);
const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
};
const iso = (v: unknown): string | undefined => {
  const d =
    v instanceof Date ? v : typeof v === "string" || typeof v === "number" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
};

/** One media record as a file.synced event, or null when it has no id or was deleted. */
export function syncedEvent(
  row: Record<string, unknown>,
  opts: { syncId?: string; storageProvider?: SyncStorageProvider; now?: Date } = {}
): Record<string, unknown> | null {
  const id = str(row.id);
  if (!id || (row.deletedAt !== null && row.deletedAt !== undefined)) return null;
  const key = str(row.storageKey);
  const rowProvider = str(row.storageProvider);
  const storageProvider =
    (rowProvider && PROVIDERS.has(rowProvider) ? rowProvider : opts.storageProvider) ??
    "filesystem";
  const now = opts.now ?? new Date();
  const width = num(row.width);
  const height = num(row.height);
  const duration = num(row.duration);
  const media = {
    ...(width !== undefined ? { width: Math.round(width) } : {}),
    ...(height !== undefined ? { height: Math.round(height) } : {}),
    ...(duration !== undefined ? { durationSec: duration } : {}),
  };
  const sha = str(row.checksumSha256);
  return {
    event: "file.synced",
    fileId: id,
    filename: str(row.filename) ?? (key ? key.split("/").pop()! : id),
    mimeType: str(row.mimeType) ?? "application/octet-stream",
    sizeBytes: Math.round(num(row.size) ?? 0),
    ...(sha && SHA256.test(sha) ? { sha256: sha.toLowerCase() } : {}),
    storageProvider,
    // As the reporter does for uploads: the framework doesn't know the bucket.
    storageLocation: storageProvider === "memory" ? "memory" : "local",
    ...(key ? { storageKey: key.slice(0, 1024) } : {}),
    createdAt: iso(row.createdAt) ?? now.toISOString(),
    ...(Object.keys(media).length ? { media } : {}),
    ...(opts.syncId ? { syncId: opts.syncId } : {}),
    timestamp: now.toISOString(),
  };
}

async function post(
  url: string,
  apiKey: string,
  body: unknown,
  signal?: AbortSignal
): Promise<Response> {
  let last: unknown;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
          : AbortSignal.timeout(TIMEOUT_MS),
      });
      // A 4xx (other than rate limiting) won't succeed on retry.
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) return res;
      last = new SyncError(`${res.status} ${await res.text().catch(() => "")}`.trim(), res.status);
    } catch (err) {
      if (signal?.aborted) throw err;
      last = err;
    }
    if (attempt < RETRIES) await sleep(500 * 2 ** (attempt - 1));
  }
  throw last instanceof Error ? last : new SyncError(String(last));
}

async function failure(res: Response, what: string): Promise<SyncError> {
  const text = await res.text().catch(() => "");
  let message = text;
  try {
    message = (JSON.parse(text) as { error?: string }).error ?? text;
  } catch {
    // not JSON
  }
  return new SyncError(`${what}: ${res.status}${message ? ` ${message}` : ""}`, res.status);
}

/** Registers a run started outside the dashboard (`media sync`), so the dashboard shows it. */
export async function registerSync(opts: {
  apiKey: string;
  apiUrl?: string;
  instanceId: string;
  total: number | null;
}): Promise<string> {
  const base = (opts.apiUrl ?? defaultApiUrl()).replace(/\/+$/, "");
  const res = await post(`${base}/v1/heartbeat/syncs`, opts.apiKey, {
    instanceId: opts.instanceId,
    ...(opts.total !== null ? { total: opts.total } : {}),
  });
  if (!res.ok) throw await failure(res, "Could not start the sync");
  return ((await res.json()) as { id: string }).id;
}

/** Sends every record (after `after`) as file.synced, reporting progress as it goes. */
export async function syncRecords(opts: SyncOptions): Promise<SyncResult> {
  const base = (opts.apiUrl ?? defaultApiUrl()).replace(/\/+$/, "");
  const size = Math.min(Math.max(1, opts.batchSize ?? MAX_BATCH), MAX_BATCH);
  const total = await opts.records.count().catch(() => null);

  let syncId = opts.syncId ?? null;
  if (!syncId && !opts.dryRun) {
    syncId = await registerSync({
      apiKey: opts.apiKey,
      apiUrl: base,
      instanceId: opts.instanceId,
      total,
    });
  }

  const progress = async (body: Record<string, unknown>): Promise<boolean> => {
    if (!syncId || opts.dryRun) return false;
    const res = await post(`${base}/v1/heartbeat/syncs/${syncId}/progress`, opts.apiKey, {
      instanceId: opts.instanceId,
      ...body,
    }).catch(() => null);
    if (!res?.ok) return false;
    return Boolean(((await res.json().catch(() => ({}))) as { cancel?: boolean }).cancel);
  };

  let sent = 0;
  let cursor = opts.after;
  let stopped = false;
  let aborted = false;
  try {
    // Tell the dashboard the total straight away.
    if (await progress({ sent: 0, ...(total !== null ? { total } : {}) })) stopped = true;
    while (!stopped) {
      if (opts.signal?.aborted) {
        stopped = aborted = true;
        break;
      }
      const rows = await opts.records.page({ after: cursor, limit: size });
      if (rows.length === 0) break;
      const now = new Date();
      const events = rows
        .map((row) =>
          syncedEvent(row, {
            syncId: syncId ?? undefined,
            storageProvider: opts.storageProvider,
            now,
          })
        )
        .filter((e): e is Record<string, unknown> => e !== null);
      if (events.length && !opts.dryRun) {
        const res = await post(`${base}/v1/ingest`, opts.apiKey, { events }, opts.signal);
        if (!res.ok) throw await failure(res, "The API refused a batch");
      }
      sent += events.length;
      cursor = String(rows[rows.length - 1]!.id);
      opts.onProgress?.({ sent, total, cursor });
      if (await progress({ sent, ...(total !== null ? { total } : {}) })) stopped = true;
      if (rows.length < size) break;
    }
    if (!stopped) await progress({ sent, done: true, ...(total !== null ? { total } : {}) });
    // Interrupted here (not cancelled in the dashboard): say so, instead of leaving it "running".
    else if (aborted)
      await progress({ sent, error: "Stopped before finishing. Run it again to continue." });
  } catch (err) {
    if (opts.signal?.aborted) {
      await progress({ sent, error: "Stopped before finishing. Run it again to continue." });
      return { syncId, sent, total, cursor, stopped: true };
    }
    const message = err instanceof Error ? err.message : String(err);
    await progress({ sent, error: message.slice(0, 500) });
    throw err;
  }
  return { syncId, sent, total, cursor, stopped };
}
