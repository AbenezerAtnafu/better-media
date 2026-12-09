import { Readable } from "node:stream";
import type {
  ListOptions,
  ListResult,
  StorageAdapter,
  StoragePutOptions,
} from "@better-media/core";

/**
 * In-memory storage adapter for development/testing.
 * Data is lost when the process exits.
 */
export function memoryStorage(): StorageAdapter {
  const store = new Map<string, Buffer>();
  const modified = new Map<string, Date>();

  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: Buffer, _options?: StoragePutOptions) {
      store.set(key, value);
      modified.set(key, new Date());
    },
    async delete(key: string) {
      store.delete(key);
      modified.delete(key);
    },
    async getSize(key: string) {
      const buf = store.get(key);
      return buf != null ? buf.length : null;
    },
    async getStream(key: string) {
      const buf = store.get(key);
      if (buf == null) return null;
      return Readable.from(buf) as unknown as ReadableStream<Uint8Array>;
    },
    async exists(key: string) {
      return store.has(key);
    },
    /** Keys in sorted order; the continuation token is the last key returned. */
    async list(prefix: string, options?: ListOptions): Promise<ListResult> {
      const after = options?.continuationToken;
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix) && (after === undefined || k > after))
        .sort();
      const limit = options?.limit ?? 1000;
      const page = keys.slice(0, limit);
      return {
        items: page.map((key) => ({
          key,
          size: store.get(key)!.length,
          lastModified: modified.get(key),
        })),
        nextToken: keys.length > limit ? page[page.length - 1] : undefined,
      };
    },
    async clear() {
      store.clear();
      modified.clear();
    },
  };
}
