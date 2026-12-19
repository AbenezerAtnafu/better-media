import path from "node:path";
import type { StorageAdapter } from "@better-media/core";
import { STREAMING_CONTENT_TYPES } from "../runtime/upload";

export interface AudioStreamingProxyOptions {
  storage: StorageAdapter;
  /** Throw to reject the request with 403. */
  authenticate?: (req: unknown, context: { recordId: string; storageKey: string }) => Promise<void>;
  cacheControl?: { playlist?: string; segment?: string };
  /** CORS origin to allow. Default: "*". */
  corsOrigin?: string;
  /** Storage key prefix used at transcode time. Default: "audio". */
  derivativePrefix?: string;
}

export interface AudioProxyHandleOptions {
  recordId: string;
  /** Path within the record, e.g. "hls/master.m3u8" or "progressive/high.aac". */
  filePath: string;
  /** Original request object — passed through to authenticate if provided. */
  req?: unknown;
  /** HTTP method. Default: "GET". HEAD returns headers only (no body). */
  method?: string;
  /** The request's Range header, e.g. "bytes=0-". Needed for seeking in progressive files. */
  range?: string | null;
}

export interface AudioStreamingProxy {
  handle(options: AudioProxyHandleOptions): Promise<Response>;
}

const PLAYLIST_EXTS = new Set([".m3u8", ".mpd"]);
const DEFAULT_CACHE_PLAYLIST = "no-cache, no-store";
const DEFAULT_CACHE_SEGMENT = "public, max-age=31536000, immutable";

/** Parse a single-range "bytes=start-end" header against a known size. */
function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start: number;
  let end: number;
  if (match[1] === "") {
    // Suffix range: last N bytes.
    const n = Number(match[2]);
    if (n === 0) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start > end || start >= size) return null;
  return { start, end };
}

/**
 * Framework-agnostic handler that serves transcoded audio from storage,
 * with optional per-request auth and byte-range support.
 */
export function createAudioStreamingProxy(
  options: AudioStreamingProxyOptions
): AudioStreamingProxy {
  const {
    storage,
    authenticate,
    cacheControl,
    corsOrigin = "*",
    derivativePrefix = "audio",
  } = options;
  const playlistCache = cacheControl?.playlist ?? DEFAULT_CACHE_PLAYLIST;
  const segmentCache = cacheControl?.segment ?? DEFAULT_CACHE_SEGMENT;

  return {
    async handle({ recordId, filePath, req, method = "GET", range }): Promise<Response> {
      if (filePath.includes("..") || recordId.includes("..") || recordId.includes("/")) {
        return new Response("Bad Request", { status: 400 });
      }

      const storageKey = `${derivativePrefix}/${recordId}/${filePath}`;

      if (authenticate) {
        try {
          await authenticate(req, { recordId, storageKey });
        } catch {
          return new Response("Forbidden", { status: 403 });
        }
      }

      if (!(await storage.exists(storageKey))) {
        return new Response("Not Found", { status: 404 });
      }

      const ext = path.extname(filePath).toLowerCase();
      const isPlaylist = PLAYLIST_EXTS.has(ext);
      const headers = new Headers({
        "Content-Type": STREAMING_CONTENT_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": isPlaylist ? playlistCache : segmentCache,
        "Access-Control-Allow-Origin": corsOrigin,
        "Access-Control-Allow-Methods": "GET, HEAD",
        "Access-Control-Allow-Headers": "Range",
        "Access-Control-Expose-Headers":
          "Content-Length, Content-Type, Content-Range, Accept-Ranges",
      });
      if (!isPlaylist) headers.set("Accept-Ranges", "bytes");

      const head = method.toUpperCase() === "HEAD";

      // Byte ranges: buffer and slice (the storage interface has no ranged read).
      if (range && !isPlaylist) {
        const buffer = await storage.get(storageKey);
        if (buffer == null) return new Response("Not Found", { status: 404 });
        const r = parseRange(range, buffer.length);
        if (!r) {
          headers.set("Content-Range", `bytes */${buffer.length}`);
          return new Response(null, { status: 416, headers });
        }
        headers.set("Content-Range", `bytes ${r.start}-${r.end}/${buffer.length}`);
        headers.set("Content-Length", String(r.end - r.start + 1));
        const body = head ? null : new Uint8Array(buffer.subarray(r.start, r.end + 1));
        return new Response(body, { status: 206, headers });
      }

      if (head) return new Response(null, { status: 200, headers });

      if (storage.getStream) {
        const stream = await storage.getStream(storageKey);
        if (stream == null) return new Response("Not Found", { status: 404 });
        return new Response(stream, { status: 200, headers });
      }

      const buffer = await storage.get(storageKey);
      if (buffer == null) return new Response("Not Found", { status: 404 });
      headers.set("Content-Length", String(buffer.length));
      return new Response(new Uint8Array(buffer), { status: 200, headers });
    },
  };
}
