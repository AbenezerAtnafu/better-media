import type {
  PresignedUploadOptions,
  PresignedUploadResult,
  StorageObject,
} from "@better-media/core";
import type { BackgroundJobPayload } from "../core/lifecycle-engine";
import type { ReadUrlOptions } from "../cdn/cdn";
import type { ClearStorageOptions, ClearStorageResult } from "../system/clear-storage";
import type { JobListFilter, JobStatus, MediaStatus } from "../jobs/job-tracker";
import type { PlaybackUrl, PlaybackUrlOptions, StreamingVariant } from "../stream/stream.interface";

import type { Readable } from "node:stream";

export type MediaFileInput =
  | { buffer: Buffer }
  | { stream: Readable }
  | { path: string }
  | { url: string; mode?: "import" | "reference" }; // import = download to storage, reference = register only

export type MediaMetadata = {
  filename?: string;
  mimeType?: string;
  size?: number;
  context?: Record<string, unknown>; // userId, tenantId, requestId (for idempotency)
  /** Saved as the record's `ownerId`. Also the default scope for `limits`. */
  ownerId?: string;
  [key: string]: unknown;
};

export type IngestInput = {
  file: MediaFileInput;
  metadata?: MediaMetadata;
  key?: string;
  /**
   * When `file` is a filesystem path, whether to delete that file after ingest completes.
   * Defaults to `true` (typical for temp uploads, e.g. Multer). Set to `false` when the path
   * points at a permanent user file that must be kept on disk.
   */
  deleteAfterUpload?: boolean;
};

export type MediaResult = {
  /** The unique database record identifier (UUID). */
  id: string;
  /** The storage key (filename or path). */
  key: string;
  url?: string;
  metadata?: MediaMetadata;
  status: "stored" | "processed";
};

export type IngestManyOptions = {
  /** Max files ingested at once. Default 3. */
  concurrency?: number;
  /** Called after each attempted file settles (success or failure). */
  onProgress?: (completed: number, total: number) => void;
  /**
   * Stop starting new files after the first failure. In-flight files still finish;
   * unstarted ones are returned in `skipped`. Default false.
   */
  failFast?: boolean;
  /** Metadata applied to every file. Per-file `metadata` overrides it (`context` is merged). */
  metadata?: MediaMetadata;
};

export type BatchIngestFailure = {
  /** The input as passed in (before shared metadata was merged). */
  input: IngestInput;
  error: Error;
};

export type BatchIngestResult = {
  /** Successful results, in input order. */
  succeeded: MediaResult[];
  /** Failed inputs with their errors, in input order. */
  failed: BatchIngestFailure[];
  /** Inputs never started because `failFast` stopped the batch. Always empty without failFast. */
  skipped: IngestInput[];
};

/**
 * Fields you can set on an imported record, usually read from the table your app used before
 * better-media. Anything left out is derived from the stored object.
 */
export type ImportRecordFields = {
  /**
   * Keep an existing ID (e.g. the old table's primary key). Must suit the `id` column: a UUID
   * on Postgres. Default: a new UUID.
   */
  id?: string;
  ownerId?: string;
  filename?: string;
  mimeType?: string;
  visibility?: "public" | "private" | "unlisted";
  /** When the file was originally uploaded. Default: the object's last-modified time. */
  createdAt?: Date;
  /** Saved in the record's `metadata` column, next to the import details. */
  metadata?: Record<string, unknown>;
};

export type ImportProgress = {
  scanned: number;
  imported: number;
  replaced: number;
  existing: number;
  derivatives: number;
  excluded: number;
  failed: number;
  /** Pass as `cursor` to continue from the next page after this one. */
  cursor?: string;
};

export type ImportFromStorageOptions = {
  /** Only import keys under this prefix. Default: the whole storage. */
  prefix?: string;
  /**
   * Customize or skip each object. Return fields to set on the record, `undefined` to use the
   * defaults, or `null`/`false` to leave the object out of the import.
   *
   * @example Carry over the owner from the app's old uploads table
   * map: async (object) => {
   *   const row = await db.query.uploads.findFirst({ where: eq(uploads.path, object.key) });
   *   return row ? { ownerId: row.userId, filename: row.originalName, createdAt: row.createdAt } : null;
   * }
   */
  map?: (
    object: StorageObject
  ) =>
    | ImportRecordFields
    | null
    | false
    | undefined
    | Promise<ImportRecordFields | null | false | undefined>;
  /**
   * Run each imported file through the plugin pipeline (validation, scanning, checksums,
   * thumbnails, ...). Downloads every file. Default false: only records are created.
   */
  process?: boolean;
  /** Files mapped or processed at once. Default 3. */
  concurrency?: number;
  /** Objects listed per storage request. Default 1000 (the most S3 returns at once). */
  pageSize?: number;
  /**
   * Storage key folders plugins write derived files to (`<prefix>/<recordId>/...`). Objects
   * under these that belong to an existing record are skipped.
   * Default: ["versions", "processing", "streaming", "audio"].
   */
  derivativePrefixes?: string[];
  /** Continue a previous run from the `cursor` it reported. */
  cursor?: string;
  /**
   * Re-import files that already have a media record: refresh the size, apply `map`'s fields and
   * (with `process`) run the plugins again. The record keeps its ID. Versions and derived files
   * are never imported on their own.
   */
  force?: boolean;
  /** Count what would be imported without writing anything. */
  dryRun?: boolean;
  /** Stop after the current page; the result carries the `cursor` to resume from. */
  signal?: AbortSignal;
  /** Called after each page. */
  onProgress?: (progress: ImportProgress) => void;
  /** Called with the outcome of every listed file: new, already there, skipped or failed. */
  onFile?: (file: ImportFileResult) => void;
  /**
   * Retries for a storage listing or database lookup that fails (a dropped connection, a
   * timeout, ...), with backoff from 250 ms. Default 3.
   */
  retries?: number;
  /** Called with advice, e.g. a missing index. Default: `console.warn`. */
  onWarning?: (message: string) => void;
};

export type ImportFileResult = {
  key: string;
  /**
   * - `new`: a record was created (or would be, with `dryRun`)
   * - `replaced`: an existing record was re-imported (`force`)
   * - `existing`: already there, left alone; see `previously`
   * - `derivative`: a file a plugin derived from record `recordId`
   * - `excluded`: `map` left it out
   * - `failed`: see `error`
   */
  status: "new" | "replaced" | "existing" | "derivative" | "excluded" | "failed";
  /** The record created, replaced or already there; for a version or derived file, its owner. */
  recordId?: string;
  /**
   * For `existing` and `replaced`: how the file got there. `upload` (through better-media), `import` (an
   * earlier import, at `importedAt`) or `version` (a stored version of another record).
   */
  previously?: "upload" | "import" | "version";
  importedAt?: string;
  error?: Error;
};

export type ImportFailure = {
  key: string;
  error: Error;
};

export type ImportReport = {
  /** Objects listed from storage. */
  scanned: number;
  /** Records created (or that would be, with `dryRun`). */
  imported: number;
  /** Existing records re-imported with `force`. */
  replaced: number;
  /** Objects that already had a media record or version, left alone. */
  existing: number;
  /** Files plugins derived from an existing record (thumbnails, streams, ...). */
  derivatives: number;
  /** Objects `map` left out. */
  excluded: number;
  failed: ImportFailure[];
  /** Set when the run stopped early (`signal`); pass it as `cursor` to continue. */
  cursor?: string;
  dryRun: boolean;
};

/** Metadata for uploads (e.g. contentType). Accepted at upload time. */
export type Metadata = MediaMetadata;

/** File record in database (one per file). */
export type FileRecord = MediaMetadata;

export interface BetterMediaRuntime {
  upload: {
    ingest(input: IngestInput): Promise<MediaResult>;

    /**
     * Ingest many files in parallel (bounded by `concurrency`), collecting per-file failures
     * instead of rejecting.
     *
     * @example
     * const { succeeded, failed } = await media.upload.ingestMany(
     *   files.map((f) => ({ file: { path: f.path }, metadata: { filename: f.originalname } })),
     *   { concurrency: 5, metadata: { context: { tenantId } } }
     * );
     */
    ingestMany(inputs: IngestInput[], options?: IngestManyOptions): Promise<BatchIngestResult>;

    // Convenience Helpers
    fromBuffer(buffer: Buffer, input?: Omit<IngestInput, "file">): Promise<MediaResult>;
    fromStream(stream: Readable, input?: Omit<IngestInput, "file">): Promise<MediaResult>;
    fromPath(path: string, input?: Omit<IngestInput, "file">): Promise<MediaResult>;
    fromUrl(
      url: string,
      input?: Omit<IngestInput, "file"> & { mode?: "import" | "reference" }
    ): Promise<MediaResult>;

    /**
     * Create a presigned upload for direct-to-storage upload.
     * Supports both PUT (binary body) and POST (multipart form) with strict server-side validation.
     * After the client uploads, call `complete()` to run the processing pipeline.
     */
    requestPresignedUpload(
      key: string,
      options: PresignedUploadOptions
    ): Promise<PresignedUploadResult>;

    /** Called by the client *after* successfully uploading to the presigned URL */
    complete(key: string, metadata?: MediaMetadata): Promise<MediaResult>;
  };

  /** File operations */
  files: {
    get(fileKey: string): Promise<FileRecord | null>;
    delete(fileKey: string): Promise<void>;
    deleteMany(fileKeys: string[]): Promise<void>;
    move(fileKey: string, destinationKey: string): Promise<FileRecord>;
    copy(fileKey: string, destinationKey: string): Promise<FileRecord>;
    /**
     * A URL for reading the file: the CDN URL when `cdn` is configured, otherwise the storage
     * adapter's (often presigned) URL. Pass `bypassCdn: true` to get the storage URL anyway.
     */
    getUrl(fileKey: string, options?: ReadUrlOptions): Promise<string>;
    getSize(fileKey: string): Promise<number | null>;
    exists(fileKey: string): Promise<boolean>;
    /** Download the raw binary bytes of the file directly from storage into memory. */
    download(fileKey: string): Promise<Buffer | null>;
    /** Download the file as a stream directly from storage. Returns null if missing or adapter lacks support. */
    stream(fileKey: string): Promise<ReadableStream | null>;
    reprocess(fileKey: string, metadata?: Metadata): Promise<void>;
    /**
     * The record and its background jobs, with an overall state: `processing` while a job is
     * pending or running, `failed` when a plugin's latest job failed, else `ready`.
     * Returns null when there is no record.
     *
     * @example
     * const status = await media.files.getStatus(id);
     * if (status?.state === "ready") showThumbnail(status.record);
     */
    getStatus(id: string): Promise<MediaStatus | null>;
  };

  /** Background jobs recorded in `media_jobs`. */
  jobs: {
    /** Jobs, newest first. Filter by file, status or plugin; 50 per page by default. */
    list(filter?: JobListFilter): Promise<JobStatus[]>;
    get(jobId: string): Promise<JobStatus | null>;
    /**
     * Queue a failed (or completed) job again with its original payload. Pending or running
     * jobs are refused unless `force` is set, e.g. for jobs an in-memory queue lost on restart.
     */
    retry(jobId: string, options?: { force?: boolean }): Promise<JobStatus>;
  };

  /** Bring files that are already in storage under better-media. */
  import: {
    /**
     * Create a media record for every object in storage that doesn't have one, e.g. after
     * switching an existing app to better-media. Safe to run again: objects that already have
     * a record are skipped. Requires a storage adapter with `list()`.
     *
     * @example
     * const report = await media.import.fromStorage({ prefix: "uploads/" });
     * console.log(`${report.imported} imported, ${report.existing} already there`);
     */
    fromStorage(options?: ImportFromStorageOptions): Promise<ImportReport>;
  };

  /** System and administration utilities */
  system: {
    /** Check the health of the underlying storage connection */
    checkConnection(): Promise<boolean>;
    /**
     * Deletes every stored file and every better-media row. Throws `SafetyError` unless you pass
     * `{ confirm: true }`, and outside `NODE_ENV` development/test unless you also pass
     * `{ force: true }`. `{ dryRun: true }` only counts what would be deleted.
     *
     * @example
     * await media.system.clearStorage({ dryRun: true }); // { records: { media: 42, ... } }
     * await media.system.clearStorage({ confirm: true }); // in tests
     */
    clearStorage(options?: ClearStorageOptions): Promise<ClearStorageResult>;
  };

  /** Streaming delivery helpers — resolve playback URLs and proxy segments. */
  stream: {
    /**
     * Get the playback URL for a media record's master playlist or progressive file.
     * Returns null if no streaming version has been processed yet.
     * Requires the storage adapter to support getUrl() (S3, GCS, etc.).
     * For private storage without public URLs, use createStreamingRouter() instead.
     *
     * @example
     * const result = await media.stream.getPlaybackUrl(recordId, { format: "hls" });
     * res.json({ playbackUrl: result?.url });
     */
    getPlaybackUrl(recordId: string, options?: PlaybackUrlOptions): Promise<PlaybackUrl | null>;

    /**
     * List all streaming variants (HLS, DASH, progressive) for a media record.
     * Useful for building a quality picker UI or checking processing status.
     *
     * @example
     * const variants = await media.stream.getVariants(recordId);
     * // [{ format: "hls", masterKey: "streaming/abc/hls/master.m3u8", url: "https://..." }]
     */
    getVariants(
      recordId: string,
      options?: Pick<PlaybackUrlOptions, "expiresIn">
    ): Promise<StreamingVariant[]>;
  };

  /** Execute background job (call from worker). */
  runBackgroundJob(payload: BackgroundJobPayload): Promise<void>;
}
