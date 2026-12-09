import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { StorageAdapter } from "@better-media/core";
import { defaultApiUrl } from "./api-url";

/**
 * Preview handler: lets the better-media dashboard show your originals
 * without better-media ever receiving them.
 *
 * The dashboard opens `<your preview URL>?token=…`. The token is a 5-minute
 * EdDSA JWT signed by better-media for one object in your project. This
 * handler checks it against better-media's public key and your project (both
 * learned from your API key), then redirects to a short-lived signed URL
 * from your storage. Adapters without signed URLs (filesystem, memory) are
 * streamed through the handler instead.
 */

export interface PreviewHandlerOptions {
  /** The same API key the reporter uses. Ties tokens to your project. */
  apiKey: string;
  /** Your storage adapter (the one passed to createBetterMedia). */
  storage: Required<Pick<StorageAdapter, "getStream">> &
    Partial<Pick<StorageAdapter, "getUrl" | "getSize">>;
  /** better-media API base URL. Defaults to BETTER_MEDIA_API_URL, else https://api.better-media.dev */
  apiUrl?: string;
  /** Lifetime of the signed storage URL, in seconds. Default 300. */
  urlExpiresIn?: number;
}

export type PreviewHandler = {
  /** Connect / Express middleware: `app.use("/bm/preview", handler)`. */
  (
    req: IncomingMessage & { originalUrl?: string },
    res: ServerResponse,
    next?: (err?: unknown) => void
  ): Promise<void>;
  /** Fetch-style handler for Next.js route handlers, Hono, Bun, Deno, workers. */
  fetch(request: Request): Promise<Response>;
};

interface Claims {
  pid: string;
  key?: string;
  loc?: string;
  mt?: string;
  mode?: "file" | "text";
  test?: boolean;
  iat: number;
  exp: number;
}

interface Jwk {
  kid: string;
  kty: string;
  crv: string;
  x: string;
}

const CONFIG_TTL_MS = 10 * 60_000;
/** Don't refetch keys more often than this when a token names an unknown key. */
const REFRESH_COOLDOWN_MS = 30_000;
const CLOCK_SKEW_SEC = 30;
export const TEXT_PREVIEW_BYTES = 64 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Expose-Headers": "X-Preview-Truncated",
  "Access-Control-Max-Age": "600",
};
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...NO_STORE },
  });

function b64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(s, "base64url"));
}

/** Reads up to `limit` bytes from a stream, then cancels it. */
async function readPrefix(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    if (size >= limit) truncated = true;
  } finally {
    await reader.cancel().catch(() => {});
  }
  // A file of exactly `limit` bytes counts as truncated: telling them apart would mean reading on.
  return { buf: Buffer.concat(chunks).subarray(0, limit), truncated };
}

export function createPreviewHandler(opts: PreviewHandlerOptions): PreviewHandler {
  const apiUrl = (opts.apiUrl ?? defaultApiUrl()).replace(/\/+$/, "");
  const expiresIn = opts.urlExpiresIn ?? 300;

  type Config = { projectId: string; keys: Map<string, CryptoKey>; at: number };
  let config: Config | null = null;
  let loading: Promise<Config> | null = null;
  let lastRefresh = 0;

  async function loadConfig(): Promise<Config> {
    const res = await fetch(`${apiUrl}/v1/preview/config`, {
      headers: { Authorization: `Bearer ${opts.apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`better-media preview config: HTTP ${res.status}`);
    const body = (await res.json()) as { projectId: string; keys: Jwk[] };
    const keys = new Map<string, CryptoKey>();
    for (const k of body.keys) {
      if (k.kty !== "OKP" || k.crv !== "Ed25519") continue;
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: k.kty, crv: k.crv, x: k.x },
        { name: "Ed25519" },
        false,
        ["verify"]
      );
      keys.set(k.kid, key);
    }
    lastRefresh = Date.now();
    return { projectId: body.projectId, keys, at: Date.now() };
  }

  async function getConfig(force = false) {
    if (config && !force && Date.now() - config.at < CONFIG_TTL_MS) return config;
    loading ??= loadConfig().finally(() => {
      loading = null;
    });
    config = await loading;
    return config;
  }

  async function verifyToken(token: string): Promise<Claims | string> {
    const [h, p, s] = token.split(".");
    if (!h || !p || !s) return "Malformed token";
    let header: { alg?: string; kid?: string };
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString());
    } catch {
      return "Malformed token";
    }
    if (header.alg !== "EdDSA" || !header.kid) return "Unsupported token";

    let cfg = await getConfig();
    let key = cfg.keys.get(header.kid);
    if (!key && Date.now() - lastRefresh > REFRESH_COOLDOWN_MS) {
      // better-media may have rotated its key.
      cfg = await getConfig(true);
      key = cfg.keys.get(header.kid);
    }
    if (!key) return "Unknown signing key";

    const ok = await crypto.subtle.verify(
      "Ed25519",
      key,
      b64urlBytes(s),
      new TextEncoder().encode(`${h}.${p}`)
    );
    if (!ok) return "Bad signature";

    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Claims;
    const now = Date.now() / 1000;
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SEC < now) return "Expired token";
    if (claims.pid !== cfg.projectId) return "Token is for another project";
    return claims;
  }

  async function handle(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(405, { error: "Method not allowed" });

    const token = new URL(request.url).searchParams.get("token");
    if (!token) return json(400, { error: "Missing token" });

    let claims: Claims | string;
    try {
      claims = await verifyToken(token);
    } catch (err) {
      return json(502, {
        error: err instanceof Error ? err.message : "Couldn't reach better-media",
      });
    }
    if (typeof claims === "string") return json(403, { error: claims });

    if (claims.test) return json(200, { ok: true, projectId: claims.pid });
    if (!claims.key) return json(400, { error: "Token names no file" });

    if (claims.mode === "text") {
      const stream = await opts.storage.getStream(claims.key);
      if (!stream) return json(404, { error: "Not found" });
      const { buf, truncated } = await readPrefix(stream, TEXT_PREVIEW_BYTES);
      return new Response(new Uint8Array(buf), {
        headers: {
          // Always plain text: the dashboard parses it, the browser never renders it.
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "X-Preview-Truncated": truncated ? "1" : "0",
          ...CORS,
          ...NO_STORE,
        },
      });
    }

    if (opts.storage.getUrl) {
      const url = await opts.storage.getUrl(claims.key, { expiresIn });
      if (/^https?:\/\//.test(url)) {
        return new Response(null, { status: 302, headers: { Location: url, ...NO_STORE } });
      }
    }

    // No signed URLs (filesystem, memory): stream it ourselves.
    const stream = await opts.storage.getStream(claims.key);
    if (!stream) return json(404, { error: "Not found" });
    const size = await opts.storage.getSize?.(claims.key);
    return new Response(request.method === "HEAD" ? null : stream, {
      headers: {
        "Content-Type": claims.mt || "application/octet-stream",
        ...(size != null ? { "Content-Length": String(size) } : {}),
        // Served from your origin: never let it run as a page of your app.
        "Content-Security-Policy":
          "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
        ...NO_STORE,
      },
    });
  }

  const middleware = (async (req, res, next) => {
    try {
      const host = req.headers.host ?? "localhost";
      const url = new URL(req.originalUrl ?? req.url ?? "/", `http://${host}`);
      // The token is the only input; request headers aren't needed.
      const response = await handle(new Request(url, { method: req.method ?? "GET" }));
      res.statusCode = response.status;
      response.headers.forEach((v, k) => res.setHeader(k, v));
      if (!response.body) {
        res.end();
        return;
      }
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream).pipe(res);
    } catch (err) {
      if (next) next(err);
      else {
        res.statusCode = 500;
        res.end();
      }
    }
  }) as PreviewHandler;
  middleware.fetch = handle;
  return middleware;
}
