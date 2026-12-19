import fs from "node:fs/promises";
import path from "node:path";
import { CONFIG_CANDIDATES, findProjectRoot } from "../project";
import type { DatabaseKind, Framework, Orm, PackageManager, StorageKind } from "./catalog";

export interface PackageJson {
  name?: string;
  type?: string;
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** What the project already uses, read from package.json, lockfiles and tsconfig. Never runs project code. */
export interface DetectedStack {
  root: string;
  framework: Framework | null;
  /** Major version of Next.js, when the project uses it. */
  nextMajor?: number;
  packageManager: PackageManager;
  typescript: boolean;
  /** Relative imports need a `.js` extension (NodeNext/Node16 module resolution). */
  jsExtensions: boolean;
  /** `src/` exists. */
  srcDir: boolean;
  /** Next.js App Router directory, relative to root (`app` or `src/app`). */
  appDir?: string;
  database: DatabaseKind | null;
  orm: Orm | null;
  /** Drizzle with the `postgres` (postgres.js) driver instead of `pg`. */
  postgresJs: boolean;
  /** Prisma is in use. Better Media runs alongside it through Kysely. */
  prisma: boolean;
  storage: StorageKind | null;
  /** Config file the CLI will load, relative to root. */
  configFile: string | null;
  /** All dependencies, dev included. */
  deps: Record<string, string>;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return null;
  }
}

function majorOf(range: string | undefined): number | undefined {
  const m = range?.match(/(\d+)/);
  return m ? Number(m[1]) : undefined;
}

export function detectFramework(deps: Record<string, string>): Framework | null {
  if ("next" in deps) return "nextjs";
  if ("@nestjs/core" in deps || "@nestjs/common" in deps) return "nestjs";
  if ("hono" in deps) return "hono";
  if ("express" in deps) return "express";
  return null;
}

async function detectPackageManager(root: string, pkg: PackageJson): Promise<PackageManager> {
  const declared = pkg.packageManager?.split("@")[0];
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") {
    return declared;
  }
  // Lockfiles can sit in a monorepo root above the project.
  let dir = root;
  for (;;) {
    if (await exists(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
    if (await exists(path.join(dir, "bun.lockb"))) return "bun";
    if (await exists(path.join(dir, "bun.lock"))) return "bun";
    if (await exists(path.join(dir, "yarn.lock"))) return "yarn";
    if (await exists(path.join(dir, "package-lock.json"))) return "npm";
    const parent = path.dirname(dir);
    if (parent === dir) return "npm";
    dir = parent;
  }
}

async function detectPrismaProvider(root: string): Promise<DatabaseKind | null> {
  for (const file of ["prisma/schema.prisma", "schema.prisma"]) {
    const source = await readText(path.join(root, file));
    const m = source?.match(/datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(\w+)"/);
    if (!m) continue;
    if (m[1] === "postgresql" || m[1] === "cockroachdb") return "postgres";
    if (m[1] === "mysql") return "mysql";
    if (m[1] === "sqlite") return "sqlite";
    if (m[1] === "mongodb") return "mongodb";
  }
  return null;
}

function sqlFromDrivers(deps: Record<string, string>): DatabaseKind | null {
  if ("pg" in deps || "postgres" in deps || "@neondatabase/serverless" in deps) return "postgres";
  if ("mysql2" in deps) return "mysql";
  if ("better-sqlite3" in deps) return "sqlite";
  return null;
}

/** True when tsconfig uses NodeNext/Node16 resolution, where relative imports need `.js`. */
async function needsJsExtensions(root: string): Promise<boolean> {
  const source = await readText(path.join(root, "tsconfig.json"));
  if (!source) return false;
  const m =
    source.match(/"moduleResolution"\s*:\s*"(\w+)"/i) ?? source.match(/"module"\s*:\s*"(\w+)"/i);
  return !!m && /^node(16|next)$/i.test(m[1]!);
}

export async function detectStack(start: string): Promise<DetectedStack> {
  const root = await findProjectRoot(start);
  if (!root) throw new Error(`No package.json found at or above ${path.resolve(start)}.`);

  const pkgText = await readText(path.join(root, "package.json"));
  let pkg: PackageJson = {};
  try {
    pkg = JSON.parse(pkgText ?? "{}") as PackageJson;
  } catch {
    throw new Error(`${path.join(root, "package.json")} is not valid JSON.`);
  }
  const deps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };

  const framework = detectFramework(deps);
  const srcDir = await exists(path.join(root, "src"));
  let appDir: string | undefined;
  if (framework === "nextjs") {
    if (await exists(path.join(root, "src/app"))) appDir = "src/app";
    else if (await exists(path.join(root, "app"))) appDir = "app";
    else appDir = srcDir ? "src/app" : "app";
  }

  const prisma = "@prisma/client" in deps || "prisma" in deps;
  let database: DatabaseKind | null = null;
  let orm: Orm | null = null;
  if ("drizzle-orm" in deps) {
    database = sqlFromDrivers(deps);
    orm = "drizzle";
  } else if ("mongodb" in deps || "mongoose" in deps) {
    database = "mongodb";
  } else if (prisma) {
    database = await detectPrismaProvider(root);
    orm = database === "mongodb" ? null : "kysely";
  } else {
    database = sqlFromDrivers(deps);
    if (database || "kysely" in deps) orm = "kysely";
  }

  let storage: StorageKind | null = null;
  if (Object.keys(deps).some((d) => d.startsWith("@aws-sdk/"))) storage = "s3";
  else if ("@google-cloud/storage" in deps) storage = "gcs";

  let configFile: string | null = null;
  for (const candidate of CONFIG_CANDIDATES) {
    if (await exists(path.join(root, candidate))) {
      configFile = candidate;
      break;
    }
  }

  return {
    root,
    framework,
    ...(framework === "nextjs" ? { nextMajor: majorOf(deps.next) } : {}),
    packageManager: await detectPackageManager(root, pkg),
    typescript: "typescript" in deps || (await exists(path.join(root, "tsconfig.json"))),
    jsExtensions: await needsJsExtensions(root),
    srcDir,
    ...(appDir ? { appDir } : {}),
    database,
    orm,
    postgresJs: orm === "drizzle" && "postgres" in deps && !("pg" in deps),
    prisma,
    storage,
    configFile,
    deps,
  };
}
