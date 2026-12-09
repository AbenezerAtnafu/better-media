import fs from "node:fs/promises";
import { createReadStream, type Dirent } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type {
  ListOptions,
  ListResult,
  StorageAdapter,
  StorageObject,
  StoragePutOptions,
} from "@better-media/core";

export interface FilesystemStorageConfig {
  /** Base directory where all files are stored. Keys are resolved relative to this path. */
  baseDir: string;
}

/**
 * Resolve a storage key to a safe filesystem path inside baseDir.
 * Prevents directory traversal (e.g. "../../etc/passwd").
 */
function resolveSafePath(baseDir: string, key: string): string {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, key);
  const relative = path.relative(base, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Storage key resolves outside base directory: ${key}`);
  }
  return resolved;
}

/**
 * Filesystem storage adapter for development or single-node deployments.
 * Stores files on disk under a configurable base directory.
 *
 * Works well with Multer in Express/NestJS - Multer saves to disk, then you
 * can read the file and put it into this storage using the desired key.
 */
export class FileSystemStorageAdapter implements StorageAdapter {
  private readonly baseDir: string;

  constructor(config: FilesystemStorageConfig) {
    this.baseDir = path.resolve(config.baseDir);
  }

  async get(key: string): Promise<Buffer | null> {
    const filePath = resolveSafePath(this.baseDir, key);
    try {
      return await fs.readFile(filePath);
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async put(key: string, value: Buffer, _options?: StoragePutOptions): Promise<void> {
    const filePath = resolveSafePath(this.baseDir, key);
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(filePath, value);
  }

  async delete(key: string): Promise<void> {
    const filePath = resolveSafePath(this.baseDir, key);
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    const filePath = resolveSafePath(this.baseDir, key);
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async getSize(key: string): Promise<number | null> {
    const filePath = resolveSafePath(this.baseDir, key);
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile() ? stat.size : null;
    } catch {
      return null;
    }
  }

  async getStream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const filePath = resolveSafePath(this.baseDir, key);
    try {
      await fs.access(filePath);
    } catch {
      return null;
    }
    const nodeStream = createReadStream(filePath);
    return Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  }

  /**
   * List files whose key starts with `prefix`, in sorted key order. Keys use "/" on every
   * platform. The continuation token is the last key returned.
   */
  async list(prefix: string, options?: ListOptions): Promise<ListResult> {
    // Only walk the deepest folder the prefix names.
    const folder = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
    const root = resolveSafePath(this.baseDir, folder);
    const after = options?.continuationToken;

    const keys: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (isNotFoundError(err)) return;
        throw err;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const key = path.relative(this.baseDir, full).split(path.sep).join("/");
          if (key.startsWith(prefix) && (after === undefined || key > after)) keys.push(key);
        }
      }
    };
    await walk(root);

    keys.sort();
    const limit = options?.limit ?? 1000;
    const page = keys.slice(0, limit);
    const items: StorageObject[] = await Promise.all(
      page.map(async (key) => {
        const stat = await fs.stat(path.join(this.baseDir, ...key.split("/")));
        return { key, size: stat.size, lastModified: stat.mtime };
      })
    );
    return {
      items,
      nextToken: keys.length > limit ? page[page.length - 1] : undefined,
    };
  }
}

function isNotFoundError(err: unknown): boolean {
  // Checked by code, not `instanceof Error`: errors from another realm (e.g. jest) fail that.
  return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
