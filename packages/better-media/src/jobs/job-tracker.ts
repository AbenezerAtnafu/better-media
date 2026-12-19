import { randomUUID } from "node:crypto";
import type { DatabaseAdapter, WhereClause } from "@better-media/core";
import type { BackgroundJobPayload } from "../core/lifecycle-engine";

export const JOB_MODEL = "media_jobs";

export type JobState = "pending" | "running" | "completed" | "failed";

/** A background job as recorded in `media_jobs`. */
export interface JobStatus {
  id: string;
  mediaId: string;
  /** Lifecycle hook the job runs on, e.g. `process:run`. */
  hookName?: string;
  /** Plugin that handles the job, e.g. `media-processing`. */
  pluginName?: string;
  status: JobState;
  /** Times the job has started (retries included). */
  attempts: number;
  error?: { message: string; name?: string; stack?: string } | null;
  /** Metadata the plugin emitted while running, e.g. the video probe. */
  result?: Record<string, unknown> | null;
  createdAt?: Date | string;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  updatedAt?: Date | string;
}

export interface JobListFilter {
  mediaId?: string;
  status?: JobState | JobState[];
  pluginName?: string;
  /** Default 50. */
  limit?: number;
  offset?: number;
}

/** Overall processing state of a file, derived from its jobs. */
export type MediaProcessingState = "processing" | "failed" | "ready";

export interface MediaStatus {
  /** The media record. */
  record: Record<string, unknown>;
  /**
   * - `processing`: a background job is still pending or running
   * - `failed`: the latest run of at least one plugin failed
   * - `ready`: nothing left to run (sync plugins finish before `ingest()` returns)
   */
  state: MediaProcessingState;
  /** Background jobs for this file, newest first. */
  jobs: JobStatus[];
}

let warnedMissingTable = false;

function warnOnce(err: unknown) {
  if (warnedMissingTable) return;
  warnedMissingTable = true;
  console.warn(
    "[BetterMedia] Could not record a background job in media_jobs, so media.files.getStatus() " +
      "and media.jobs won't see it. If the table or its hookName/pluginName/payload columns are " +
      "missing, run `npx better-media migrate` (or `generate` for Drizzle). Cause:",
    err instanceof Error ? err.message : err
  );
}

function serializeError(err: unknown): JobStatus["error"] {
  if (err instanceof Error) return { message: err.message, name: err.name, stack: err.stack };
  return { message: String(err) };
}

function toJobStatus(row: Record<string, unknown>): JobStatus {
  return {
    id: row.id as string,
    mediaId: row.mediaId as string,
    hookName: (row.hookName as string) ?? undefined,
    pluginName: ((row.pluginName ?? row.type) as string) ?? undefined,
    status: ((row.status as string) ?? "pending") as JobState,
    attempts: Number(row.attempts ?? 0),
    error: (row.error as JobStatus["error"]) ?? null,
    result: (row.result as JobStatus["result"]) ?? null,
    createdAt: row.createdAt as JobStatus["createdAt"],
    startedAt: (row.startedAt as JobStatus["startedAt"]) ?? null,
    completedAt: (row.completedAt as JobStatus["completedAt"]) ?? null,
    updatedAt: row.updatedAt as JobStatus["updatedAt"],
  };
}

/** Reads and writes the `media_jobs` lifecycle. Writes never throw: tracking is best-effort. */
export class JobTracker {
  constructor(private readonly database: DatabaseAdapter) {}

  /** Record a queued job and return its ID, or undefined when it couldn't be recorded. */
  async created(payload: BackgroundJobPayload): Promise<string | undefined> {
    const id = randomUUID();
    const now = new Date();
    try {
      await this.database.create({
        model: JOB_MODEL,
        data: {
          id,
          mediaId: payload.recordId,
          type: payload.pluginName,
          hookName: payload.hookName,
          pluginName: payload.pluginName,
          payload: payload as unknown as Record<string, unknown>,
          status: "pending",
          attempts: 0,
          // Unique per row: the column has a unique index that not every database makes sparse.
          idempotencyKey: id,
          scheduledAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
      return id;
    } catch (err) {
      warnOnce(err);
      return undefined;
    }
  }

  async running(jobId: string): Promise<void> {
    await this.safely(async () => {
      const row = await this.find(jobId);
      const now = new Date();
      await this.database.update({
        model: JOB_MODEL,
        where: [{ field: "id", value: jobId }],
        update: {
          status: "running",
          attempts: Number(row?.attempts ?? 0) + 1,
          startedAt: now,
          completedAt: null,
          error: null,
          updatedAt: now,
        },
      });
    });
  }

  async completed(jobId: string, result?: Record<string, unknown>): Promise<void> {
    await this.safely(() => {
      const now = new Date();
      return this.database.update({
        model: JOB_MODEL,
        where: [{ field: "id", value: jobId }],
        update: { status: "completed", completedAt: now, updatedAt: now, result: result ?? null },
      });
    });
  }

  async failed(jobId: string, err: unknown): Promise<void> {
    await this.safely(() => {
      const now = new Date();
      return this.database.update({
        model: JOB_MODEL,
        where: [{ field: "id", value: jobId }],
        update: { status: "failed", completedAt: now, updatedAt: now, error: serializeError(err) },
      });
    });
  }

  /** Put a job back to pending before it is enqueued again. */
  async requeued(jobId: string): Promise<void> {
    const now = new Date();
    await this.database.update({
      model: JOB_MODEL,
      where: [{ field: "id", value: jobId }],
      update: { status: "pending", scheduledAt: now, updatedAt: now, error: null },
    });
  }

  find(jobId: string) {
    return this.database.findOne({ model: JOB_MODEL, where: [{ field: "id", value: jobId }] });
  }

  async get(jobId: string): Promise<JobStatus | null> {
    const row = await this.find(jobId);
    return row ? toJobStatus(row) : null;
  }

  async list(filter: JobListFilter = {}): Promise<JobStatus[]> {
    const where: WhereClause = [];
    if (filter.mediaId) where.push({ field: "mediaId", value: filter.mediaId });
    if (filter.pluginName) where.push({ field: "pluginName", value: filter.pluginName });
    if (Array.isArray(filter.status)) {
      where.push({ field: "status", operator: "in", value: filter.status });
    } else if (filter.status) {
      where.push({ field: "status", value: filter.status });
    }
    const rows = await this.database.findMany({
      model: JOB_MODEL,
      where,
      sortBy: { field: "createdAt", direction: "desc" },
      limit: filter.limit ?? 50,
      offset: filter.offset,
    });
    return rows.map(toJobStatus);
  }

  private async safely(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (err) {
      warnOnce(err);
    }
  }
}

/**
 * Overall state from a file's jobs (newest first). Only the latest job per plugin and hook
 * counts, so a failure that was retried successfully no longer marks the file failed.
 */
export function deriveState(jobs: JobStatus[]): MediaProcessingState {
  const latest = new Map<string, JobStatus>();
  for (const job of jobs) {
    const key = `${job.hookName ?? ""}/${job.pluginName ?? job.id}`;
    if (!latest.has(key)) latest.set(key, job);
  }
  const states = [...latest.values()].map((j) => j.status);
  if (states.some((s) => s === "pending" || s === "running")) return "processing";
  if (states.includes("failed")) return "failed";
  return "ready";
}
