import fs from "node:fs/promises";
import path from "node:path";
import { CLAMAV, FFMPEG, type SystemTool } from "./catalog";
import { detectStack } from "./detect";
import { execCommand, installCommand } from "./plan";
import { dotenvNames, envReferences, findBetterMediaFiles, findInstanceFile } from "./scan";

export type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface Check {
  name: string;
  status: CheckStatus;
  message: string;
  /** What to do about a warn/fail. */
  fix?: string;
}

export interface SetupReport {
  projectRoot: string;
  checks: Check[];
  ok: boolean;
}

export interface CheckOptions {
  hasBinary?: (binary: string) => Promise<boolean>;
  /** Environment the app will run with. Default: process.env. Only names are read. */
  env?: Record<string, string | undefined>;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function installedPackage(
  root: string,
  name: string
): Promise<{ version: string; peerDependencies?: Record<string, string> } | null> {
  let dir = root;
  for (;;) {
    const pkg = await readJson<{ version?: string; peerDependencies?: Record<string, string> }>(
      path.join(dir, "node_modules", name, "package.json")
    );
    if (pkg?.version) return { version: pkg.version, peerDependencies: pkg.peerDependencies };
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function packageJsonPath(root: string, name: string): Promise<string> {
  let dir = root;
  for (;;) {
    const file = path.join(dir, "node_modules", name, "package.json");
    try {
      await fs.access(file);
      return file;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return file;
      dir = parent;
    }
  }
}

function parseVersion(v: string): [number, number, number] | null {
  const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmp(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Enough of semver for the ranges Better Media publishes (`>=x.y.z`, `^x.y.z`, `x.y.z`). null = can't tell. */
export function satisfies(version: string, range: string): boolean | null {
  const v = parseVersion(version);
  if (!v) return null;
  const parts = range.split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) {
    const m = part.match(/^(>=|\^|~|=)?v?(\d+\.\d+\.\d+)$/);
    if (!m) return null;
    const r = parseVersion(m[2]!)!;
    const op = m[1] ?? "=";
    if (op === ">=" && cmp(v, r) < 0) return false;
    if (op === "=" && cmp(v, r) !== 0) return false;
    if (op === "~" && (v[0] !== r[0] || v[1] !== r[1] || cmp(v, r) < 0)) return false;
    if (op === "^") {
      if (cmp(v, r) < 0) return false;
      if (r[0] > 0 ? v[0] !== r[0] : r[1] > 0 ? v[0] !== 0 || v[1] !== r[1] : cmp(v, r) !== 0) {
        return false;
      }
    }
  }
  return true;
}

/** Third-party packages a Better Media package needs the app to install. */
const REQUIRES: Record<string, { any: string[]; why: string }[]> = {
  "@better-media/adapter-db-kysely": [
    { any: ["kysely"], why: "to create the Kysely instance" },
    { any: ["pg", "mysql2", "better-sqlite3"], why: "as the database driver" },
  ],
  "@better-media/adapter-db-drizzle": [
    { any: ["drizzle-orm"], why: "to create the Drizzle instance" },
    { any: ["pg", "postgres", "mysql2", "better-sqlite3"], why: "as the database driver" },
  ],
  "@better-media/mongodb-adapter": [{ any: ["mongodb"], why: "for the MongoClient" }],
  "@better-media/plugin-media-processing": [{ any: ["sharp"], why: "to process images" }],
  "@better-media/plugin-virus-scan": [{ any: ["clamscan"], why: "to talk to ClamAV" }],
  "@better-media/plugin-video-processing": [{ any: ["fluent-ffmpeg"], why: "to run ffmpeg" }],
  "@better-media/plugin-video-streaming": [{ any: ["fluent-ffmpeg"], why: "to run ffmpeg" }],
  "@better-media/plugin-audio-streaming": [{ any: ["fluent-ffmpeg"], why: "to run ffmpeg" }],
  "@better-media/adapter-jobs-bullmq": [{ any: ["bullmq"], why: "for the Redis queue" }],
};

const TOOLS: Record<string, SystemTool> = {
  "@better-media/plugin-video-processing": FFMPEG,
  "@better-media/plugin-video-streaming": FFMPEG,
  "@better-media/plugin-audio-streaming": FFMPEG,
  "@better-media/plugin-virus-scan": CLAMAV,
};

/**
 * Check a project's Better Media setup without running its code or touching its database:
 * packages, versions, config, instance, schema files, env var names and system tools.
 */
export async function checkSetup(start: string, options: CheckOptions = {}): Promise<SetupReport> {
  const stack = await detectStack(start);
  const root = stack.root;
  const pm = stack.packageManager;
  const env = options.env ?? process.env;
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  // Packages declared
  const declared = Object.keys(stack.deps).filter((d) => d.startsWith("@better-media/"));
  const missingBase = ["@better-media/framework", "@better-media/core"].filter(
    (d) => !declared.includes(d)
  );
  add(
    missingBase.length
      ? {
          name: "packages",
          status: "fail",
          message: `Missing from package.json: ${missingBase.join(", ")}.`,
          fix: `${installCommand(pm, missingBase)}  (or call setup_plan for a full setup)`,
        }
      : {
          name: "packages",
          status: "pass",
          message: `${declared.length} @better-media packages declared.`,
        }
  );

  // Installed + versions
  const installed = new Map<string, Awaited<ReturnType<typeof installedPackage>>>();
  for (const name of declared) installed.set(name, await installedPackage(root, name));
  const notInstalled = declared.filter((d) => !installed.get(d));
  if (notInstalled.length) {
    add({
      name: "installed",
      status: "fail",
      message: `Declared but not installed: ${notInstalled.join(", ")}.`,
      fix: `${pm} install`,
    });
  } else if (declared.length) {
    add({
      name: "installed",
      status: "pass",
      message: "Every declared @better-media package is installed.",
    });
  }

  const framework = installed.get("@better-media/framework");
  if (framework) {
    const bad: string[] = [];
    for (const [name, pkg] of installed) {
      const range = pkg?.peerDependencies?.["@better-media/framework"];
      if (range && satisfies(framework.version, range) === false)
        bad.push(`${name} needs framework ${range}`);
    }
    add(
      bad.length
        ? {
            name: "versions",
            status: "fail",
            message: `@better-media/framework ${framework.version} doesn't satisfy: ${bad.join("; ")}.`,
            fix: installCommand(pm, [
              "@better-media/framework@latest",
              ...declared.filter((d) => d !== "@better-media/framework").map((d) => `${d}@latest`),
            ]),
          }
        : {
            name: "versions",
            status: "pass",
            message: `Packages agree on @better-media/framework ${framework.version}.`,
          }
    );
  }

  // Third-party packages
  const missingPeers: string[] = [];
  for (const name of declared) {
    for (const req of REQUIRES[name] ?? []) {
      const present = await Promise.all(req.any.map((d) => installedPackage(root, d)));
      if (!present.some(Boolean))
        missingPeers.push(`${name} needs ${req.any.join(" or ")} ${req.why}`);
    }
  }
  // Drivers whose installed version must match what the adapter was built against.
  const RANGE_CHECKED = ["kysely", "drizzle-orm", "mongodb", "bullmq"];
  const outOfRange: string[] = [];
  for (const name of declared) {
    const pkg = await readJson<{
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    }>(await packageJsonPath(root, name));
    const ranges = { ...(pkg?.dependencies ?? {}), ...(pkg?.peerDependencies ?? {}) };
    for (const dep of RANGE_CHECKED) {
      const range = ranges[dep];
      if (!range || !(dep in stack.deps)) continue;
      const have = await installedPackage(root, dep);
      if (have && satisfies(have.version, range) === false) {
        outOfRange.push(`${dep} ${have.version} (${name} supports ${range})`);
      }
    }
  }
  if (outOfRange.length) {
    add({
      name: "driver-versions",
      status: "fail",
      message: `Unsupported versions: ${outOfRange.join("; ")}.`,
      fix:
        "Install a version in the supported range, e.g. " +
        installCommand(
          pm,
          outOfRange.map(
            (o) => `"${o.split(" ")[0]}@${o.match(/supports (.+)\)$/)?.[1] ?? "latest"}"`
          )
        ),
    });
  }

  if (missingPeers.length) {
    add({
      name: "dependencies",
      status: "fail",
      message: missingPeers.join("; ") + ".",
      fix: "Install the missing packages (the first option listed is the usual one).",
    });
  } else if (declared.length) {
    add({
      name: "dependencies",
      status: "pass",
      message: "Drivers and plugin dependencies are installed.",
    });
  }

  // Config for the CLI
  const configSource = stack.configFile
    ? await fs.readFile(path.join(root, stack.configFile), "utf8")
    : null;
  if (!stack.configFile || configSource === null) {
    add({
      name: "config",
      status: "fail",
      message:
        "No media.config.ts (or .js) at the project root. The better-media CLI needs it for generate, migrate, import and sync.",
      fix: "Call setup_plan and create the media.config file it gives.",
    });
  } else if (
    !/export\s+default/.test(configSource) ||
    !/\b(database|createDatabase)\b/.test(configSource)
  ) {
    add({
      name: "config",
      status: "fail",
      message: `${stack.configFile} must default-export an object with \`database\` or \`createDatabase\`.`,
      fix: "Compare it with the media.config file from setup_plan.",
    });
  } else {
    add({
      name: "config",
      status: "pass",
      message: `${stack.configFile} exports a database for the CLI.`,
    });
  }

  // Instance
  const files = await findBetterMediaFiles(root);
  const instance = findInstanceFile(files);
  add(
    instance
      ? {
          name: "instance",
          status: "pass",
          message: `createBetterMedia() is called in ${instance.path}.`,
        }
      : {
          name: "instance",
          status: "fail",
          message: "No file calls createBetterMedia().",
          fix: "Create the media file from setup_plan.",
        }
  );

  // Database tables
  const usesDrizzle = declared.includes("@better-media/adapter-db-drizzle");
  const usesKysely = declared.includes("@better-media/adapter-db-kysely");
  const usesMongo = declared.includes("@better-media/mongodb-adapter");
  if (usesDrizzle) {
    const out = configSource?.match(/schemaOutput\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];
    if (!out) {
      add({
        name: "schema",
        status: "warn",
        message:
          "Drizzle: no schemaOutput in the config, so `better-media generate` writes to better-media-migrations/.",
        fix: "Set schemaOutput to the .ts file your database adapter imports the tables from.",
      });
    } else {
      let present = true;
      try {
        await fs.access(path.join(root, out));
      } catch {
        present = false;
      }
      add(
        present
          ? {
              name: "schema",
              status: "pass",
              message: `Drizzle tables generated at ${out}. Make sure drizzle.config includes it and migrations are applied.`,
            }
          : {
              name: "schema",
              status: "fail",
              message: `Drizzle tables not generated yet (${out} is missing).`,
              fix: `${execCommand(pm, "better-media")} generate, then drizzle-kit generate and migrate.`,
            }
      );
    }
  } else if (usesKysely) {
    add({
      name: "schema",
      status: "info",
      message: "check_setup doesn't connect to the database, so it can't see the tables.",
      fix: `${execCommand(pm, "better-media")} migrate  (prints "No migrations needed." when the tables are there; ask the user before applying to a non-local database).`,
    });
  } else if (usesMongo) {
    const called = files.some((f) => /\brunMigrations\s*\(/.test(f.content));
    add(
      called
        ? {
            name: "schema",
            status: "pass",
            message:
              "runMigrations() is called, so collections and indexes are created at startup.",
          }
        : {
            name: "schema",
            status: "warn",
            message:
              "MongoDB: runMigrations(database) isn't called anywhere, so indexes are never created.",
            fix: "Call `await runMigrations(database)` (from @better-media/core) once at startup.",
          }
    );
  }

  // Env vars (names only)
  const dotenv = await dotenvNames(root);
  const refs = envReferences(files);
  const missing = refs.filter((r) => !r.optional && !env[r.name] && !dotenv.names.has(r.name));
  const unsetOptional = refs.filter((r) => r.optional && !env[r.name] && !dotenv.names.has(r.name));
  if (missing.length) {
    add({
      name: "env",
      status: "fail",
      message: `Not set: ${missing.map((r) => `${r.name} (used in ${r.files.join(", ")})`).join("; ")}.`,
      fix: `Ask the user for the values and add them to ${stack.framework === "nextjs" ? ".env.local" : ".env"} or the deployment environment. Never print or commit secret values.`,
    });
  } else if (refs.length) {
    add({
      name: "env",
      status: "pass",
      message: `Every required environment variable is set${dotenv.files.length ? ` (checked ${["process env", ...dotenv.files].join(", ")})` : ""}.`,
    });
  }
  if (unsetOptional.length) {
    add({
      name: "env-optional",
      status: "info",
      message: `Optional and unset (defaults apply): ${unsetOptional.map((r) => r.name).join(", ")}.`,
    });
  }

  // System tools
  const tools = new Map<string, SystemTool>();
  for (const name of declared) {
    const tool = TOOLS[name];
    if (tool) tools.set(tool.binary, tool);
  }
  // ClamAV is only needed when the ClamAV scanner is used.
  if (tools.has("clamscan") && !files.some((f) => f.content.includes("ClamScanner")))
    tools.delete("clamscan");
  for (const tool of tools.values()) {
    const found = options.hasBinary ? await options.hasBinary(tool.binary) : null;
    add(
      found === null
        ? { name: tool.binary, status: "info", message: `${tool.name} not checked.` }
        : found
          ? { name: tool.binary, status: "pass", message: `${tool.name} is on PATH.` }
          : {
              name: tool.binary,
              status: "fail",
              message: `${tool.name} is not on PATH; the plugins that need it will fail at runtime.`,
              fix: `macOS: ${tool.install.macos} · Debian/Ubuntu: ${tool.install.debian} · Docker: ${tool.install.docker}`,
            }
    );
  }

  // Next.js bundling
  if (stack.framework === "nextjs") {
    const external = [
      ...([
        "@better-media/plugin-video-processing",
        "@better-media/plugin-video-streaming",
        "@better-media/plugin-audio-streaming",
      ].some((p) => declared.includes(p))
        ? ["fluent-ffmpeg"]
        : []),
      ...(declared.includes("@better-media/plugin-virus-scan") ? ["clamscan"] : []),
    ];
    if (external.length) {
      let nextConfig = "";
      for (const f of ["next.config.ts", "next.config.mjs", "next.config.js"]) {
        try {
          nextConfig = await fs.readFile(path.join(root, f), "utf8");
          break;
        } catch {
          // try next
        }
      }
      const missingExternal = external.filter(
        (p) => !nextConfig.includes(`"${p}"`) && !nextConfig.includes(`'${p}'`)
      );
      add(
        missingExternal.length
          ? {
              name: "next-config",
              status: "warn",
              message: `next.config doesn't keep ${missingExternal.join(", ")} out of the server bundle.`,
              fix: `Add ${JSON.stringify(missingExternal)} to serverExternalPackages in next.config.`,
            }
          : {
              name: "next-config",
              status: "pass",
              message: "next.config keeps native packages external.",
            }
      );
    }
  }

  return { projectRoot: root, checks, ok: !checks.some((c) => c.status === "fail") };
}

const ICON: Record<CheckStatus, string> = { pass: "✅", warn: "⚠️", fail: "❌", info: "ℹ️" };

export function renderSetupReport(report: SetupReport): string {
  const failed = report.checks.filter((c) => c.status === "fail").length;
  const warned = report.checks.filter((c) => c.status === "warn").length;
  return [
    `# Better Media setup check`,
    `Project: \`${report.projectRoot}\``,
    "",
    report.ok
      ? `**Ready**${warned ? ` (${warned} warning${warned > 1 ? "s" : ""})` : ""}. Nothing blocks running the app.`
      : `**${failed} problem${failed > 1 ? "s" : ""} to fix.** Fix them in order and run check_setup again.`,
    "",
    ...report.checks.map(
      (c) => `- ${ICON[c.status]} **${c.name}**: ${c.message}${c.fix ? `\n  - Fix: ${c.fix}` : ""}`
    ),
  ].join("\n");
}
