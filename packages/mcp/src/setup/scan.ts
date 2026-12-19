import fs from "node:fs/promises";
import path from "node:path";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  ".vercel",
  "dist",
  "build",
  "out",
  "coverage",
  ".output",
  ".nuxt",
  "better-media-migrations",
]);
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const MAX_FILES = 3000;
const MAX_BYTES = 256 * 1024;

export interface SourceFile {
  /** Relative to the project root, forward slashes. */
  path: string;
  content: string;
}

/** Source files that import a `@better-media/*` package. Bounded, skips build output and node_modules. */
export async function findBetterMediaFiles(root: string): Promise<SourceFile[]> {
  const found: SourceFile[] = [];
  let seen = 0;
  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) await walk(full);
        continue;
      }
      if (
        !entry.isFile() ||
        !SOURCE_EXT.test(entry.name) ||
        entry.name.includes(".spec.") ||
        entry.name.includes(".test.")
      ) {
        continue;
      }
      seen++;
      try {
        const stat = await fs.stat(full);
        if (stat.size > MAX_BYTES) continue;
        const content = await fs.readFile(full, "utf8");
        if (content.includes("@better-media/")) {
          found.push({ path: path.relative(root, full).split(path.sep).join("/"), content });
        }
      } catch {
        // unreadable file: skip
      }
    }
  }
  await walk(root);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** The file that calls `createBetterMedia(`, preferring non-config files. */
export function findInstanceFile(files: SourceFile[]): SourceFile | null {
  const candidates = files.filter((f) => /\bcreateBetterMedia\s*\(/.test(f.content));
  return (
    candidates.find((f) => !/(^|\/)(better-)?media\.config\.[jt]s$/.test(f.path)) ??
    candidates[0] ??
    null
  );
}

export interface EnvReference {
  name: string;
  /** Referenced with a non-empty fallback (`?? "x"`, `|| undefined`), so it can be left unset. */
  optional: boolean;
  files: string[];
}

/** `process.env.NAME` references in the given files. */
export function envReferences(files: SourceFile[]): EnvReference[] {
  const refs = new Map<string, EnvReference>();
  const re = /process\.env\.([A-Z_][A-Z0-9_]*)(\s*(\?\?|\|\|)\s*("")?)?/g;
  for (const file of files) {
    for (const m of file.content.matchAll(re)) {
      const name = m[1]!;
      if (name === "NODE_ENV") continue;
      const optional = !!m[3] && !m[4];
      const ref = refs.get(name);
      if (ref) {
        // Required anywhere means required.
        ref.optional &&= optional;
        if (!ref.files.includes(file.path)) ref.files.push(file.path);
      } else {
        refs.set(name, { name, optional, files: [file.path] });
      }
    }
  }
  return [...refs.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Names defined in the project's dotenv files. Values are never read into the result. */
export async function dotenvNames(root: string): Promise<{ names: Set<string>; files: string[] }> {
  const names = new Set<string>();
  const files: string[] = [];
  for (const file of [".env", ".env.local", ".env.development", ".env.development.local"]) {
    let content: string;
    try {
      content = await fs.readFile(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    files.push(file);
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      // An empty value counts as unset.
      if (m && m[2]!.trim() !== "" && m[2]!.trim() !== '""' && m[2]!.trim() !== "''")
        names.add(m[1]!);
    }
  }
  return { names, files };
}
