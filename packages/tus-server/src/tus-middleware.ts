import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Server, type DataStore, type ServerOptions, type Upload } from "@tus/server";
import type { StorageAdapter } from "@better-media/core";
import type { BetterMediaRuntime, MediaMetadata, MediaResult } from "@better-media/framework";

type TusRequest = Parameters<NonNullable<ServerOptions["onIncomingRequest"]>>[0];

/** What every hook gets: the web Request tus hands us, plus the Node request when there is one. */
export interface TusRequestContext {
  /** The request as tus sees it (a web `Request`). */
  request: TusRequest;
  /**
   * The underlying Node request when served through `handle()` / Express, e.g. to read
   * `req.user` set by your auth middleware. Undefined under `handleWeb()`.
   */
  nodeRequest?: IncomingMessage;
}

export interface TusUploadContext extends TusRequestContext {
  /** The tus upload: `id` (the storage key), `size`, `offset` and client `metadata`. */
  upload: Upload;
}

/** Body of the response to the final PATCH, also sent as the `Better-Media-Id` header. */
export interface TusCompleteResponse {
  id: string;
  key: string;
}

export interface TusMiddlewareOptions {
  /**
   * Where tus writes chunks: a `@tus/*` datastore pointed at the same bucket or directory as
   * your Better Media storage adapter, so a finished upload is already where `storage` reads it.
   * For example `new S3Store(...)` on the S3 adapter's bucket, or `new FileStore({ directory })`
   * with the filesystem adapter's `baseDir`.
   */
  datastore: DataStore;
  /**
   * Your Better Media storage adapter. When set, a finished upload is checked with
   * `storage.exists(key)` before `complete()` runs, and a miss fails with 500. This catches a
   * datastore that writes somewhere the adapter doesn't read, which would otherwise create a
   * record that points at nothing.
   */
  storage?: Pick<StorageAdapter, "exists">;
  /** URL path the endpoint is served at. Defaults to `/files`. */
  path?: string;
  /** Largest upload accepted, in bytes. tus rejects bigger uploads before any bytes are sent. */
  maxSize?: number;
  /**
   * Storage key for a new upload. Defaults to a random UUID plus the extension of the client's
   * `filename` metadata. Keys may contain `/`.
   */
  key?: (
    ctx: TusRequestContext & { metadata: Record<string, string | null> }
  ) => string | Promise<string>;
  /**
   * Runs before every tus request (create, resume, PATCH, HEAD, DELETE). Throw to reject it,
   * ideally with `tusError(401, "...")`. `uploadId` is the storage key, or empty on create.
   */
  authorize?: (ctx: TusRequestContext & { uploadId: string }) => void | Promise<void>;
  /**
   * Extra metadata passed to `media.upload.complete()`, such as `ownerId` or `context`. Merged
   * over `filename`, `mimeType` and `size`, which come from the upload.
   */
  metadata?: (ctx: TusUploadContext) => MediaMetadata | Promise<MediaMetadata>;
  /** Called after `media.upload.complete()` succeeds. */
  onComplete?: (result: MediaResult, ctx: TusUploadContext) => void | Promise<void>;
  /** Any other `@tus/server` option, e.g. `allowedOrigins` or `relativeLocation`. */
  server?: Partial<Omit<ServerOptions, "path" | "datastore">>;
}

/** Node / Express handler, with the tus server and a web-standard handler attached. */
export type TusMiddleware = ((
  req: IncomingMessage,
  res: ServerResponse,
  next?: (err?: unknown) => void
) => Promise<void>) & {
  /** The underlying `@tus/server` instance, e.g. for `server.on(EVENTS.POST_CREATE, ...)`. */
  server: Server;
  /** For runtimes with web `Request`/`Response` (Next.js route handlers, Hono, Bun). */
  handleWeb: (req: Request) => Promise<Response>;
};

type TusErrorShape = { status_code: number; body: string };

/** An error tus turns into an HTTP response with this status and message. */
export function tusError(status: number, message: string): TusErrorShape {
  return { status_code: status, body: message };
}

const ID_HEADER = "Better-Media-Id";

function nodeRequestOf(request: TusRequest): IncomingMessage | undefined {
  const runtime = (request as { runtime?: { node?: { req?: IncomingMessage } } }).runtime;
  return runtime?.node?.req;
}

function defaultKey(metadata: Record<string, string | null>): string {
  const ext = path.extname(metadata.filename ?? "").toLowerCase();
  return `${randomUUID()}${/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ""}`;
}

/** Maps errors from `media.upload.complete()` to the status the client sees. */
function toTusError(err: unknown): TusErrorShape {
  const e = err as { name?: string; message?: string; quota?: string };
  const message = e?.message ?? "Upload failed";
  if (e?.name === "ValidationError") return tusError(422, message);
  if (e?.name === "QuotaExceededError") {
    return tusError(e.quota === "maxFilesPerMinute" ? 429 : 413, message);
  }
  return tusError(500, message);
}

/**
 * Resumable uploads for Better Media over the tus protocol. Chunks go straight to your storage
 * through the tus `datastore`; when the last one arrives the upload runs through
 * `media.upload.complete()`: plugins, limits, events and the database record, as with a
 * presigned upload.
 */
export function createTusMiddleware(
  media: Pick<BetterMediaRuntime, "upload">,
  options: TusMiddlewareOptions
): TusMiddleware {
  const { datastore, server: serverOptions = {} } = options;

  const server = new Server({
    ...serverOptions,
    path: options.path ?? "/files",
    datastore,
    maxSize: options.maxSize ?? serverOptions.maxSize,
    exposedHeaders: [...(serverOptions.exposedHeaders ?? []), ID_HEADER],

    // Keys may contain "/", which can't sit in one URL segment: encode them as base64url.
    namingFunction: async (request, metadata = {}) => {
      const ctx = { request, nodeRequest: nodeRequestOf(request), metadata };
      const key = options.key ? await options.key(ctx) : defaultKey(metadata);
      if (!key || key.startsWith("/") || key.split("/").includes("..")) {
        throw tusError(400, `Invalid storage key "${key}"`);
      }
      return key;
    },
    generateUrl: (_request, { proto, host, path: urlPath, id }) =>
      `${proto}://${host}${urlPath}/${Buffer.from(id, "utf8").toString("base64url")}`,
    getFileIdFromRequest: (_request, lastPath) =>
      lastPath ? Buffer.from(lastPath, "base64url").toString("utf8") : undefined,

    onIncomingRequest: async (request, uploadId) => {
      await serverOptions.onIncomingRequest?.(request, uploadId);
      await options.authorize?.({ request, nodeRequest: nodeRequestOf(request), uploadId });
    },

    onUploadFinish: async (request, upload) => {
      const ctx: TusUploadContext = { request, nodeRequest: nodeRequestOf(request), upload };
      const clientMetadata = upload.metadata ?? {};
      const metadata: MediaMetadata = {
        ...(clientMetadata.filename ? { filename: clientMetadata.filename } : {}),
        ...(clientMetadata.filetype ? { mimeType: clientMetadata.filetype } : {}),
        ...(upload.size != null ? { size: upload.size } : {}),
        ...(options.metadata ? await options.metadata(ctx) : {}),
      };

      if (options.storage && !(await options.storage.exists(upload.id))) {
        throw tusError(
          500,
          `Upload finished but storage has no file at "${upload.id}". Point the tus datastore ` +
            "at the same bucket or directory as the storage adapter."
        );
      }

      let result: MediaResult;
      try {
        result = await media.upload.complete(upload.id, metadata);
      } catch (err) {
        throw toTusError(err);
      }
      await options.onComplete?.(result, ctx);

      const body: TusCompleteResponse = { id: result.id, key: result.key };
      return {
        status_code: 200,
        headers: { [ID_HEADER]: result.id },
        body: JSON.stringify(body),
      };
    },
  });

  const middleware = (async (req, res, next) => {
    try {
      await server.handle(req, res);
    } catch (err) {
      if (next) next(err);
      else throw err;
    }
  }) as TusMiddleware;
  middleware.server = server;
  middleware.handleWeb = (req) => server.handleWeb(req);
  return middleware;
}
