import type {
  GetUrlOptions,
  PresignedUploadOptions,
  PresignedUploadResult,
} from "@better-media/core";
import type { BackgroundJobPayload } from "../core/lifecycle-engine";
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
    getUrl(fileKey: string, options?: GetUrlOptions): Promise<string>;
    getSize(fileKey: string): Promise<number | null>;
    exists(fileKey: string): Promise<boolean>;
    /** Download the raw binary bytes of the file directly from storage into memory. */
    download(fileKey: string): Promise<Buffer | null>;
    /** Download the file as a stream directly from storage. Returns null if missing or adapter lacks support. */
    stream(fileKey: string): Promise<ReadableStream | null>;
    reprocess(fileKey: string, metadata?: Metadata): Promise<void>;
  };

  /** System and administration utilities */
  system: {
    /** Check the health of the underlying storage connection */
    checkConnection(): Promise<boolean>;
    /** Dev-only logic: Hard wipes both the storage bucket and DB records */
    clearStorage(): Promise<void>;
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
