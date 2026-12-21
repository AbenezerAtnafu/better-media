import type { GetUrlOptions, StorageAdapter } from "@better-media/core";

/** Serve read URLs from a CDN (CloudFront, Cloudflare, Fastly…) instead of the storage bucket. */
export interface CdnConfig {
  /** CDN origin, e.g. `https://cdn.example.com` or `https://cdn.example.com/media`. */
  baseUrl: string;
  /**
   * Map a storage key to the path served by the CDN, e.g. to drop a prefix the CDN origin
   * already points at: `(key) => key.replace(/^uploads\//, "")`. Defaults to the key itself.
   */
  rewriteKey?: (key: string) => string;
}

export interface ReadUrlOptions extends GetUrlOptions {
  /**
   * Skip the CDN for this call and ask the storage adapter (e.g. for a presigned S3 URL to
   * a private object). Defaults to false.
   */
  bypassCdn?: boolean;
}

/** Normalizes and checks `cdn.baseUrl`; throws on a URL that isn't http(s). */
export function validateCdnConfig(cdn: CdnConfig): CdnConfig {
  let url: URL;
  try {
    url = new URL(cdn.baseUrl);
  } catch {
    throw new Error(`cdn.baseUrl is not a valid URL: "${cdn.baseUrl}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`cdn.baseUrl must be an http(s) URL, got "${cdn.baseUrl}"`);
  }
  if (url.search || url.hash) {
    throw new Error(`cdn.baseUrl must not have a query string or hash: "${cdn.baseUrl}"`);
  }
  return { ...cdn, baseUrl: url.href.replace(/\/+$/, "") };
}

/** `https://cdn.example.com/<key>`, with each path segment URL-encoded. */
export function cdnUrl(cdn: CdnConfig, key: string): string {
  const path = (cdn.rewriteKey ? cdn.rewriteKey(key) : key).replace(/^\/+/, "");
  return `${cdn.baseUrl}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Resolves a read URL for a storage key: the CDN URL when a CDN is configured (no presigning;
 * the CDN controls access), else the adapter's `getUrl()`. Returns null when neither applies.
 */
export async function resolveReadUrl(
  storage: StorageAdapter,
  cdn: CdnConfig | undefined,
  key: string,
  options: ReadUrlOptions = {}
): Promise<string | null> {
  const { bypassCdn, ...urlOptions } = options;
  if (cdn && !bypassCdn) return cdnUrl(cdn, key);
  if (typeof storage.getUrl !== "function") return null;
  return storage.getUrl(key, Object.keys(urlOptions).length ? urlOptions : undefined);
}
