import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { JobAdapter } from "@better-media/core";
import { memoryJobAdapter } from "@better-media/adapter-jobs";
import type { BetterMediaConfig } from "./config/config.interface";
import type {
  BetterMediaRuntime,
  IngestInput,
  IngestManyOptions,
  MediaMetadata,
  MediaResult,
} from "./runtime/runtime.interface";
import { buildPluginRegistry, hasBackgroundHandlers } from "./plugins/plugin-registry";
import { createRecordReader } from "./runtime/record-reader";
import { LifecycleEngine, enqueueBackgroundJob } from "./core/lifecycle-engine";
import { PipelineExecutor, ValidationError } from "./core/pipeline-executor";
import { runBackgroundJob } from "./jobs/job-runner";
import { JobTracker, deriveState } from "./jobs/job-tracker";
import { QuotaExceededError, UploadLimiter, type ResolvedQuota } from "./limits/limits";
import type { BackgroundJobPayload } from "./core/lifecycle-engine";
import type { FileHandlingConfig } from "./core/file-loader";
import { toDatabaseAdapter } from "./db/postgres";
import type { PresignedUploadOptions } from "@better-media/core";
import { safeEmit } from "./events/webhook-emitter";
import { runBatchIngest } from "./runtime/batch-ingest";
import { importFromStorage } from "./runtime/storage-import";
import { getPlaybackUrl, getVariants } from "./stream/stream-helpers";
import { resolveReadUrl, validateCdnConfig, type ReadUrlOptions } from "./cdn/cdn";
import { clearStorage } from "./system/clear-storage";
export { createStreamingRouter } from "./stream/streaming-router";
export type {
  PlaybackUrl,
  PlaybackUrlOptions,
  StreamingVariant,
  StreamingFormat,
  StreamingRouterOptions,
} from "./stream/stream.interface";

function createNoopJobAdapter(): JobAdapter {
  return {
    async enqueue(_name: string, _payload: Record<string, unknown>) {
      // No-op when no job adapter configured
    },
  };
}

type NormalizedFile = {
  /** File bytes ready for storage.put — always a Buffer. */
  data?: Buffer;
  metadata: MediaMetadata;
  /** True when path-based ingest should unlink the source (default deleteAfterUpload). */
  shouldDeleteSource: boolean;
  sourcePath?: string;
  isReference?: boolean;
  referenceUrl?: string;
};

async function normalizeInput(
  input: IngestInput,
  fileHandling: FileHandlingConfig,
  /** Throws when a file is too large; called as soon as the size (or a lower bound) is known. */
  checkSize: (size: number) => void = () => {}
): Promise<NormalizedFile> {
  const { file, metadata = {}, deleteAfterUpload = true } = input;
  const maxBufferBytes = fileHandling.maxBufferBytes;
  let data: Buffer;
  let shouldDeleteSource = false;
  let sourcePath: string | undefined;

  if ("buffer" in file && file.buffer) {
    checkSize(file.buffer.length);
    data = file.buffer;
  } else if ("path" in file && file.path) {
    const stat = await fs.stat(file.path);
    checkSize(stat.size);
    if (maxBufferBytes != null) {
      if (stat.size > maxBufferBytes) {
        throw new Error(
          `File at "${file.path}" is ${stat.size} bytes, which exceeds the configured ` +
            `maxBufferBytes limit of ${maxBufferBytes}. Use a storage adapter that supports ` +
            `streaming uploads, or increase maxBufferBytes.`
        );
      }
    }
    data = await fs.readFile(file.path);
    if (deleteAfterUpload) {
      shouldDeleteSource = true;
      sourcePath = file.path;
    }
  } else if ("stream" in file && file.stream) {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of file.stream) {
      const buf = Buffer.from(chunk);
      totalBytes += buf.length;
      checkSize(totalBytes);
      if (maxBufferBytes != null && totalBytes > maxBufferBytes) {
        throw new Error(
          `Stream exceeded the configured maxBufferBytes limit of ${maxBufferBytes}. ` +
            `Use a storage adapter that supports streaming uploads, or increase maxBufferBytes.`
        );
      }
      chunks.push(buf);
    }
    data = Buffer.concat(chunks);
  } else if ("url" in file && file.url) {
    if (file.mode === "reference") {
      return { metadata, shouldDeleteSource: false, isReference: true, referenceUrl: file.url };
    }
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(`Failed to fetch URL: ${response.statusText}`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > 0) checkSize(declared);
    data = Buffer.from(await response.arrayBuffer());
    checkSize(data.length);
  } else {
    throw new Error("Invalid MediaFileInput. Must provide buffer, stream, path, or url.");
  }

  return { data, metadata, shouldDeleteSource, sourcePath };
}

/**
 * Create and initialize the Better Media runtime.
 *
 * @example
 * ```ts
 * const media = createBetterMedia({
 *   storage: new S3StorageAdapter({
 *     bucket: "my-bucket",
 *     region: "us-east-1",
 *     accessKeyId: "...",
 *     secretAccessKey: "..."
 *   }),
 *   database: postgresAdapter(...),
 *   jobs: redisJobAdapter(),
 *   plugins: [
 *     validationPlugin(),
 *     virusScanPlugin(),
 *     thumbnailPlugin({ mode: "background" }),
 *     videoProcessingPlugin({ mode: "background" })
 *   ]
 * });
 *
 * const result = await media.upload.ingest({
 *   file: { buffer },
 *   metadata: { filename: "photo.jpg", mimeType: "image/jpeg" },
 * });
 * ```
 */
export function createBetterMedia(config: BetterMediaConfig): BetterMediaRuntime {
  const { storage, trustedPolicy } = config;
  // A config without plugins (e.g. one written for the CLI) runs the core pipeline only.
  const plugins = config.plugins ?? [];
  const database = toDatabaseAdapter(config.database);
  const { registry } = buildPluginRegistry(plugins, trustedPolicy, createRecordReader(database));

  const fileHandling = config.fileHandling ?? {};
  const tracker = new JobTracker(database);
  const cdn = config.cdn ? validateCdnConfig(config.cdn) : undefined;
  const limiter = config.limits ? new UploadLimiter(config.limits, database) : undefined;

  /** Run one background job: record its lifecycle in media_jobs and emit events. */
  const runJob = async (payload: BackgroundJobPayload) => {
    try {
      await runBackgroundJob(
        payload,
        registry,
        storage,
        database,
        jobAdapter,
        fileHandling,
        tracker
      );
      await safeEmit(config.events?.onProcessingComplete, {
        id: payload.recordId,
        key: payload.file?.key ?? payload.storageLocation?.key ?? "",
        pluginName: payload.pluginName,
      });
    } catch (err) {
      await safeEmit(config.events?.onError, err as Error, {
        id: payload.recordId,
        key: payload.file?.key,
      });
      throw err;
    }
  };

  const jobAdapter: JobAdapter =
    config.jobs ??
    (hasBackgroundHandlers(registry)
      ? memoryJobAdapter({
          // In-process jobs have no caller to throw to: the failure is in media_jobs and onError.
          processor: (p) =>
            runJob(p as unknown as BackgroundJobPayload).catch((err) => {
              console.warn(
                `[BetterMedia] Background job ${String(p.pluginName)} failed for ${String(p.recordId)}:`,
                err instanceof Error ? err.message : err
              );
            }),
        })
      : createNoopJobAdapter());
  const engine = new LifecycleEngine(registry, jobAdapter, tracker);
  const executor = new PipelineExecutor(engine, storage, database, jobAdapter, fileHandling);

  /** Tables that reference a media record (by `mediaId`). */
  const CHILD_MODELS = [
    "media_validation_results",
    "media_virus_scan_results",
    "media_jobs",
    "media_versions",
  ];

  /**
   * Remove what a rejected upload left behind: the stored object (unless the upload was only a
   * reference) and the media record with its result rows. Child rows are deleted explicitly
   * because not every adapter cascades. Failures are logged, never thrown: the caller rethrows
   * the ValidationError either way.
   */
  const discardRejected = async (recordId: string, key: string, deleteObject: boolean) => {
    if (config.settings?.keepRejectedUploads) return;
    const steps: Promise<unknown>[] = [];
    if (deleteObject) steps.push(Promise.resolve().then(() => storage.delete(key)));
    steps.push(
      (async () => {
        for (const model of CHILD_MODELS) {
          await database.deleteMany({ model, where: [{ field: "mediaId", value: recordId }] });
        }
        await database.delete({ model: "media", where: [{ field: "id", value: recordId }] });
      })()
    );
    const results = await Promise.allSettled(steps);
    for (const r of results) {
      if (r.status === "rejected") {
        console.warn(`[BetterMedia] Could not fully remove rejected upload ${recordId}:`, r.reason);
      }
    }
  };

  /** Resolve the upload's limits and count it against the rate limit. */
  const startUpload = async (
    metadata: Record<string, unknown> | undefined,
    key: string | undefined
  ): Promise<ResolvedQuota | undefined> => {
    if (!limiter) return undefined;
    const quota = await limiter.resolve(metadata ?? {}, key);
    limiter.checkRate(quota);
    return quota;
  };

  const runPipeline = (
    recordId: string,
    fileKey: string,
    metadata: Record<string, unknown> = {},
    context: Record<string, unknown> = {}
  ) => executor.run(recordId, fileKey, metadata, context);

  return {
    upload: {
      async ingest(input: IngestInput): Promise<MediaResult> {
        const quota = await startUpload(input.metadata, input.key);
        let normalized: NormalizedFile;
        try {
          normalized = await normalizeInput(
            input,
            fileHandling,
            quota ? (size) => limiter!.checkSize(quota, size) : undefined
          );
        } catch (err) {
          // A rejected temp upload (e.g. from Multer) is removed like an accepted one.
          const { file, deleteAfterUpload = true } = input;
          if (err instanceof QuotaExceededError && deleteAfterUpload && "path" in file) {
            await fs.unlink(file.path).catch(() => {});
          }
          throw err;
        }
        if (quota && normalized.data) {
          try {
            await limiter!.checkStorage(quota, normalized.data.length);
          } catch (err) {
            if (normalized.shouldDeleteSource && normalized.sourcePath) {
              await fs.unlink(normalized.sourcePath).catch(() => {});
            }
            throw err;
          }
        }
        const recordId = randomUUID();
        const finalKey =
          input.key ??
          normalized.metadata.filename ??
          (normalized.isReference ? normalized.referenceUrl : undefined) ??
          recordId;

        try {
          if (normalized.isReference && normalized.referenceUrl) {
            // In reference mode, we store the URL in the metadata and context but skip storage.put
            normalized.metadata.referenceUrl = normalized.referenceUrl;
          } else if (normalized.data) {
            await storage.put(finalKey, normalized.data);
            // The real byte count, so the record has a size even without the validation plugin.
            normalized.metadata.size = normalized.data.length;
          } else {
            throw new Error("Ingest failed: No data and not a reference.");
          }

          // Pass metadata and context separately to the executor to persist once at the end
          try {
            await runPipeline(recordId, finalKey, normalized.metadata, {
              ...((normalized.metadata.context as Record<string, unknown>) ?? {}),
              referenceUrl: normalized.referenceUrl,
            });
          } catch (err) {
            if (err instanceof ValidationError) {
              await discardRejected(recordId, finalKey, !normalized.isReference);
            }
            await safeEmit(config.events?.onError, err as Error, {
              id: recordId,
              key: finalKey,
            });
            throw err;
          }

          const result: MediaResult = {
            id: recordId,
            key: finalKey,
            status: "processed",
            metadata: normalized.metadata,
          };
          await safeEmit(config.events?.onUploadComplete, result);
          return result;
        } finally {
          if (normalized.shouldDeleteSource && normalized.sourcePath) {
            await fs
              .unlink(normalized.sourcePath)
              .catch((err) => console.warn("Cleanup failed:", err));
          }
        }
      },
      ingestMany(inputs: IngestInput[], options?: IngestManyOptions) {
        return runBatchIngest(inputs, (input) => this.ingest(input), options);
      },
      fromBuffer(buffer: Buffer, input?: Omit<IngestInput, "file">) {
        return this.ingest({ file: { buffer }, ...input });
      },
      fromStream(stream: Readable, input?: Omit<IngestInput, "file">) {
        return this.ingest({ file: { stream }, ...input });
      },
      fromPath(path: string, input?: Omit<IngestInput, "file">) {
        return this.ingest({ file: { path }, ...input });
      },
      fromUrl(url: string, input?: Omit<IngestInput, "file"> & { mode?: "import" | "reference" }) {
        return this.ingest({ file: { url, mode: input?.mode ?? "import" }, ...input });
      },
      async requestPresignedUpload(key: string, options: PresignedUploadOptions) {
        const fn = storage.createPresignedUpload;
        if (typeof fn !== "function") {
          throw new Error(
            "Presigned upload not supported by this storage adapter. Use an S3/GCS adapter."
          );
        }
        const maxFile = config.limits?.maxFileSizeBytes;
        if (maxFile != null) {
          if (options.maxSizeBytes != null && options.maxSizeBytes > maxFile) {
            throw new QuotaExceededError("maxFileSizeBytes", {
              limit: maxFile,
              size: options.maxSizeBytes,
            });
          }
          // POST policies enforce a size range; PUT signs an exact Content-Length, so leave it.
          if (options.maxSizeBytes == null && options.method === "POST") {
            options = { ...options, maxSizeBytes: maxFile };
          }
        }
        return fn.call(storage, key, options);
      },
      async complete(key: string, metadata: MediaMetadata = {}) {
        if (!(await storage.exists(key))) {
          throw new Error(
            `No file at storage key "${key}". Upload it to storage before calling upload.complete().`
          );
        }
        const existing = await database.findOne({
          model: "media",
          where: [{ field: "storageKey", value: key }],
        });
        const recordId = (existing?.id as string) ?? randomUUID();

        const quota = await startUpload(metadata, key);
        if (quota && typeof storage.getSize === "function") {
          const size = await storage.getSize(key);
          if (size != null) {
            metadata = { ...metadata, size };
            try {
              limiter!.checkSize(quota, size);
              await limiter!.checkStorage(quota, size, Number(existing?.size) || 0);
            } catch (err) {
              // The client already uploaded it: remove a new object like any rejected upload.
              if (!existing && !config.settings?.keepRejectedUploads) {
                await Promise.resolve(storage.delete(key)).catch((e) =>
                  console.warn(`[BetterMedia] Could not remove over-quota upload ${key}:`, e)
                );
              }
              throw err;
            }
          }
        }

        try {
          await runPipeline(
            recordId,
            key,
            metadata,
            (metadata.context as Record<string, unknown>) ?? {}
          );
        } catch (err) {
          // Only clean up a new upload; a file that already had a record is the app's existing data.
          if (err instanceof ValidationError && !existing) {
            await discardRejected(recordId, key, true);
          }
          await safeEmit(config.events?.onError, err as Error, { id: recordId, key });
          throw err;
        }

        const result: MediaResult = { id: recordId, key, status: "processed", metadata };
        await safeEmit(config.events?.onUploadComplete, result);
        return result;
      },
    },
    files: {
      get(id: string) {
        return database.findOne({ model: "media", where: [{ field: "id", value: id }] });
      },
      async getStatus(id: string) {
        const record = await this.get(id);
        if (!record) return null;
        const jobs = await tracker.list({ mediaId: id, limit: 100 });
        return { record, state: deriveState(jobs), jobs };
      },
      async delete(id: string) {
        const record = await this.get(id);
        const storageKey = (record?.storageKey as string) ?? id;
        await Promise.all([
          storage.delete(storageKey),
          database.delete({ model: "media", where: [{ field: "id", value: id }] }),
        ]);
      },
      async deleteMany(ids: string[]) {
        if (!ids.length) return;
        const records = await Promise.all(ids.map((id) => this.get(id)));
        const storageKeys = records.map((r, i) => (r?.storageKey as string) ?? ids[i]);

        if (typeof storage.deleteMany === "function") {
          await storage.deleteMany(storageKeys);
        } else {
          await Promise.all(storageKeys.map((k) => storage.delete(k)));
        }

        await database.deleteMany({
          model: "media",
          where: [{ field: "id", operator: "in", value: ids }],
        });
      },
      async move(id: string, destinationKey: string) {
        const record = await this.get(id);
        if (!record) throw new Error(`Media record not found: ${id}`);
        const sourceKey = (record.storageKey as string) ?? id;

        if (typeof storage.move === "function") {
          await storage.move(sourceKey, destinationKey);
        } else {
          throw new Error("Move operation not supported by configured storage adapter.");
        }

        const updated = await database.update({
          model: "media",
          where: [{ field: "id", value: id }],
          update: { storageKey: destinationKey },
        });
        return updated as import("./runtime/runtime.interface").FileRecord;
      },
      async copy(id: string, destinationKey: string) {
        const record = await this.get(id);
        if (!record) throw new Error(`Media record not found: ${id}`);
        const sourceKey = (record.storageKey as string) ?? id;

        if (typeof storage.copy === "function") {
          await storage.copy(sourceKey, destinationKey);
        } else {
          throw new Error("Copy operation not supported by configured storage adapter.");
        }

        const newRecordId = randomUUID();
        const copyData = { ...record, id: newRecordId, storageKey: destinationKey };
        const created = await database.create({ model: "media", data: copyData });
        return created as import("./runtime/runtime.interface").FileRecord;
      },
      async getUrl(id: string, options?: ReadUrlOptions) {
        const record = await this.get(id);
        const storageKey = (record?.storageKey as string) ?? id;
        const url = await resolveReadUrl(storage, cdn, storageKey, options);
        if (url === null) {
          throw new Error(
            "URL generation not supported by this storage adapter. Use an S3/GCS adapter or set `cdn`."
          );
        }
        return url;
      },
      async getSize(id: string) {
        const record = await this.get(id);
        if (!record) return null;
        const storageKey = (record.storageKey as string) ?? id;
        if (typeof storage.getSize === "function") {
          return storage.getSize(storageKey);
        }
        return null;
      },
      async exists(id: string) {
        const record = await this.get(id);
        if (!record) return false;
        const storageKey = (record.storageKey as string) ?? id;
        return storage.exists(storageKey);
      },
      async download(id: string) {
        const record = await this.get(id);
        if (!record) return null;
        const storageKey = (record.storageKey as string) ?? id;
        return storage.get(storageKey);
      },
      async stream(id: string) {
        const record = await this.get(id);
        if (!record) return null;
        const storageKey = (record.storageKey as string) ?? id;
        if (typeof storage.getStream === "function") {
          return storage.getStream(storageKey);
        }
        return null;
      },
      async reprocess(id: string, metadata: Record<string, unknown> = {}) {
        const record = await this.get(id);
        if (!record) throw new Error(`Media record not found: ${id}`);
        const storageKey = (record.storageKey as string) ?? id;
        return runPipeline(id, storageKey, metadata);
      },
    },
    import: {
      fromStorage(options) {
        return importFromStorage({ storage, database, process: runPipeline }, options);
      },
    },
    system: {
      async checkConnection() {
        if (typeof storage.checkConnection === "function") {
          return storage.checkConnection();
        }
        return true;
      },
      clearStorage: (options) => clearStorage(storage, database, options),
    },
    stream: {
      getPlaybackUrl: (
        recordId: string,
        opts?: import("./stream/stream.interface").PlaybackUrlOptions
      ) => getPlaybackUrl(database, storage, recordId, opts, cdn),
      getVariants: (
        recordId: string,
        opts?: Pick<import("./stream/stream.interface").PlaybackUrlOptions, "expiresIn">
      ) => getVariants(database, storage, recordId, opts, cdn),
    },
    jobs: {
      list: (filter) => tracker.list(filter),
      get: (jobId) => tracker.get(jobId),
      async retry(jobId, options) {
        const row = await tracker.find(jobId);
        if (!row) throw new Error(`Job not found: ${jobId}`);
        const status = row.status as string;
        if ((status === "pending" || status === "running") && !options?.force) {
          throw new Error(
            `Job ${jobId} is ${status}. Only failed or completed jobs are retried; pass ` +
              "{ force: true } to re-queue a job a lost worker left behind."
          );
        }
        const payload = parseJson(row.payload) as BackgroundJobPayload | undefined;
        if (!payload?.hookName || !payload.pluginName) {
          throw new Error(
            `Job ${jobId} has no stored payload (it was recorded before payloads were kept), so ` +
              "it can't be retried. Use media.files.reprocess(mediaId) instead."
          );
        }
        const handler = (registry.get(payload.hookName) ?? []).find(
          (h) => h.name === payload.pluginName && h.mode === "background"
        );
        if (!handler) {
          throw new Error(
            `Can't retry job ${jobId}: no background handler "${payload.pluginName}" on ` +
              `"${payload.hookName}" is configured in this runtime's plugins.`
          );
        }
        await tracker.requeued(jobId);
        await enqueueBackgroundJob(jobAdapter, { ...payload, jobId });
        return (await tracker.get(jobId))!;
      },
    },
    runBackgroundJob: runJob,
  };
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value ?? undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export { ValidationError } from "./core/pipeline-executor";
export {
  SafetyError,
  type ClearStorageOptions,
  type ClearStorageResult,
} from "./system/clear-storage";
export { cdnUrl, type CdnConfig, type ReadUrlOptions } from "./cdn/cdn";
export {
  QuotaExceededError,
  type LimitsConfig,
  type QuotaConfig,
  type QuotaContext,
  type QuotaName,
  type UploadLimits,
} from "./limits/limits";
export type {
  JobStatus,
  JobState,
  JobListFilter,
  MediaStatus,
  MediaProcessingState,
} from "./jobs/job-tracker";
export { createWebhookEmitter } from "./events/webhook-emitter";
export type {
  BetterMediaEvents,
  ProcessingCompleteEvent,
  ErrorEvent,
} from "./events/events.interface";
export {
  PluginRegistry,
  buildPluginRegistry,
  validatePlugin,
  hasBackgroundHandlers,
  HOOK_NAMES,
} from "./plugins/plugin-registry";
export type { BackgroundJobPayload } from "./core/lifecycle-engine";
export type {
  BetterMediaRuntime,
  FileRecord,
  Metadata,
  IngestInput,
  IngestManyOptions,
  BatchIngestResult,
  BatchIngestFailure,
  MediaFileInput,
  MediaMetadata,
  MediaResult,
  ImportFromStorageOptions,
  ImportRecordFields,
  ImportProgress,
  ImportReport,
  ImportFailure,
  ImportFileResult,
} from "./runtime/runtime.interface";
export { DEFAULT_DERIVATIVE_PREFIXES, importRecordId } from "./runtime/storage-import";
export { createRecordReader } from "./runtime/record-reader";
export type {
  GetUrlOptions,
  PresignedUploadMethod,
  PresignedUploadOptions,
  PresignedUploadResult,
} from "@better-media/core";
export type { FileHandlingConfig } from "./core/file-loader";

// DB Architecture re-exports from core
export {
  schema,
  getMigrations,
  runMigrations,
  MigrationPlanner,
  compileMigrationOperationsSql,
  toCamelCase,
  toDbFieldName,
  applyOperationsToMetadata,
  isPgPoolLike,
  serializeData,
  deserializeData,
  runHooks,
  getColumnType,
  type SqlDialect,
  type TableMetadata,
  type MigrationOperation,
  type FieldDefinition,
  type FieldType,
  type BmSchema,
  type ModelDefinition,
  type IndexDefinition,
  type MigrationOptions,
  type DbHooks,
  type DatabaseHookContext,
  type HookContext,
} from "@better-media/core";

// Specific adapter implementations stay here
export * from "./db/postgres";
export { toDatabaseAdapter } from "./db/postgres";

// CLI/Tooling utilities (moved to core)
export { getAdapter, type GetAdapterOptions } from "@better-media/core";
