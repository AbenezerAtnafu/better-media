import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import { createWriteStream, existsSync, type WriteStream } from "node:fs";
import path from "node:path";
import process from "node:process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { loadProjectConfig } from "../project-config";

// The CLI doesn't depend on @better-media/framework (the framework depends on the CLI), so these
// mirror the parts of its import API the command uses.
type Status = "new" | "replaced" | "existing" | "derivative" | "excluded" | "failed";
type FileResult = {
  key: string;
  status: Status;
  recordId?: string;
  previously?: "upload" | "import" | "version";
  importedAt?: string;
  error?: Error;
};
type Progress = { scanned: number; imported: number; replaced: number; cursor?: string };
type Report = {
  scanned: number;
  imported: number;
  replaced: number;
  existing: number;
  derivatives: number;
  excluded: number;
  failed: { key: string; error: Error }[];
  cursor?: string;
  dryRun: boolean;
};
type ImportOptions = {
  prefix?: string;
  force?: boolean;
  process?: boolean;
  dryRun?: boolean;
  concurrency?: number;
  pageSize?: number;
  cursor?: string;
  derivativePrefixes?: string[];
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  onFile?: (f: FileResult) => void;
  onWarning?: (message: string) => void;
};
type Runtime = { import: { fromStorage(options: ImportOptions): Promise<Report> } };

type CliOptions = {
  cwd: string;
  config?: string;
  prefix?: string;
  force: boolean;
  process: boolean;
  dryRun: boolean;
  yes: boolean;
  all: boolean;
  restart: boolean;
  checkpoint?: string;
  concurrency?: string;
  pageSize?: string;
  cursor?: string;
  derivativePrefixes?: string;
  report?: string;
};

const SHOWN_PER_GROUP = 10;
const DEFAULT_CHECKPOINT = ".media-import-checkpoint.json";
const n = (v: number) => v.toLocaleString("en-US");

function positiveInt(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`[media] --${name} must be a positive integer, got "${value}".`);
  }
  return parsed;
}

/** Build the runtime the same way the app does: createBetterMedia(<config export>). */
async function loadRuntime(cwd: string, raw: Record<string, unknown>): Promise<Runtime> {
  if (!raw.storage) {
    throw new Error(
      "[media] Your media config has no `storage`. Import reads the files from your storage " +
        "adapter: export the same options you pass to createBetterMedia (storage, database, plugins)."
    );
  }
  let entry: string;
  try {
    entry = createRequire(path.join(cwd, "package.json")).resolve("@better-media/framework");
  } catch {
    throw new Error('[media] Could not find "@better-media/framework" in this project.');
  }
  const framework = (await import(pathToFileURL(entry).href)) as {
    createBetterMedia?: (config: unknown) => Runtime;
    default?: { createBetterMedia?: (config: unknown) => Runtime };
  };
  const create = framework.createBetterMedia ?? framework.default?.createBetterMedia;
  if (typeof create !== "function") {
    throw new Error("[media] This version of @better-media/framework has no createBetterMedia.");
  }
  const runtime = create(raw);
  if (typeof runtime.import?.fromStorage !== "function") {
    throw new Error(
      "[media] This version of @better-media/framework can't import. Upgrade it to use `media import`."
    );
  }
  return runtime;
}

/**
 * Counts every outcome but keeps only the first few files of each kind, so memory stays flat
 * however many files the storage holds (`--all` keeps them all).
 */
class Tally {
  readonly counts: Record<Status, number> = {
    new: 0,
    replaced: 0,
    existing: 0,
    derivative: 0,
    excluded: 0,
    failed: 0,
  };
  readonly previously = { upload: 0, import: 0, version: 0 };
  readonly samples: Record<Status, FileResult[]> = {
    new: [],
    replaced: [],
    existing: [],
    derivative: [],
    excluded: [],
    failed: [],
  };

  constructor(private readonly keepAll: boolean) {}

  add(f: FileResult) {
    this.counts[f.status]++;
    if (f.status === "existing" && f.previously) this.previously[f.previously]++;
    // Failures are always listed in full: they need fixing.
    if (this.keepAll || f.status === "failed" || this.samples[f.status].length < SHOWN_PER_GROUP) {
      this.samples[f.status].push(f);
    }
  }

  get total() {
    return Object.values(this.counts).reduce((a, b) => a + b, 0);
  }
}

/** Every file's outcome as one JSON line, written as the import goes. */
class ReportWriter {
  private constructor(
    private readonly stream: WriteStream,
    readonly file: string
  ) {}

  static async open(file: string): Promise<ReportWriter> {
    const stream = createWriteStream(file, { flags: "w" });
    await new Promise<void>((resolve, reject) => {
      stream.once("open", () => resolve());
      stream.once("error", reject);
    });
    return new ReportWriter(stream, file);
  }

  write(f: FileResult) {
    this.stream.write(JSON.stringify({ ...f, error: f.error?.message }) + "\n");
  }

  async close(report: Report) {
    const summary = { ...report, failed: report.failed.length, type: "summary" };
    this.stream.write(JSON.stringify(summary) + "\n");
    await new Promise<void>((resolve) => this.stream.end(resolve));
    console.log(chalk.gray(`\nEvery file's outcome written to ${this.file} (one JSON line each)`));
  }
}

type CheckpointFile = Record<string, { cursor: string; updatedAt: string }>;

/** Where each prefix's import got to, saved after every page so a crash loses at most a page. */
class Checkpoint {
  constructor(
    private readonly file: string,
    private readonly prefix: string
  ) {}

  private async readAll(): Promise<CheckpointFile> {
    try {
      return JSON.parse(await fs.readFile(this.file, "utf8")) as CheckpointFile;
    } catch {
      return {};
    }
  }

  private async writeAll(all: CheckpointFile) {
    if (Object.keys(all).length === 0) {
      await fs.unlink(this.file).catch(() => undefined);
      return;
    }
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(all, null, 2) + "\n", "utf8");
    await fs.rename(tmp, this.file);
  }

  async read() {
    return (await this.readAll())[this.prefix];
  }

  async save(cursor: string) {
    const all = await this.readAll();
    all[this.prefix] = { cursor, updatedAt: new Date().toISOString() };
    await this.writeAll(all);
  }

  async clear() {
    const all = await this.readAll();
    if (!(this.prefix in all)) return;
    delete all[this.prefix];
    await this.writeAll(all);
  }
}

function describeExisting(f: FileResult): string {
  if (f.previously === "import") {
    return `imported ${f.importedAt ? f.importedAt.slice(0, 10) : "earlier"}`;
  }
  if (f.previously === "version") return `a version of ${f.recordId ?? "another file"}`;
  return "uploaded through better-media";
}

function printGroup(
  title: string,
  files: FileResult[],
  total: number,
  note?: (f: FileResult) => string
) {
  if (total === 0) return;
  console.log(`\n${title} ${chalk.gray(`(${n(total)})`)}`);
  for (const f of files) {
    const extra = note?.(f);
    console.log(`  ${f.key}${extra ? chalk.gray(`  ${extra}`) : ""}`);
  }
  if (files.length < total) {
    console.log(
      chalk.gray(`  … and ${n(total - files.length)} more (--all or --report to list them)`)
    );
  }
}

function printPreview(t: Tally, opts: CliOptions, resumed: boolean) {
  const where = opts.prefix ? `under ${chalk.cyan(opts.prefix)}` : "in storage";
  console.log(`\nFound ${n(t.total)} ${resumed ? "remaining " : ""}files ${where}.`);

  const { upload, import: imported, version } = t.previously;
  const parts = [
    upload && `${n(upload)} uploaded`,
    imported && `${n(imported)} imported earlier`,
    version && `${n(version)} versions`,
  ].filter(Boolean);
  const forceHint = !opts.force && upload + imported > 0 ? "; --force re-imports them" : "";

  const rows: [string, number, string][] = [
    ["New", t.counts.new, "will be imported"],
    ["Already there", t.counts.replaced, "will be re-imported (--force)"],
    [
      opts.force ? "Kept as is" : "Already there",
      t.counts.existing,
      `skipped${parts.length ? ` (${parts.join(", ")})` : ""}${forceHint}`,
    ],
    ["Derived files", t.counts.derivative, "skipped (thumbnails, streams, …)"],
    ["Left out", t.counts.excluded, ""],
    ["Failed", t.counts.failed, ""],
  ];
  console.log();
  for (const [label, count, note] of rows) {
    if (count === 0 && label !== "New") continue;
    console.log(`  ${label.padEnd(15)} ${n(count).padStart(10)}  ${chalk.gray(note)}`);
  }

  const s = t.samples;
  printGroup(chalk.green("New"), s.new, t.counts.new);
  printGroup(chalk.yellow("Will be re-imported"), s.replaced, t.counts.replaced, describeExisting);
  printGroup(chalk.gray("Already there"), s.existing, t.counts.existing, describeExisting);
  printGroup(
    chalk.gray("Derived files"),
    s.derivative,
    t.counts.derivative,
    (f) => `from ${f.recordId}`
  );
  printGroup(chalk.red("Failed"), s.failed, t.counts.failed, (f) => f.error?.message ?? "");
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} (y/N) `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function progressLine(label: string) {
  if (!process.stdout.isTTY) return () => undefined;
  const started = Date.now();
  return (p: Progress) => {
    const secs = Math.max(1, (Date.now() - started) / 1000);
    const done = p.imported + p.replaced;
    const rate = done > 0 ? ` · ${n(Math.round(done / secs))}/s` : "";
    process.stdout.write(
      `\r\x1b[2K${chalk.gray(`${label}: ${n(p.scanned)} scanned, ${n(done)} written${rate}`)}`
    );
  };
}

const clearLine = () => {
  if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K");
};

const warnLine = (message: string) => {
  clearLine();
  console.log(chalk.yellow(`! ${message}`));
};

export function registerImportCommand(program: Command): void {
  program
    .command("import")
    .description(
      "Create media records for files already in your storage (switching an existing app)"
    )
    .option("-C, --cwd <path>", "Working directory to resolve config from", process.cwd())
    .option("--config <path>", "Path to media config file")
    .option("--prefix <prefix>", "Only import keys under this prefix, e.g. uploads/")
    .option("--force", "Re-import files that already have a record", false)
    .option("--process", "Run imported files through your plugins (downloads each file)", false)
    .option("--dry-run", "Show what would be imported without writing anything", false)
    .option("-y, --yes", "Import without the preview and confirmation", false)
    .option("--all", "List every file in the preview, not just the first few", false)
    .option("--report <file>", "Write every file's outcome to a file, one JSON line each")
    .option("--restart", "Ignore a saved checkpoint and start from the beginning", false)
    .option("--checkpoint <file>", `Where to save progress (default ${DEFAULT_CHECKPOINT})`)
    .option("--concurrency <n>", "Files imported at once (default 3)")
    .option("--page-size <n>", "Files listed per storage request (default 1000)")
    .option("--cursor <cursor>", "Start from this cursor instead of the checkpoint")
    .option(
      "--derivative-prefixes <list>",
      "Comma-separated folders your plugins write derived files to (default versions,processing,streaming,audio)"
    )
    .action(async (opts: CliOptions) => {
      const cwd = path.resolve(opts.cwd);
      if (!existsSync(cwd)) {
        console.error(`[media] The directory "${cwd}" does not exist.`);
        process.exit(1);
      }

      const checkpoint = new Checkpoint(
        path.resolve(cwd, opts.checkpoint ?? DEFAULT_CHECKPOINT),
        opts.prefix ?? ""
      );
      let writer: ReportWriter | undefined;

      try {
        const loaded = await loadProjectConfig({ cwd, configPath: opts.config });
        const media = await loadRuntime(cwd, loaded.raw);

        // Where to start: --cursor, else the checkpoint of a stopped run, else the beginning.
        let cursor = opts.cursor;
        if (!cursor && opts.restart) await checkpoint.clear();
        if (!cursor && !opts.restart) {
          const saved = await checkpoint.read();
          if (saved) {
            cursor = saved.cursor;
            console.log(
              chalk.yellow(
                `Resuming the import stopped at ${saved.updatedAt.replace("T", " ").slice(0, 19)} UTC. ` +
                  "Pass --restart to start over."
              )
            );
          }
        }

        const base: ImportOptions = {
          prefix: opts.prefix,
          force: opts.force,
          process: opts.process,
          concurrency: positiveInt("concurrency", opts.concurrency),
          pageSize: positiveInt("page-size", opts.pageSize),
          cursor,
          derivativePrefixes: opts.derivativePrefixes
            ?.split(",")
            .map((p) => p.trim().replace(/\/+$/, ""))
            .filter(Boolean),
        };
        let warned = false;
        const onWarning = (message: string) => {
          warned = true;
          warnLine(message);
        };

        // 1. Preview: which files are new and which are already there.
        if (!opts.yes || opts.dryRun) {
          const tally = new Tally(opts.all);
          if (opts.dryRun && opts.report) writer = await ReportWriter.open(opts.report);
          const preview = await media.import.fromStorage({
            ...base,
            dryRun: true,
            onProgress: progressLine("Scanning"),
            onWarning,
            onFile: (f) => {
              tally.add(f);
              writer?.write(f);
            },
          });
          clearLine();
          printPreview(tally, opts, Boolean(cursor));
          if (writer) await writer.close(preview);

          const todo = preview.imported + preview.replaced;
          if (opts.dryRun) {
            console.log(chalk.gray("\nDry run: nothing was written."));
            process.exit(0);
          }
          if (todo === 0) {
            await checkpoint.clear();
            console.log(chalk.green("\nNothing to import."));
            process.exit(0);
          }
          const what = [
            preview.imported && `${n(preview.imported)} new files`,
            preview.replaced && `re-import ${n(preview.replaced)} existing`,
          ]
            .filter(Boolean)
            .join(" and ");
          console.log();
          if (!(await confirm(`Import ${what}?`))) {
            console.log(
              process.stdin.isTTY
                ? "Import cancelled."
                : "Not a terminal: pass --yes to import without confirming."
            );
            process.exit(0);
          }
        }

        // 2. Import, saving where it got to after every page.
        const controller = new AbortController();
        process.once("SIGINT", () => {
          clearLine();
          console.log(chalk.yellow("Stopping after the current page…"));
          controller.abort();
        });
        if (opts.report) writer = await ReportWriter.open(opts.report);
        const tally = new Tally(false);
        const showProgress = progressLine("Importing");
        let saving = Promise.resolve();
        const report = await media.import.fromStorage({
          ...base,
          signal: controller.signal,
          onWarning: warned ? () => undefined : onWarning,
          onProgress: (p) => {
            showProgress(p);
            if (p.cursor) {
              const next = p.cursor;
              saving = saving.then(() => checkpoint.save(next)).catch(() => undefined);
            }
          },
          onFile: (f) => {
            tally.add(f);
            writer?.write(f);
          },
        });
        await saving;
        clearLine();
        if (!report.cursor) await checkpoint.clear();

        console.log(
          `\n${chalk.green("✔")} Imported ${n(report.imported)} new files` +
            (report.replaced ? `, re-imported ${n(report.replaced)}` : "") +
            chalk.gray(
              ` · ${n(report.existing)} already there · ${n(report.derivatives)} derived · ${n(report.failed.length)} failed`
            )
        );
        printGroup(
          chalk.red("Failed"),
          tally.samples.failed,
          tally.counts.failed,
          (f) => f.error?.message ?? ""
        );
        if (writer) await writer.close(report);

        if (report.cursor) {
          console.log(chalk.yellow("\nStopped early. Run the same command again to carry on."));
        }
        process.exit(report.failed.length > 0 ? 1 : 0);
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
