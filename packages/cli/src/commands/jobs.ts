import { Command } from "commander";
import chalk from "chalk";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { loadProjectConfig } from "../project-config";
import { loadRuntime } from "../runtime";

// Mirrors the framework's media.jobs API (the CLI doesn't depend on @better-media/framework).
type JobState = "pending" | "running" | "completed" | "failed";
type Job = {
  id: string;
  mediaId: string;
  hookName?: string;
  pluginName?: string;
  status: JobState;
  attempts: number;
  error?: { message: string } | null;
  createdAt?: Date | string;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  updatedAt?: Date | string;
};
type JobFilter = {
  mediaId?: string;
  status?: JobState | JobState[];
  pluginName?: string;
  limit?: number;
  offset?: number;
};
type Runtime = {
  jobs: {
    list(filter?: JobFilter): Promise<Job[]>;
    get(id: string): Promise<Job | null>;
    retry(id: string, options?: { force?: boolean }): Promise<Job>;
  };
};

type Common = { cwd: string; config?: string; json: boolean };
type ListOptions = Common & { status?: string; media?: string; plugin?: string; limit: string };
type RetryOptions = Common & {
  failed: boolean;
  force: boolean;
  wait: boolean;
  limit: string;
  timeout: string;
};

const STATES: JobState[] = ["pending", "running", "completed", "failed"];

function parseStatus(value?: string): JobState[] | undefined {
  if (!value) return undefined;
  const states = value.split(",").map((s) => s.trim()) as JobState[];
  const bad = states.filter((s) => !STATES.includes(s));
  if (bad.length) {
    throw new Error(`[media] Unknown status "${bad.join(", ")}". Use: ${STATES.join(", ")}.`);
  }
  return states;
}

function positiveInt(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`[media] --${name} must be a positive integer, got "${value}".`);
  }
  return n;
}

function when(value?: Date | string | null): string {
  if (!value) return "-";
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString().replace("T", " ").slice(0, 19);
}

function colorStatus(status: JobState): string {
  const pad = status.padEnd(9);
  if (status === "failed") return chalk.red(pad);
  if (status === "completed") return chalk.green(pad);
  if (status === "running") return chalk.cyan(pad);
  return chalk.yellow(pad);
}

function printJobs(jobs: Job[]) {
  if (jobs.length === 0) {
    console.log(chalk.gray("No jobs found."));
    return;
  }
  console.log(
    chalk.bold(
      `${"JOB".padEnd(36)}  ${"FILE".padEnd(36)}  ${"PLUGIN".padEnd(20)}  ${"STATUS".padEnd(9)}  TRIES  UPDATED`
    )
  );
  for (const j of jobs) {
    const plugin = `${j.pluginName ?? "?"}`.slice(0, 20).padEnd(20);
    console.log(
      `${j.id.padEnd(36)}  ${j.mediaId.padEnd(36)}  ${plugin}  ${colorStatus(j.status)}  ` +
        `${String(j.attempts).padStart(5)}  ${when(j.completedAt ?? j.startedAt ?? j.createdAt)}`
    );
    if (j.status === "failed" && j.error?.message) {
      console.log(chalk.red(`  └ ${j.error.message.split("\n")[0]!.slice(0, 160)}`));
    }
  }
}

/** The runtime, and whether jobs run in this process (the config has no `jobs` queue). */
async function open(opts: Common): Promise<{ media: Runtime; inProcess: boolean }> {
  const cwd = path.resolve(opts.cwd);
  if (!existsSync(cwd)) throw new Error(`[media] The directory "${cwd}" does not exist.`);
  const loaded = await loadProjectConfig({ cwd, configPath: opts.config });
  const runtime = await loadRuntime<Runtime>(cwd, loaded.raw, {
    name: "jobs",
    needs: "doesn't track jobs",
    supported: (rt) => typeof rt.jobs?.list === "function",
  });
  return { media: runtime, inProcess: !loaded.raw.jobs };
}

/** Poll until every job has finished, or the timeout passes. */
async function waitFor(media: Runtime, ids: string[], timeoutMs: number): Promise<Job[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const jobs = (await Promise.all(ids.map((id) => media.jobs.get(id)))).filter(
      (j): j is Job => j != null
    );
    const done = jobs.every((j) => j.status === "completed" || j.status === "failed");
    if (done || Date.now() > deadline) return jobs;
    await new Promise((r) => setTimeout(r, 500));
  }
}

function fail(err: unknown): never {
  console.error(chalk.red(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}

export function registerJobsCommand(program: Command): void {
  const jobs = program
    .command("jobs")
    .description("Inspect and retry background processing jobs (media_jobs)");

  const common = (cmd: Command) =>
    cmd
      .option("-C, --cwd <path>", "Working directory to resolve config from", process.cwd())
      .option("--config <path>", "Path to media config file")
      .option("--json", "Print JSON instead of a table", false);

  common(
    jobs
      .command("list", { isDefault: true })
      .description("List jobs, newest first")
      .option(
        "--status <list>",
        "Only these statuses, comma-separated (pending,running,completed,failed)"
      )
      .option("--media <id>", "Only jobs for this media record")
      .option("--plugin <name>", "Only jobs of this plugin")
      .option("--limit <n>", "How many jobs to show", "50")
  ).action(async (opts: ListOptions) => {
    try {
      const { media } = await open(opts);
      const list = await media.jobs.list({
        status: parseStatus(opts.status),
        mediaId: opts.media,
        pluginName: opts.plugin,
        limit: positiveInt("limit", opts.limit),
      });
      if (opts.json) console.log(JSON.stringify(list, null, 2));
      else printJobs(list);
      process.exit(0);
    } catch (err) {
      fail(err);
    }
  });

  common(jobs.command("show <jobId>").description("Show one job, with its full error")).action(
    async (jobId: string, opts: Common) => {
      try {
        const { media } = await open(opts);
        const job = await media.jobs.get(jobId);
        if (!job) throw new Error(`[media] Job not found: ${jobId}`);
        if (opts.json) {
          console.log(JSON.stringify(job, null, 2));
        } else {
          printJobs([job]);
          if (job.error) console.log(chalk.gray(JSON.stringify(job.error, null, 2)));
        }
        process.exit(0);
      } catch (err) {
        fail(err);
      }
    }
  );

  common(
    jobs
      .command("retry [jobIds...]")
      .description("Queue failed jobs again with their original payload")
      .option("--failed", "Retry every failed job (up to --limit)", false)
      .option(
        "--force",
        "Also re-queue pending or running jobs, e.g. ones a lost worker left",
        false
      )
      .option("--wait", "Wait for the retried jobs to finish", false)
      .option("--limit <n>", "With --failed: how many to retry", "100")
      .option("--timeout <seconds>", "With --wait: how long to wait", "300")
  ).action(async (jobIds: string[], opts: RetryOptions) => {
    try {
      if (jobIds.length === 0 && !opts.failed) {
        throw new Error("[media] Pass job IDs to retry, or --failed to retry every failed job.");
      }
      const { media, inProcess } = await open(opts);
      const ids = opts.failed
        ? (
            await media.jobs.list({ status: "failed", limit: positiveInt("limit", opts.limit) })
          ).map((j) => j.id)
        : jobIds;
      if (ids.length === 0) {
        console.log(chalk.gray("No failed jobs."));
        process.exit(0);
      }

      let errors = 0;
      for (const id of ids) {
        try {
          await media.jobs.retry(id, { force: opts.force });
          if (!opts.json) console.log(`${chalk.green("queued")}  ${id}`);
        } catch (err) {
          errors++;
          console.error(chalk.red(`failed  ${id}: ${err instanceof Error ? err.message : err}`));
        }
      }

      // Without a `jobs` adapter in the config, jobs run in this process: wait for them.
      if (opts.wait || inProcess) {
        if (!opts.json) {
          console.log(
            chalk.gray(
              inProcess
                ? "Running the jobs here (your config has no `jobs` queue)..."
                : "Waiting for your worker..."
            )
          );
        }
        const done = await waitFor(media, ids, positiveInt("timeout", opts.timeout) * 1000);
        if (opts.json) console.log(JSON.stringify(done, null, 2));
        else printJobs(done);
        if (done.some((j) => j.status === "failed")) errors++;
      } else if (!opts.json) {
        console.log(
          chalk.gray("Your worker will pick them up. Check with `media jobs --status failed`.")
        );
      }
      process.exit(errors > 0 ? 1 : 0);
    } catch (err) {
      fail(err);
    }
  });
}
