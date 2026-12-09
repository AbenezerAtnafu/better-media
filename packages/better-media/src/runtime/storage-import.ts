import path from "node:path";
import { createHash } from "node:crypto";
import {
  EXTENSION_TO_MIME_MAP,
  type DatabaseAdapter,
  type StorageAdapter,
  type StorageObject,
} from "@better-media/core";
import type {
  ImportFileResult,
  ImportFromStorageOptions,
  ImportProgress,
  ImportRecordFields,
  ImportReport,
} from "./runtime.interface";

/** Default `derivativePrefix` of each first-party plugin that writes derived files. */
export const DEFAULT_DERIVATIVE_PREFIXES = ["versions", "processing", "streaming", "audio"];

const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_CONCURRENCY = 3;
/** Keys per `IN (...)` lookup, to stay well under database parameter limits. */
const LOOKUP_CHUNK = 500;
/** Records per multi-row insert. */
const INSERT_CHUNK = 500;
const DEFAULT_RETRIES = 3;
const RETRY_BASE_MS = 250;

export type ImportDeps = {
  storage: StorageAdapter;
  database: DatabaseAdapter;
  /** Run the plugin pipeline for a record that already exists. */
  process: (
    recordId: string,
    key: string,
    metadata: Record<string, unknown>,
    context: Record<string, unknown>
  ) => Promise<void>;
};

/** What is already recorded for a storage key. */
type Known =
  | { kind: "media"; id: string; metadata: Record<string, unknown> }
  | { kind: "version"; mediaId?: string };

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`import.fromStorage: ${name} must be a positive integer, got ${value}`);
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Run `fn` over `items`, at most `concurrency` at a time. */
async function pool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return asObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function findMany(
  database: DatabaseAdapter,
  model: string,
  field: string,
  values: string[],
  select: string[]
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (const part of chunk(values, LOOKUP_CHUNK)) {
    rows.push(
      ...(await database.findMany<Record<string, unknown>>({
        model,
        where: [{ field, operator: "in", value: part }],
        select,
        withDeleted: true,
      }))
    );
  }
  return rows;
}

/** Media records and versions that already use one of `keys`. */
async function knownKeys(database: DatabaseAdapter, keys: string[]): Promise<Map<string, Known>> {
  const [media, versions] = await Promise.all([
    findMany(database, "media", "storageKey", keys, ["id", "storageKey", "metadata"]),
    findMany(database, "media_versions", "storageKey", keys, ["storageKey", "mediaId"]),
  ]);
  const known = new Map<string, Known>();
  for (const v of versions) {
    known.set(String(v.storageKey), {
      kind: "version",
      mediaId: typeof v.mediaId === "string" ? v.mediaId : undefined,
    });
  }
  // A media record wins over a version with the same key.
  for (const m of media) {
    known.set(String(m.storageKey), {
      kind: "media",
      id: String(m.id),
      metadata: asObject(m.metadata),
    });
  }
  return known;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The record ID a derived file belongs to, if its key looks like `<prefix>/<recordId>/...`
 * with one of the given prefixes. Record IDs are UUIDs (and a uuid column on Postgres rejects
 * anything else in the lookup), so other folder names are never treated as an owner.
 */
function derivativeOwner(key: string, prefixes: Set<string>): string | undefined {
  const parts = key.split("/");
  if (parts.length < 3 || !prefixes.has(parts[0]!) || !UUID.test(parts[1]!)) return undefined;
  return parts[1];
}

/**
 * Run `fn`, retrying failures (a dropped connection, a storage timeout, ...) with exponential
 * backoff. Gives up early if the import is being stopped.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  retries: number,
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || signal?.aborted) throw err;
      await new Promise((r) => setTimeout(r, RETRY_BASE_MS * 2 ** attempt));
    }
  }
}

type IndexAware = {
  __getMetadata?: () => Promise<{ name: string; indexes?: { columns: string[] }[] }[]>;
};

/**
 * Tables whose storage key lookups have no index, when the adapter can tell. Without one,
 * every page scans the whole table.
 */
export async function tablesMissingKeyIndex(database: DatabaseAdapter): Promise<string[]> {
  const getMetadata = (database as unknown as IndexAware).__getMetadata;
  if (typeof getMetadata !== "function") return [];
  try {
    const tables = await getMetadata.call(database);
    return ["media", "media_versions"].filter((name) => {
      const table = tables.find((t) => t.name === name);
      return table?.indexes && !table.indexes.some((i) => i.columns[0] === "storageKey");
    });
  } catch {
    return [];
  }
}

/**
 * The ID an imported file gets unless `map` sets one: a UUID derived from the storage key.
 * Two imports of the same key at once then collide on the primary key instead of creating two
 * records.
 */
export function importRecordId(key: string): string {
  const b = createHash("sha256").update(`better-media:import:${key}`).digest();
  b[6] = (b[6]! & 0x0f) | 0x50; // version 5 (name-based)
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = b.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function mimeFromExtension(extension: string): string | undefined {
  return extension ? EXTENSION_TO_MIME_MAP[extension]?.[0] : undefined;
}

function withoutUndefined(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
}

function importInfo(object: StorageObject, now: Date): Record<string, unknown> {
  return withoutUndefined({
    source: "storage",
    importedAt: now.toISOString(),
    etag: object.etag,
    lastModified: object.lastModified?.toISOString(),
  });
}

export function buildImportRecord(
  object: StorageObject,
  fields: ImportRecordFields,
  now: Date,
  status: string
): Record<string, unknown> {
  const filename = fields.filename ?? path.posix.basename(object.key);
  const extension = path.posix.extname(filename).toLowerCase();
  return withoutUndefined({
    id: fields.id ?? importRecordId(object.key),
    ownerId: fields.ownerId,
    filename,
    extension: extension || undefined,
    mimeType: fields.mimeType ?? object.contentType ?? mimeFromExtension(extension),
    size: object.size,
    storageKey: object.key,
    status,
    visibility: fields.visibility,
    metadata: { ...(fields.metadata ?? {}), import: importInfo(object, now) },
    createdAt: fields.createdAt ?? object.lastModified ?? now,
    updatedAt: now,
  });
}

/**
 * The update `force` applies to a record that already exists: refresh what storage knows (size)
 * and what `map` returned, keep everything else (ID, name from the original upload, ...). The
 * status only changes when the plugins run again (`status` given).
 */
function buildReplaceUpdate(
  object: StorageObject,
  fields: ImportRecordFields,
  existingMetadata: Record<string, unknown>,
  now: Date,
  status: string | undefined
): Record<string, unknown> {
  const extension = fields.filename
    ? path.posix.extname(fields.filename).toLowerCase() || undefined
    : undefined;
  return withoutUndefined({
    ownerId: fields.ownerId,
    filename: fields.filename,
    extension,
    mimeType: fields.mimeType,
    visibility: fields.visibility,
    createdAt: fields.createdAt,
    size: object.size,
    status,
    metadata: {
      ...existingMetadata,
      ...(fields.metadata ?? {}),
      import: importInfo(object, now),
    },
    updatedAt: now,
  });
}

/** How an existing record got there: an earlier import, or a normal upload. */
function origin(
  metadata: Record<string, unknown>
): Pick<ImportFileResult, "previously" | "importedAt"> {
  const info = asObject(metadata.import);
  return typeof info.importedAt === "string"
    ? { previously: "import", importedAt: info.importedAt }
    : { previously: "upload" };
}

function existingResult(
  key: string,
  id: string,
  metadata: Record<string, unknown>
): ImportFileResult {
  return { key, status: "existing", recordId: id, ...origin(metadata) };
}

/**
 * Create a media record for every stored object that has none. See
 * `BetterMediaRuntime.import.fromStorage`.
 */
export async function importFromStorage(
  deps: ImportDeps,
  options: ImportFromStorageOptions = {}
): Promise<ImportReport> {
  const { storage, database } = deps;
  const list = storage.list;
  if (typeof list !== "function") {
    throw new Error(
      "import.fromStorage needs a storage adapter that can list objects (list()). " +
        "The S3, GCS, filesystem and memory adapters support it."
    );
  }

  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  assertPositiveInt("pageSize", pageSize);
  assertPositiveInt("concurrency", concurrency);

  const retries = options.retries ?? DEFAULT_RETRIES;
  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError(`import.fromStorage: retries must be 0 or more, got ${retries}`);
  }
  const retry = <T>(fn: () => Promise<T>) => withRetry(fn, retries, options.signal);
  const warn =
    options.onWarning ?? ((message: string) => console.warn(`[better-media] ${message}`));

  const unindexed = await tablesMissingKeyIndex(database);
  if (unindexed.length > 0) {
    warn(
      `No index on storage_key in ${unindexed.join(" and ")}: every page scans the whole table, ` +
        "which gets slow with many files. Run `media migrate` (or `media generate`) to add it."
    );
  }

  const createMany = database.createMany;
  const prefixes = new Set(options.derivativePrefixes ?? DEFAULT_DERIVATIVE_PREFIXES);
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const status = options.process ? "PROCESSING" : "PENDING_VERIFICATION";
  const report: ImportReport = {
    scanned: 0,
    imported: 0,
    replaced: 0,
    existing: 0,
    derivatives: 0,
    excluded: 0,
    failed: [],
    dryRun,
  };

  const record = (result: ImportFileResult) => {
    switch (result.status) {
      case "new":
        report.imported++;
        break;
      case "replaced":
        report.replaced++;
        break;
      case "existing":
        report.existing++;
        break;
      case "derivative":
        report.derivatives++;
        break;
      case "excluded":
        report.excluded++;
        break;
      case "failed":
        report.failed.push({ key: result.key, error: result.error! });
        break;
    }
    try {
      options.onFile?.(result);
    } catch (err) {
      console.warn("import.fromStorage: onFile handler threw:", err);
    }
  };

  const runPipeline = (id: string, key: string, data: Record<string, unknown>) =>
    deps.process(
      id,
      key,
      { originalName: data.filename, mimeType: data.mimeType, size: data.size },
      asObject(data.metadata)
    );

  /** New records waiting for this page's multi-row insert. */
  let batch: Record<string, unknown>[] = [];

  /** Create one record, reporting it as already there if another import just created it. */
  const createOne = async (data: Record<string, unknown>): Promise<ImportFileResult> => {
    const key = String(data.storageKey);
    try {
      await database.create({ model: "media", data });
    } catch (err) {
      // Another import may have just created it (same derived ID): report what is there.
      const there = await database
        .findOne<Record<string, unknown>>({
          model: "media",
          where: [{ field: "storageKey", value: key }],
        })
        .catch(() => null);
      if (there) return existingResult(key, String(there.id), asObject(there.metadata));
      return { key, status: "failed", error: toError(err) };
    }
    return { key, status: "new", recordId: String(data.id) };
  };

  /** Insert the page's new records in as few statements as possible. */
  const flushBatch = async () => {
    const pending = batch;
    batch = [];
    for (const part of chunk(pending, INSERT_CHUNK)) {
      let inserted: Set<string>;
      try {
        const ids = await retry(() =>
          createMany!.call(database, { model: "media", data: part, ignoreConflicts: true })
        );
        inserted = new Set(ids.map(String));
      } catch {
        // The batch failed as a whole (a bad value, ...): find which file, one by one.
        for (const data of part) record(await createOne(data));
        continue;
      }
      const conflicted = part.filter((d) => !inserted.has(String(d.id)));
      const there = new Map<string, Record<string, unknown>>();
      if (conflicted.length > 0) {
        const rows = await retry(() =>
          findMany(
            database,
            "media",
            "storageKey",
            conflicted.map((d) => String(d.storageKey)),
            ["id", "storageKey", "metadata"]
          )
        );
        for (const row of rows) there.set(String(row.storageKey), row);
      }
      for (const data of part) {
        const key = String(data.storageKey);
        if (inserted.has(String(data.id))) {
          record({ key, status: "new", recordId: String(data.id) });
          continue;
        }
        const row = there.get(key);
        record(
          row
            ? existingResult(key, String(row.id), asObject(row.metadata))
            : {
                key,
                status: "failed",
                error: new Error(`Another file's record already has the ID ${String(data.id)}`),
              }
        );
      }
    }
  };

  /**
   * Import one object; `existing` is set when `force` re-imports a record that is there.
   * Returns null when the record waits for the page's batch insert.
   */
  const importOne = async (
    object: StorageObject,
    existing?: { id: string; metadata: Record<string, unknown> }
  ): Promise<ImportFileResult | null> => {
    const { key } = object;
    let fields: ImportRecordFields | null | false | undefined;
    try {
      fields = options.map ? await options.map(object) : undefined;
    } catch (err) {
      return { key, status: "failed", error: toError(err) };
    }
    if (fields === null || fields === false) return { key, status: "excluded" };

    if (existing) {
      const replaced: ImportFileResult = {
        key,
        status: "replaced",
        recordId: existing.id,
        ...origin(existing.metadata),
      };
      if (dryRun) return replaced;
      const update = buildReplaceUpdate(
        object,
        fields ?? {},
        existing.metadata,
        new Date(),
        options.process ? status : undefined
      );
      try {
        await database.update({
          model: "media",
          where: [{ field: "id", value: existing.id }],
          update,
        });
        if (options.process) {
          const current = await database.findOne<Record<string, unknown>>({
            model: "media",
            where: [{ field: "id", value: existing.id }],
          });
          await runPipeline(existing.id, key, current ?? update);
        }
      } catch (err) {
        // The record was there before this run, so it stays.
        return { key, status: "failed", recordId: existing.id, error: toError(err) };
      }
      return replaced;
    }

    const data = buildImportRecord(object, fields ?? {}, new Date(), status);
    const id = data.id as string;
    if (dryRun) return { key, status: "new", recordId: id };

    // Records that aren't processed can wait for one insert per page.
    if (!options.process && typeof createMany === "function") {
      batch.push(data);
      return null;
    }

    const created = await createOne(data);
    if (created.status !== "new") return created;

    if (options.process) {
      try {
        await runPipeline(id, key, data);
      } catch (err) {
        // Remove the record so the next run tries this file again.
        await database
          .delete({ model: "media", where: [{ field: "id", value: id }] })
          .catch(() => undefined);
        return { key, status: "failed", error: toError(err) };
      }
    }
    return { key, status: "new", recordId: id };
  };

  let token = options.cursor;
  for (;;) {
    const page = await retry(() =>
      list.call(storage, options.prefix ?? "", { limit: pageSize, continuationToken: token })
    );
    // Folder placeholders ("photos/") are not files.
    const objects = page.items.filter((o) => o.key && !o.key.endsWith("/"));
    report.scanned += objects.length;

    if (objects.length > 0) {
      const keys = objects.map((o) => o.key);
      const known = await retry(() => knownKeys(database, keys));

      const owners = [
        ...new Set(
          keys
            .filter((k) => !known.has(k))
            .map((k) => derivativeOwner(k, prefixes))
            .filter((id) => id != null)
        ),
      ];
      const ownerIds = owners.length
        ? new Set(
            (await retry(() => findMany(database, "media", "id", owners, ["id"]))).map((r) =>
              String(r.id)
            )
          )
        : new Set<string>();

      const work: (() => Promise<ImportFileResult | null>)[] = [];
      for (const object of objects) {
        const { key } = object;
        const hit = known.get(key);
        if (hit?.kind === "version") {
          // Part of another record: never imported on its own, even with force.
          record({ key, status: "existing", recordId: hit.mediaId, previously: "version" });
        } else if (hit?.kind === "media") {
          if (force) work.push(() => importOne(object, hit));
          else record(existingResult(key, hit.id, hit.metadata));
        } else {
          const owner = derivativeOwner(key, prefixes);
          if (owner && ownerIds.has(owner)) {
            record({ key, status: "derivative", recordId: owner });
          } else {
            work.push(() => importOne(object));
          }
        }
      }

      await pool(work, concurrency, async (run) => {
        const result = await run();
        if (result) record(result);
      });
      if (batch.length > 0) await flushBatch();
    }

    token = page.nextToken;
    const progress: ImportProgress = {
      scanned: report.scanned,
      imported: report.imported,
      replaced: report.replaced,
      existing: report.existing,
      derivatives: report.derivatives,
      excluded: report.excluded,
      failed: report.failed.length,
      cursor: token,
    };
    try {
      options.onProgress?.(progress);
    } catch (err) {
      console.warn("import.fromStorage: onProgress handler threw:", err);
    }

    if (!token) break;
    if (options.signal?.aborted) {
      report.cursor = token;
      break;
    }
  }

  return report;
}
