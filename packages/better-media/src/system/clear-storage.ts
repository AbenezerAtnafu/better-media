import { schema, type DatabaseAdapter, type StorageAdapter } from "@better-media/core";

/** Thrown when a destructive call is refused by a safety check. Nothing was deleted. */
export class SafetyError extends Error {
  override readonly name = "SafetyError";
  readonly code = "SAFETY_CHECK_FAILED";
}

export interface ClearStorageOptions {
  /** Required to delete anything. Without it (and without `dryRun`) the call throws. */
  confirm?: boolean;
  /**
   * Allow the wipe when `NODE_ENV` is not `development` or `test` (including unset). Use only
   * for deliberate resets of a staging or production environment.
   */
  force?: boolean;
  /** Count what would be deleted and delete nothing. Needs neither `confirm` nor `force`. */
  dryRun?: boolean;
}

export interface ClearStorageResult {
  dryRun: boolean;
  /** Rows per table: deleted, or that would be deleted on a dry run. */
  records: Record<string, number>;
  /**
   * Objects in storage: counted with `list()` on a dry run. `null` when the adapter can't list,
   * and always `null` after a real wipe, because `clear()` doesn't report a count.
   */
  storageObjects: number | null;
}

const SAFE_ENVS = new Set(["development", "test"]);

/** Child tables first, so a database with foreign keys accepts the deletes. */
const MODELS = Object.keys(schema)
  .filter((m) => m !== "media")
  .concat("media");

async function countStorageObjects(storage: StorageAdapter): Promise<number | null> {
  if (typeof storage.list !== "function") return null;
  let count = 0;
  let token: string | undefined;
  do {
    const page = await storage.list("", { limit: 1000, continuationToken: token });
    count += page.items.length;
    token = page.nextToken;
  } while (token);
  return count;
}

/**
 * Delete every stored object and every better-media row, behind three checks: `confirm`, an
 * environment guard, and an optional dry run.
 */
export async function clearStorage(
  storage: StorageAdapter,
  database: DatabaseAdapter,
  options: ClearStorageOptions = {}
): Promise<ClearStorageResult> {
  const records: Record<string, number> = {};
  for (const model of MODELS) records[model] = await database.count({ model });

  if (options.dryRun) {
    return { dryRun: true, records, storageObjects: await countStorageObjects(storage) };
  }

  if (options.confirm !== true) {
    throw new SafetyError(
      "clearStorage() deletes every file and media record. Pass { confirm: true } to proceed, " +
        "or { dryRun: true } to see what would be deleted."
    );
  }
  const env = process.env.NODE_ENV;
  if (!SAFE_ENVS.has(env ?? "") && options.force !== true) {
    throw new SafetyError(
      `clearStorage() refused: NODE_ENV is ${env ? `"${env}"` : "not set"}. It runs only in ` +
        `"development" or "test" unless you also pass { force: true }.`
    );
  }
  if (typeof storage.clear !== "function") {
    throw new Error("Clear operation not supported by configured storage adapter.");
  }

  await storage.clear();
  for (const model of MODELS) await database.deleteMany({ model, where: [] });
  return { dryRun: false, records, storageObjects: null };
}
