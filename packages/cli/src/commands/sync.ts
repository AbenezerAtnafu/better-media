import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { loadProjectConfig } from "../project-config";

// The CLI doesn't depend on @better-media/framework or @better-media/plugin-cloud, so these mirror
// the parts of their APIs the command uses. Both are loaded from the project, like `media import`.
type RecordReader = {
  page(opts: { after?: string; limit: number }): Promise<Record<string, unknown>[]>;
  count(): Promise<number>;
};
type StorageProvider = "s3" | "gcs" | "filesystem" | "memory";
type SyncProgress = { sent: number; total: number | null; cursor?: string };
type SyncResult = SyncProgress & { syncId: string | null; stopped: boolean };
type SyncOptions = {
  records: RecordReader;
  apiKey: string;
  apiUrl?: string;
  instanceId: string;
  storageProvider?: StorageProvider;
  after?: string;
  batchSize?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: SyncProgress) => void;
};

type CliOptions = {
  cwd: string;
  config?: string;
  apiKey?: string;
  apiUrl?: string;
  storageProvider?: string;
  dryRun: boolean;
  yes: boolean;
  restart: boolean;
  checkpoint?: string;
  batchSize?: string;
};

const DEFAULT_CHECKPOINT = ".media-sync-checkpoint.json";
const PROVIDERS = ["s3", "gcs", "filesystem", "memory"];
const n = (v: number) => v.toLocaleString("en-US");

async function importFromProject<T>(cwd: string, pkg: string, hint: string): Promise<T> {
  let entry: string;
  try {
    entry = createRequire(path.join(cwd, "package.json")).resolve(pkg);
  } catch {
    throw new Error(`[media] Could not find "${pkg}" in this project. ${hint}`);
  }
  const mod = (await import(pathToFileURL(entry).href)) as T & { default?: T };
  return { ...(mod.default ?? {}), ...mod } as T;
}

/** Reads the `media` table through the same database adapter the app uses. */
async function loadRecords(cwd: string, raw: Record<string, unknown>): Promise<RecordReader> {
  if (!raw.database) {
    throw new Error(
      "[media] Your media config has no `database`. Sync reads your media records from it: " +
        "export the same options you pass to createBetterMedia."
    );
  }
  const framework = await importFromProject<{
    createRecordReader?: (database: unknown) => RecordReader;
    toDatabaseAdapter?: (database: unknown) => unknown;
  }>(cwd, "@better-media/framework", "");
  if (
    typeof framework.createRecordReader !== "function" ||
    typeof framework.toDatabaseAdapter !== "function"
  ) {
    throw new Error(
      "[media] This version of @better-media/framework can't sync. Upgrade it to use `media sync`."
    );
  }
  return framework.createRecordReader(framework.toDatabaseAdapter(raw.database));
}

async function loadSync(cwd: string): Promise<(opts: SyncOptions) => Promise<SyncResult>> {
  const plugin = await importFromProject<{
    syncRecords?: (opts: SyncOptions) => Promise<SyncResult>;
  }>(
    cwd,
    "@better-media/plugin-cloud",
    "Install it and add cloudReporter() to your config to connect your app to the dashboard."
  );
  if (typeof plugin.syncRecords !== "function") {
    throw new Error(
      "[media] This version of @better-media/plugin-cloud can't sync. Upgrade it to use `media sync`."
    );
  }
  return plugin.syncRecords;
}

type CheckpointFile = { cursor: string; sent: number; updatedAt: string };

/** Where the last run got to, saved after every batch so a crash loses at most one batch. */
class Checkpoint {
  constructor(private readonly file: string) {}

  async read(): Promise<CheckpointFile | undefined> {
    try {
      return JSON.parse(await fs.readFile(this.file, "utf8")) as CheckpointFile;
    } catch {
      return undefined;
    }
  }

  async save(cursor: string, sent: number) {
    const tmp = `${this.file}.tmp`;
    const data: CheckpointFile = { cursor, sent, updatedAt: new Date().toISOString() };
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    await fs.rename(tmp, this.file);
  }

  async clear() {
    await fs.unlink(this.file).catch(() => undefined);
  }
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} (y/N) `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

const clearLine = () => {
  if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K");
};

function progressLine(offset: number) {
  if (!process.stdout.isTTY) return () => undefined;
  const started = Date.now();
  return (p: SyncProgress) => {
    const secs = Math.max(1, (Date.now() - started) / 1000);
    const of = p.total !== null ? ` of ${n(p.total)}` : "";
    const rate = p.sent > 0 ? ` · ${n(Math.round(p.sent / secs))}/s` : "";
    process.stdout.write(
      `\r\x1b[2K${chalk.gray(`Syncing: ${n(offset + p.sent)}${of} sent${rate}`)}`
    );
  };
}

export function registerSyncCommand(program: Command): void {
  program
    .command("sync")
    .description(
      "Send the records already in your media table to the better-media dashboard (names, sizes, keys, dates; never file data)"
    )
    .option("-C, --cwd <path>", "Working directory to resolve config from", process.cwd())
    .option("--config <path>", "Path to media config file")
    .option("--api-key <key>", "Dashboard API key (default BETTER_MEDIA_API_KEY)")
    .option("--api-url <url>", "API base URL, for a self-hosted API (default BETTER_MEDIA_API_URL)")
    .option(
      "--storage-provider <type>",
      "Storage type for records that don't say: s3, gcs, filesystem or memory (default filesystem)"
    )
    .option("--dry-run", "Count the records without sending anything", false)
    .option("-y, --yes", "Sync without confirming", false)
    .option("--restart", "Ignore a saved checkpoint and start from the beginning", false)
    .option("--checkpoint <file>", `Where to save progress (default ${DEFAULT_CHECKPOINT})`)
    .option("--batch-size <n>", "Records per request, at most 100 (default 100)")
    .action(async (opts: CliOptions) => {
      const cwd = path.resolve(opts.cwd);
      if (!existsSync(cwd)) {
        console.error(`[media] The directory "${cwd}" does not exist.`);
        process.exit(1);
      }
      const checkpoint = new Checkpoint(path.resolve(cwd, opts.checkpoint ?? DEFAULT_CHECKPOINT));

      try {
        const apiKey = (opts.apiKey ?? process.env.BETTER_MEDIA_API_KEY ?? "").trim();
        if (!apiKey && !opts.dryRun) {
          throw new Error(
            "[media] No API key. Set BETTER_MEDIA_API_KEY (the same key your app's cloudReporter uses) or pass --api-key."
          );
        }
        if (opts.storageProvider && !PROVIDERS.includes(opts.storageProvider)) {
          throw new Error(`[media] --storage-provider must be one of ${PROVIDERS.join(", ")}.`);
        }
        let batchSize: number | undefined;
        if (opts.batchSize !== undefined) {
          batchSize = Number(opts.batchSize);
          if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
            throw new Error(
              `[media] --batch-size must be a whole number from 1 to 100, got "${opts.batchSize}".`
            );
          }
        }

        const loaded = await loadProjectConfig({ cwd, configPath: opts.config });
        const records = await loadRecords(cwd, loaded.raw);
        const syncRecords = await loadSync(cwd);

        // Where to start: the checkpoint of a stopped run, else the beginning.
        let after: string | undefined;
        let offset = 0;
        if (opts.restart) await checkpoint.clear();
        else {
          const saved = await checkpoint.read();
          if (saved) {
            after = saved.cursor;
            offset = saved.sent;
            console.log(
              chalk.yellow(
                `Resuming the sync stopped at ${saved.updatedAt.replace("T", " ").slice(0, 19)} UTC ` +
                  `(${n(saved.sent)} sent). Pass --restart to start over.`
              )
            );
          }
        }

        const total = await records.count();
        const apiUrl = (
          opts.apiUrl ??
          process.env.BETTER_MEDIA_API_URL ??
          "https://api.better-media.dev"
        ).replace(/\/+$/, "");
        console.log(
          `\nFound ${n(total)} media records${after ? ` (${n(offset)} already sent)` : ""}. ` +
            chalk.gray(`Destination: ${apiUrl}`)
        );
        console.log(
          chalk.gray(
            "Only what each record says is sent (name, type, size, key, date). Files the dashboard\n" +
              "already has are left as they are, so running this again is safe."
          )
        );
        if (total === 0) {
          await checkpoint.clear();
          console.log(chalk.green("\nNothing to sync."));
          process.exit(0);
        }

        if (opts.dryRun) {
          // Map every record the way the real run does, so bad rows show up now.
          const result = await syncRecords({
            records,
            apiKey: apiKey || "dry-run",
            apiUrl,
            instanceId: "dry-run",
            storageProvider: opts.storageProvider as StorageProvider | undefined,
            after,
            batchSize,
            dryRun: true,
          });
          console.log(
            `\nWould send ${n(result.sent)} files` +
              (result.sent < total - offset
                ? chalk.gray(
                    ` (${n(total - offset - result.sent)} deleted or without an id are left out)`
                  )
                : "")
          );
          console.log(chalk.gray("Dry run: nothing was sent."));
          process.exit(0);
        }

        if (!opts.yes) {
          console.log();
          if (!(await confirm(`Send ${n(total - offset)} records to the dashboard?`))) {
            console.log(
              process.stdin.isTTY
                ? "Sync cancelled."
                : "Not a terminal: pass --yes to sync without confirming."
            );
            process.exit(0);
          }
        }

        const controller = new AbortController();
        process.once("SIGINT", () => {
          clearLine();
          console.log(chalk.yellow("Stopping after the current batch…"));
          controller.abort();
        });
        const showProgress = progressLine(offset);
        let saving = Promise.resolve();
        const result = await syncRecords({
          records,
          apiKey,
          apiUrl,
          instanceId: `cli-${randomUUID()}`,
          storageProvider: opts.storageProvider as StorageProvider | undefined,
          after,
          batchSize,
          signal: controller.signal,
          onProgress: (p) => {
            showProgress(p);
            if (p.cursor) {
              const cursor = p.cursor;
              const sent = offset + p.sent;
              saving = saving.then(() => checkpoint.save(cursor, sent)).catch(() => undefined);
            }
          },
        });
        await saving;
        clearLine();

        const sent = offset + result.sent;
        if (result.stopped) {
          console.log(
            chalk.yellow(
              `\nStopped after ${n(sent)} records` +
                (controller.signal.aborted ? "." : " (cancelled in the dashboard).") +
                " Run the same command again to carry on."
            )
          );
          process.exit(1);
        }
        await checkpoint.clear();
        console.log(
          `\n${chalk.green("✔")} Sent ${n(sent)} records. ` +
            chalk.gray("They show up in the dashboard's Files as the worker processes them.")
        );
        process.exit(0);
      } catch (err) {
        clearLine();
        console.error(chalk.red(err instanceof Error ? err.message : String(err)));
        if ((await checkpoint.read()) !== undefined) {
          console.error(chalk.yellow("Progress is saved: run the same command again to carry on."));
        }
        process.exit(1);
      }
    });
}
