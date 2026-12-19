import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";

/** Config file names the Better Media CLI looks for, in order. */
export const CONFIG_CANDIDATES = [
  "media.config.ts",
  "media.config.js",
  "better-media.config.ts",
  "better-media.config.js",
] as const;

/** Packages whose docs page an assistant should read before working with them. */
const PACKAGE_DOCS: Record<string, string> = {
  "@better-media/framework": "architecture/api",
  "@better-media/cli": "architecture/cli",
  "@better-media/plugin-validation": "plugins/validation",
  "@better-media/plugin-virus-scan": "plugins/virus-scan",
  "@better-media/plugin-media-processing": "plugins/media-processing",
  "@better-media/plugin-video-streaming": "plugins/video-streaming",
  "@better-media/plugin-audio-streaming": "plugins/audio-streaming",
  "@better-media/plugin-cloud": "plugins/cloud",
  "@better-media/adapter-storage-s3": "storage/s3",
  "@better-media/adapter-storage-filesystem": "storage/filesystem",
  "@better-media/adapter-storage-memory": "storage/memory",
  "@better-media/mongodb-adapter": "database/mongodb",
  "@better-media/adapter-db-kysely": "database",
  "@better-media/adapter-db-drizzle": "database/tooling/drizzle",
  "@better-media/adapter-jobs-bullmq": "architecture/jobs",
};

const NEEDS_FFMPEG = new Set([
  "@better-media/plugin-video-streaming",
  "@better-media/plugin-audio-streaming",
  "@better-media/plugin-video-processing",
]);

const MAX_CONFIG_CHARS = 20_000;

export interface InstalledPackage {
  name: string;
  /** Range from package.json. */
  declared: string;
  /** Version found in node_modules, or null if it isn't installed. */
  installed: string | null;
  /** Docs page slug for this package, if there is one. */
  docs?: string;
}

export interface ProjectInfo {
  projectRoot: string;
  packages: InstalledPackage[];
  config: {
    path: string;
    /** Names imported from @better-media/* packages, grouped by package. */
    imports: Record<string, string[]>;
    content: string;
    truncated: boolean;
  } | null;
  /** Whether the ffmpeg binary is on PATH; only checked when a package needs it. */
  ffmpeg?: boolean;
  /** Version of the docs this server ships. */
  docsVersion: string;
  warnings: string[];
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Nearest directory at or above `start` that has a package.json. */
export async function findProjectRoot(start: string): Promise<string | null> {
  let dir = path.resolve(start);
  for (;;) {
    if (await exists(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Version of a dependency as installed, looking in node_modules up the tree. */
async function installedVersion(root: string, name: string): Promise<string | null> {
  let dir = root;
  for (;;) {
    const pkg = await readJson<{ version?: string }>(
      path.join(dir, "node_modules", name, "package.json")
    );
    if (pkg?.version) return pkg.version;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `import { a, b as c } from "@better-media/x"` → { "@better-media/x": ["a", "b"] } */
export function betterMediaImports(source: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const re = /import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["'](@better-media\/[^"']+)["']/g;
  for (const m of source.matchAll(re)) {
    const clause = m[1]!;
    const names: string[] = [];
    const named = /\{([\s\S]*?)\}/.exec(clause);
    if (named) {
      for (const part of named[1]!.split(",")) {
        const name = part
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)[0]!
          .trim();
        if (name) names.push(name);
      }
    }
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause.trim());
    if (def) names.push(def[1]!);
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (ns) names.push(`* as ${ns[1]}`);
    const list = (result[m[2]!] ??= []);
    for (const n of names) if (!list.includes(n)) list.push(n);
  }
  return result;
}

function hasFfmpeg(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("ffmpeg", ["-version"], { timeout: 5000 }, (err) => resolve(!err));
  });
}

/**
 * Read-only summary of a project's Better Media setup. Reads package.json,
 * node_modules and the config file as text; never executes project code.
 */
export async function inspectProject(
  start: string,
  docsVersion: string,
  options: { checkFfmpeg?: () => Promise<boolean> } = {}
): Promise<ProjectInfo> {
  const root = await findProjectRoot(start);
  if (!root) throw new Error(`No package.json found at or above ${path.resolve(start)}.`);

  const warnings: string[] = [];
  const pkg =
    (await readJson<{
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }>(path.join(root, "package.json"))) ?? {};
  const deps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };

  const packages: InstalledPackage[] = await Promise.all(
    Object.entries(deps)
      .filter(([name]) => name.startsWith("@better-media/"))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(async ([name, declared]) => ({
        name,
        declared,
        installed: await installedVersion(root, name),
        ...(PACKAGE_DOCS[name] ? { docs: PACKAGE_DOCS[name] } : {}),
      }))
  );

  if (packages.length === 0) {
    warnings.push("No @better-media/* packages in package.json.");
  }
  for (const p of packages) {
    if (p.installed === null) {
      warnings.push(
        `${p.name} is in package.json but not installed. Run your package manager's install.`
      );
    }
  }

  let config: ProjectInfo["config"] = null;
  for (const candidate of CONFIG_CANDIDATES) {
    const file = path.join(root, candidate);
    if (!(await exists(file))) continue;
    const source = await fs.readFile(file, "utf8");
    config = {
      path: file,
      imports: betterMediaImports(source),
      content: source.slice(0, MAX_CONFIG_CHARS),
      truncated: source.length > MAX_CONFIG_CHARS,
    };
    break;
  }
  if (!config && packages.length > 0) {
    warnings.push(
      `No config file found in ${root} (looked for ${CONFIG_CANDIDATES.join(", ")}). ` +
        "The CLI needs one for migrations and sync."
    );
  }

  let ffmpeg: boolean | undefined;
  if (packages.some((p) => NEEDS_FFMPEG.has(p.name))) {
    ffmpeg = await (options.checkFfmpeg ?? hasFfmpeg)();
    if (!ffmpeg) {
      warnings.push(
        "A streaming or video plugin is installed but ffmpeg is not on PATH. Transcoding will fail with ffmpeg-not-found."
      );
    }
  }

  return {
    projectRoot: root,
    packages,
    config,
    ...(ffmpeg === undefined ? {} : { ffmpeg }),
    docsVersion,
    warnings,
  };
}
