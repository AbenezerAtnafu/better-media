import type { DatabaseAdapter, WhereClause } from "@better-media/core";

/** Upload limits. Every limit is optional; an unset limit isn't checked. */
export interface UploadLimits {
  /** Largest file accepted, in bytes. Checked before anything is written to storage. */
  maxFileSizeBytes?: number;
  /**
   * Total bytes a scope may store (the `size` of its original files; versions such as
   * thumbnails don't count). Checked before the file is stored.
   */
  maxStorageBytes?: number;
  /** Uploads a scope may start per minute (sliding window, kept in this process's memory). */
  maxFilesPerMinute?: number;
}

/** What `resolveQuota` gets to decide the limits for one upload. */
export interface QuotaContext {
  /** The storage key the upload will use, when known. */
  key?: string;
  /** The upload's metadata, including `context` (tenantId, userId, ...) and `ownerId`. */
  metadata: Record<string, unknown>;
  /** `metadata.ownerId`, the default scope. */
  ownerId?: string;
}

/** Limits for one upload, from `resolveQuota`. Merged over the static `limits`. */
export interface QuotaConfig extends UploadLimits {
  /**
   * Who the upload counts against, e.g. a tenant or user ID. Uploads with the same scope share
   * `maxFilesPerMinute`, and `maxStorageBytes` sums the records whose `ownerId` is the scope.
   * Default: `metadata.ownerId`; without one, every upload shares a single global scope.
   */
  scope?: string;
  /**
   * Bytes the scope already stores, if your app tracks it (e.g. on a tenants table). Default:
   * the sum of `size` over the scope's media records, read from the database on each upload.
   */
  usedBytes?: number;
}

export interface LimitsConfig extends UploadLimits {
  /**
   * Per-upload limits, e.g. from the tenant's plan. Return values override the static ones;
   * return `undefined` to use them as they are.
   *
   * @example
   * resolveQuota: async ({ metadata }) => {
   *   const tenant = await getTenant(metadata.context?.tenantId);
   *   return { scope: tenant.id, maxStorageBytes: tenant.plan.storageBytes, usedBytes: tenant.usedBytes };
   * }
   */
  resolveQuota?: (
    context: QuotaContext
  ) => QuotaConfig | undefined | void | Promise<QuotaConfig | undefined | void>;
}

export type QuotaName = keyof UploadLimits;

/** Thrown when an upload breaks one of the configured `limits`. Nothing has been stored. */
export class QuotaExceededError extends Error {
  /** The limit that was hit. */
  readonly quota: QuotaName;
  /** The configured value of that limit. */
  readonly limit: number;
  /** The scope the upload counted against; undefined for the global scope. */
  readonly scope?: string;
  /** The upload's size in bytes, when known. */
  readonly size?: number;
  /** For `maxStorageBytes`: bytes the scope may still store. */
  readonly remainingBytes?: number;
  /** For `maxFilesPerMinute`: milliseconds until another upload is allowed. */
  readonly retryAfterMs?: number;

  constructor(
    quota: QuotaName,
    details: {
      limit: number;
      scope?: string;
      size?: number;
      remainingBytes?: number;
      retryAfterMs?: number;
    }
  ) {
    super(quotaMessage(quota, details));
    this.name = "QuotaExceededError";
    this.quota = quota;
    this.limit = details.limit;
    this.scope = details.scope;
    this.size = details.size;
    this.remainingBytes = details.remainingBytes;
    this.retryAfterMs = details.retryAfterMs;
  }
}

function quotaMessage(
  quota: QuotaName,
  d: {
    limit: number;
    scope?: string;
    size?: number;
    remainingBytes?: number;
    retryAfterMs?: number;
  }
): string {
  const who = d.scope ? ` for "${d.scope}"` : "";
  switch (quota) {
    case "maxFileSizeBytes":
      return `File is ${d.size ?? "over"} bytes; the limit is ${d.limit} bytes.`;
    case "maxStorageBytes":
      return (
        `Storage quota exceeded${who}: the file needs ${d.size} bytes but only ` +
        `${d.remainingBytes} of ${d.limit} bytes remain.`
      );
    case "maxFilesPerMinute":
      return (
        `Upload rate limit exceeded${who}: ${d.limit} files per minute. ` +
        `Try again in ${Math.ceil((d.retryAfterMs ?? 0) / 1000)} s.`
      );
  }
}

/** In-memory sliding-window counter, one window per scope. */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly windowMs = 60_000) {}

  /** Count a hit if under `max`; otherwise return how long until the oldest hit expires. */
  take(
    scope: string,
    max: number,
    now = Date.now()
  ): { ok: true } | { ok: false; retryAfterMs: number } {
    const since = now - this.windowMs;
    const recent = (this.hits.get(scope) ?? []).filter((t) => t > since);
    if (recent.length >= max) {
      this.hits.set(scope, recent);
      return { ok: false, retryAfterMs: Math.max(0, recent[0]! + this.windowMs - now) };
    }
    recent.push(now);
    this.hits.set(scope, recent);
    // Drop idle scopes now and then so the map doesn't grow without bound.
    if (this.hits.size > 10_000) {
      for (const [key, times] of this.hits) {
        if (!times.some((t) => t > since)) this.hits.delete(key);
      }
    }
    return { ok: true };
  }
}

const GLOBAL_SCOPE = "\u0000global";
const PAGE = 1000;

/** Sum `size` over a scope's media records (all records without a scope). */
export async function sumStoredBytes(database: DatabaseAdapter, scope?: string): Promise<number> {
  const where: WhereClause = scope ? [{ field: "ownerId", value: scope }] : [];
  let total = 0;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await database.findMany({
      model: "media",
      where,
      select: ["size"],
      sortBy: { field: "id", direction: "asc" },
      limit: PAGE,
      offset,
    });
    for (const row of rows) total += Number(row.size) || 0;
    if (rows.length < PAGE) return total;
  }
}

export type ResolvedQuota = QuotaConfig & { scopeKey: string };

/** Applies `limits` to uploads. Created only when `limits` is configured. */
export class UploadLimiter {
  private readonly rate = new SlidingWindowLimiter();

  constructor(
    private readonly config: LimitsConfig,
    private readonly database: DatabaseAdapter
  ) {}

  async resolve(metadata: Record<string, unknown> = {}, key?: string): Promise<ResolvedQuota> {
    const ownerId = typeof metadata.ownerId === "string" ? metadata.ownerId : undefined;
    const { resolveQuota, ...base } = this.config;
    const resolved = (await resolveQuota?.({ key, metadata, ownerId })) ?? {};
    const quota: QuotaConfig = { scope: ownerId, ...base, ...stripUndefined(resolved) };
    return { ...quota, scopeKey: quota.scope ?? GLOBAL_SCOPE };
  }

  /** Count the upload against `maxFilesPerMinute`. */
  checkRate(quota: ResolvedQuota): void {
    const max = quota.maxFilesPerMinute;
    if (max == null) return;
    const taken = this.rate.take(quota.scopeKey, max);
    if (!taken.ok) {
      throw new QuotaExceededError("maxFilesPerMinute", {
        limit: max,
        scope: quota.scope,
        retryAfterMs: taken.retryAfterMs,
      });
    }
  }

  checkSize(quota: ResolvedQuota, size: number): void {
    const max = quota.maxFileSizeBytes;
    if (max != null && size > max) {
      throw new QuotaExceededError("maxFileSizeBytes", { limit: max, scope: quota.scope, size });
    }
  }

  /**
   * Check the scope has room for `size` more bytes. `replacing` is the size of a record the
   * upload overwrites, already counted in the usage.
   */
  async checkStorage(quota: ResolvedQuota, size: number, replacing = 0): Promise<void> {
    const max = quota.maxStorageBytes;
    if (max == null) return;
    const used = quota.usedBytes ?? (await sumStoredBytes(this.database, quota.scope));
    const remainingBytes = Math.max(0, max - (used - replacing));
    if (size > remainingBytes) {
      throw new QuotaExceededError("maxStorageBytes", {
        limit: max,
        scope: quota.scope,
        size,
        remainingBytes,
      });
    }
  }
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
