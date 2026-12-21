import type {
  StorageAdapter,
  DatabaseAdapter,
  JobAdapter,
  PipelinePlugin,
} from "@better-media/core";

import type { BetterMediaSettings } from "./settings.interface";
import type { FileHandlingConfig } from "../core/file-loader";
import type { TrustedPluginPolicy } from "../plugins/plugin-registry";
import type { PgPoolLike } from "../db/postgres";
import type { BetterMediaEvents } from "../events/events.interface";
import type { LimitsConfig } from "../limits/limits";
import type { CdnConfig } from "../cdn/cdn";

/** Configuration for the Better Media framework */
export interface BetterMediaConfig {
  /** Storage adapter for file bytes (S3, GCS, local, etc.) */
  storage: StorageAdapter;
  /** Database adapter or a Postgres Pool (built-in) for media metadata/records */
  database: DatabaseAdapter | PgPoolLike;
  /** Plugins to run in order during the lifecycle */
  plugins?: PipelinePlugin[];
  /** Optional job adapter for background execution (default: in-memory) */
  jobs?: JobAdapter;
  /** Optional settings */
  settings?: BetterMediaSettings;
  /**
   * Optional file handling. When maxBufferBytes is set, files larger than that
   * are streamed to a temp file instead of loaded into memory.
   */
  fileHandling?: FileHandlingConfig;
  /** Optional policy gate for authorizing trusted plugins */
  trustedPolicy?: TrustedPluginPolicy;
  /** Optional lifecycle event callbacks (upload complete, processing complete, errors). */
  events?: BetterMediaEvents;
  /**
   * Upload limits: file size, storage per scope (tenant/user) and uploads per minute. A
   * violation throws `QuotaExceededError` before the file is stored.
   *
   * @example
   * limits: {
   *   maxFileSizeBytes: 50 * 1024 * 1024,
   *   maxFilesPerMinute: 30,
   *   resolveQuota: async ({ metadata }) => ({ scope: tenantId(metadata), maxStorageBytes: 5e9 }),
   * }
   */
  limits?: LimitsConfig;
  /**
   * Serve read URLs (`files.getUrl`, `stream.getPlaybackUrl`, `stream.getVariants`) from a CDN.
   * URLs are built from the storage key with no presigning: the CDN controls access. Uploads,
   * including presigned ones, still go straight to storage.
   *
   * @example
   * cdn: { baseUrl: "https://cdn.example.com" }
   * // media.files.getUrl(id) → "https://cdn.example.com/uploads/photo.jpg"
   */
  cdn?: CdnConfig;
}
