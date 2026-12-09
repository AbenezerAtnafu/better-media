import type {
  PipelinePlugin,
  MediaRecordReader,
  MediaRuntime,
  PipelineContext,
  PluginApi,
  HookName,
  ValidationResult,
} from "@better-media/core";
import { EventBuffer, type CloudEvent } from "./buffer";
import { Heartbeat } from "./heartbeat";
import { mediaFacts } from "./media";
import { createPreviewHandler, type PreviewHandler, type PreviewHandlerOptions } from "./preview";
import { defaultApiUrl } from "./api-url";
import { syncRecords } from "./sync";

export { mediaFacts, type MediaFacts, type DerivedFile } from "./media";
export { createPreviewHandler, type PreviewHandler, type PreviewHandlerOptions } from "./preview";
export {
  syncRecords,
  syncedEvent,
  registerSync,
  SyncError,
  type SyncOptions,
  type SyncProgress,
  type SyncResult,
  type SyncStorageProvider,
} from "./sync";

export type StorageProvider = "s3" | "gcs" | "filesystem" | "memory";

export interface CloudReporterOptions {
  /** API key from the better-media dashboard (BETTER_MEDIA_API_KEY). */
  apiKey: string;
  /**
   * Your storage adapter type. Inferred from context when omitted:
   * bucket present → "s3", otherwise → "filesystem".
   */
  storageProvider?: StorageProvider;
  /**
   * Ingest endpoint. Only needed for a self-hosted API, and setting
   * BETTER_MEDIA_API_URL does the same without code. Defaults to
   * `${BETTER_MEDIA_API_URL}/v1/ingest`, else https://api.better-media.dev/v1/ingest.
   */
  endpoint?: string;
  /**
   * Let the dashboard show whether your app is connected (default true).
   * Sends the reporter's version, runtime and plugin names once a minute:
   * never file data, hostnames or environment values.
   */
  heartbeat?: boolean;
  /**
   * Answer requests from the dashboard (default true). There are two:
   * - "Test connection": the reporter replies to say it's alive.
   * - "Sync existing files": the reporter sends the records in your media
   *   table (names, sizes, keys, dates; never file data) so files stored
   *   before the reporter was added show up. One instance runs it.
   * It can't be asked to do anything else. Needs `heartbeat`.
   */
  remoteCommands?: boolean;
}

export interface CloudReporterPlugin extends PipelinePlugin {
  /**
   * Instruments your other plugins so every stage is reported with the
   * plugin's real name, its real duration, and its failures. Returns the
   * wrapped plugins followed by the reporter itself.
   *
   * @example
   * ```ts
   * const reporter = cloudReporter({ apiKey: process.env.BETTER_MEDIA_API_KEY! });
   * createBetterMedia({
   *   plugins: reporter.wrap([validationPlugin(), virusScanPlugin(), mediaProcessingPlugin()]),
   * });
   * ```
   */
  wrap(plugins: PipelinePlugin[]): PipelinePlugin[];
  /** Sends buffered events now (e.g. before a serverless function returns). */
  flush(): Promise<void>;
  /**
   * Lets the dashboard preview your originals through your app. Mount it and
   * paste its public URL into the dashboard (Settings › Previews).
   *
   * @example
   * ```ts
   * app.use("/bm/preview", reporter.previewHandler({ storage }));
   * ```
   */
  previewHandler(options: Omit<PreviewHandlerOptions, "apiKey">): PreviewHandler;
}

/** Keep in step with package.json when releasing. */
export const REPORTER_VERSION = "0.11.0";

/** "https://api.example.com/v1/ingest" → "https://api.example.com" */
const apiBase = (endpoint: string) => endpoint.replace(/\/v1\/ingest\/?$/, "");

/** `{ media }` when processing learned something about the file, else nothing. */
const withMedia = (ctx: PipelineContext) => {
  const media = mediaFacts(ctx);
  return media ? { media } : {};
};

type Stage = "validation" | "scan" | "processing";
const STAGE_OF: Partial<Record<HookName, Stage>> = {
  "validation:run": "validation",
  "scan:run": "scan",
  "process:run": "processing",
};

/** Label used when the reporter can't tell which plugin ran (not wrapped). */
const UNWRAPPED_PLUGIN = "pipeline";

/** Per-record timestamps for unwrapped mode; bounded so abandoned records can't leak. */
const MAX_TRACKED = 1000;

/**
 * Event time, strictly increasing within the process: stages often finish in
 * the same millisecond, and equal timestamps would lose their order on the
 * dashboard timeline.
 */
let lastTs = 0;
const ts = () => {
  lastTs = Math.max(Date.now(), lastTs + 1);
  return new Date(lastTs).toISOString();
};
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const elapsed = (start: number) => Math.max(0, Math.round(now() - start));

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function inferProvider(ctx: PipelineContext, configured?: StorageProvider): StorageProvider {
  if (configured) return configured;
  return ctx.storageLocation.bucket ? "s3" : "filesystem";
}

function sha256Of(ctx: PipelineContext): string | undefined {
  const sha = ctx.trusted?.checksums?.sha256 ?? ctx.file.checksums?.["sha256"];
  return typeof sha === "string" && sha.length === 64 ? sha : undefined;
}

/** What we know about the file right now. Lets the dashboard list files that never reach upload:complete. */
function snapshot(ctx: PipelineContext, provider?: StorageProvider) {
  const sha256 = sha256Of(ctx);
  const storageProvider = inferProvider(ctx, provider);
  return {
    filename: ctx.trusted?.file?.originalName ?? ctx.file.originalName ?? ctx.file.key,
    mimeType: ctx.trusted?.file?.mimeType ?? ctx.file.mimeType ?? "application/octet-stream",
    sizeBytes: Math.max(0, ctx.trusted?.file?.size ?? ctx.file.size ?? 0),
    ...(sha256 ? { sha256 } : {}),
    storageProvider,
    // The bucket (or a fixed name for adapters without one) and the object's full key, separately:
    // the dashboard's Folders view is built from the key.
    storageLocation:
      ctx.storageLocation.bucket ?? (storageProvider === "memory" ? "memory" : "local"),
    storageKey: ctx.storageLocation.key,
  };
}

/**
 * Reads what the virus-scan plugin recorded. Accepts both the current shape
 * ({ infected, viruses }) and the older ({ status, threats }).
 */
export function readScan(ctx: PipelineContext): { infected: boolean; threat?: string } | null {
  const av = (ctx.metadata as Record<string, unknown> | undefined)?.antivirus as
    | { infected?: boolean; viruses?: string[]; status?: string; threats?: string[] }
    | undefined;
  if (!av) return null;
  const infected = av.infected === true || av.status === "infected";
  const threat = av.viruses?.[0] ?? av.threats?.[0];
  return { infected, ...(threat ? { threat } : {}) };
}

const isRejection = (r: unknown): r is ValidationResult =>
  !!r && typeof r === "object" && (r as ValidationResult).valid === false;

/**
 * Cloud reporter plugin for better-media.
 * Streams pipeline lifecycle events to the better-media dashboard.
 *
 * Use `reporter.wrap([...plugins])` to report each plugin's real name,
 * duration and failures. Without it the reporter only sees stages that
 * succeed, and durations are measured between its own hooks.
 */
export function cloudReporter(opts: CloudReporterOptions): CloudReporterPlugin {
  const endpoint = opts.endpoint ?? `${defaultApiUrl()}/v1/ingest`;
  let wrapped = false;
  let pluginNames: string[] = [];
  let previewMounted = false;
  /** The app's media records (framework 0.11+), for "Sync existing files". */
  let records: MediaRecordReader | undefined;
  let syncing = false;
  const heartbeat =
    opts.heartbeat === false
      ? null
      : new Heartbeat(
          opts.apiKey,
          `${apiBase(endpoint)}/v1/heartbeat`,
          () => ({
            reporter: { version: REPORTER_VERSION, mode: wrapped ? "wrapped" : "unwrapped" },
            plugins: pluginNames,
            previewHandler: previewMounted,
            commands: opts.remoteCommands !== false,
            capabilities:
              opts.remoteCommands === false ? [] : ["ping", ...(records ? ["sync"] : [])],
          }),
          (syncId) => void runSync(syncId)
        );
  const buffer = new EventBuffer(opts.apiKey, endpoint, {
    afterSend: () => heartbeat?.touch(),
    onClose: async () => heartbeat?.stop(),
  });
  const push = (e: CloudEvent) => buffer.push(e);

  /** "Sync existing files" from the dashboard: one at a time per instance. */
  async function runSync(syncId: string) {
    if (!records || !heartbeat || syncing) return;
    syncing = true;
    try {
      await syncRecords({
        records,
        apiKey: opts.apiKey,
        apiUrl: apiBase(endpoint),
        instanceId: heartbeat.instanceId,
        syncId,
        storageProvider: opts.storageProvider,
      });
    } catch (err) {
      console.warn(
        `[better-media/cloud] sync failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      syncing = false;
    }
  }

  // ── Wrapped mode: time and observe each plugin's own handler ──

  function instrument(
    stage: Stage,
    plugin: string,
    fn: (ctx: PipelineContext, api: PluginApi) => Promise<void | ValidationResult>
  ) {
    return async (ctx: PipelineContext, api: PluginApi): Promise<void | ValidationResult> => {
      const fileId = ctx.recordId;
      const start = now();
      push({ event: `file.${stage}.started`, fileId, plugin, timestamp: ts() });

      let result: void | ValidationResult;
      try {
        result = await fn(ctx, api);
      } catch (err) {
        push({
          event: `file.${stage}.failed`,
          fileId,
          plugin,
          errorMessage: errorMessage(err),
          durationMs: elapsed(start),
          file: snapshot(ctx, opts.storageProvider),
          timestamp: ts(),
        });
        throw err;
      }

      const durationMs = elapsed(start);
      const rejected = isRejection(result);

      if (stage === "validation") {
        if (rejected) {
          const file = snapshot(ctx, opts.storageProvider);
          push({
            event: "file.validation.rejected",
            fileId,
            plugin,
            filename: file.filename,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            reason: "other",
            ...(result?.message ? { message: result.message } : {}),
            durationMs,
            file,
            timestamp: ts(),
          });
        } else {
          push({ event: "file.validation.passed", fileId, plugin, durationMs, timestamp: ts() });
        }
      } else if (stage === "scan") {
        const scan = readScan(ctx);
        if (scan?.infected) {
          push({
            event: "file.scan.completed",
            fileId,
            plugin,
            result: "infected",
            ...(scan.threat ? { threatName: scan.threat } : {}),
            durationMs,
            file: snapshot(ctx, opts.storageProvider),
            timestamp: ts(),
          });
        } else if (rejected) {
          // Aborted without a threat: the scanner itself failed.
          push({
            event: "file.scan.failed",
            fileId,
            plugin,
            errorMessage: result?.message ?? "Scan aborted",
            durationMs,
            file: snapshot(ctx, opts.storageProvider),
            timestamp: ts(),
          });
        } else {
          push({
            event: "file.scan.completed",
            fileId,
            plugin,
            result: "clean",
            durationMs,
            timestamp: ts(),
          });
        }
      } else if (rejected) {
        push({
          event: "file.processing.failed",
          fileId,
          plugin,
          errorMessage: result?.message ?? "Processing aborted",
          durationMs,
          file: snapshot(ctx, opts.storageProvider),
          timestamp: ts(),
        });
      } else {
        push({
          event: "file.processing.completed",
          fileId,
          plugin,
          durationMs,
          ...withMedia(ctx),
          timestamp: ts(),
        });
      }

      return result;
    };
  }

  function instrumentRuntime(runtime: MediaRuntime, plugin: string): MediaRuntime {
    const hooks = {} as Record<HookName, MediaRuntime["hooks"][HookName]>;
    for (const name of Object.keys(runtime.hooks) as HookName[]) {
      const stage = STAGE_OF[name];
      hooks[name] = {
        tap(tapName, fn, options) {
          runtime.hooks[name].tap(tapName, stage ? instrument(stage, plugin, fn) : fn, options);
        },
      };
    }
    return { hooks } as MediaRuntime;
  }

  function wrapOne(p: PipelinePlugin): PipelinePlugin {
    if (p === reporter) return p;
    const out: PipelinePlugin = { ...p };
    if (p.apply) {
      out.apply = (runtime: MediaRuntime) => p.apply!(instrumentRuntime(runtime, p.name));
    } else if (p.execute) {
      // Legacy single-phase plugins run on process:run.
      const run = instrument("processing", p.name, async (ctx) => {
        await p.execute!(ctx);
      });
      out.execute = (ctx: PipelineContext) =>
        run(ctx, undefined as unknown as PluginApi).then(() => undefined);
    }
    return out;
  }

  // ── Unwrapped mode: the reporter's own taps (it should be registered last) ──

  const lastSeen = new Map<string, number>();
  const mark = (recordId: string) => {
    const t = now();
    const prev = lastSeen.get(recordId);
    lastSeen.delete(recordId);
    lastSeen.set(recordId, t);
    if (lastSeen.size > MAX_TRACKED) lastSeen.delete(lastSeen.keys().next().value as string);
    return prev === undefined ? 0 : Math.max(0, Math.round(t - prev));
  };

  const reporter: CloudReporterPlugin = {
    name: "cloud-reporter",
    runtimeManifest: {
      id: "better-media-cloud-reporter",
      version: REPORTER_VERSION,
      trustLevel: "untrusted",
      capabilities: ["file.read", "metadata.write.own"],
      namespace: "cloud",
    },
    executionMode: "sync",

    wrap(plugins: PipelinePlugin[]): PipelinePlugin[] {
      wrapped = true;
      pluginNames = plugins.filter((p) => p !== reporter).map((p) => p.name);
      return [...plugins.filter((p) => p !== reporter).map(wrapOne), reporter];
    },

    flush: () => buffer.flush(),

    previewHandler: (options) => {
      previewMounted = true;
      return createPreviewHandler({
        apiUrl: apiBase(endpoint),
        ...options,
        apiKey: opts.apiKey,
      });
    },

    apply(runtime: MediaRuntime) {
      records = runtime.records;
      // The framework is setting the reporter up: the app is starting.
      heartbeat?.start();

      runtime.hooks["upload:init"].tap("cloud-reporter", async (ctx: PipelineContext) => {
        if (!wrapped) mark(ctx.recordId);
      });

      runtime.hooks["validation:run"].tap("cloud-reporter", async (ctx: PipelineContext) => {
        if (wrapped) return;
        // Reached only if every earlier validator passed.
        push({
          event: "file.validation.passed",
          fileId: ctx.recordId,
          plugin: UNWRAPPED_PLUGIN,
          durationMs: mark(ctx.recordId),
          timestamp: ts(),
        });
      });

      runtime.hooks["scan:run"].tap("cloud-reporter", async (ctx: PipelineContext) => {
        if (wrapped) return;
        const durationMs = mark(ctx.recordId);
        const scan = readScan(ctx);
        if (!scan) return; // no scanner ran
        push({
          event: "file.scan.completed",
          fileId: ctx.recordId,
          plugin: UNWRAPPED_PLUGIN,
          result: scan.infected ? "infected" : "clean",
          ...(scan.threat ? { threatName: scan.threat } : {}),
          durationMs,
          ...(scan.infected ? { file: snapshot(ctx, opts.storageProvider) } : {}),
          timestamp: ts(),
        });
      });

      runtime.hooks["process:run"].tap("cloud-reporter", async (ctx: PipelineContext) => {
        if (wrapped) return;
        push({
          event: "file.processing.completed",
          fileId: ctx.recordId,
          plugin: UNWRAPPED_PLUGIN,
          durationMs: mark(ctx.recordId),
          ...withMedia(ctx),
          timestamp: ts(),
        });
      });

      // upload:complete — file is in storage, all trusted metadata is final
      runtime.hooks["upload:complete"].tap("cloud-reporter", async (ctx: PipelineContext) => {
        lastSeen.delete(ctx.recordId);
        const file = snapshot(ctx, opts.storageProvider);
        if (!file.sha256) return; // no hash — can't dedup, skip
        push({
          event: "file.uploaded",
          fileId: ctx.recordId,
          ...file,
          ...withMedia(ctx),
          timestamp: ts(),
        });
      });
    },
  };

  return reporter;
}
