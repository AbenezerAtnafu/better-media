/** The hosted better-media API. */
export const DEFAULT_API_URL = "https://api.better-media.dev";

/**
 * The better-media API base URL, without a trailing slash: BETTER_MEDIA_API_URL
 * when it is set (self-hosted API), otherwise the hosted API. Read when called,
 * so env files loaded after import still count.
 */
export function defaultApiUrl(): string {
  const fromEnv =
    typeof process !== "undefined" ? process.env?.BETTER_MEDIA_API_URL?.trim() : undefined;
  return (fromEnv || DEFAULT_API_URL).replace(/\/+$/, "");
}
