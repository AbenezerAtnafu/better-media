import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectStack } from "./detect";
import { buildSetupPlan, installCommands, renderSetupPlan } from "./plan";
import { buildAddPluginPlan } from "./plugin";
import { checkSetup, renderSetupReport, satisfies } from "./check";
import { renderFiles } from "./templates";
import { envReferences } from "./scan";

let dir: string;

async function write(file: string, content: string | object) {
  const target = path.join(dir, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, typeof content === "string" ? content : JSON.stringify(content));
}

/** A package in node_modules with the given version and package.json fields. */
async function installed(name: string, version: string, extra: object = {}) {
  await write(`node_modules/${name}/package.json`, { name, version, ...extra });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-mcp-setup-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("detectStack", () => {
  it("reads framework, package manager, layout and database from the project", async () => {
    await write("package.json", {
      dependencies: {
        next: "^15.1.0",
        "drizzle-orm": "^0.45.0",
        pg: "^8.0.0",
        "@aws-sdk/client-s3": "^3",
      },
      devDependencies: { typescript: "^5" },
    });
    await write("pnpm-lock.yaml", "");
    await fs.mkdir(path.join(dir, "src/app"), { recursive: true });

    const stack = await detectStack(path.join(dir, "src"));
    expect(stack).toMatchObject({
      root: dir,
      framework: "nextjs",
      nextMajor: 15,
      packageManager: "pnpm",
      typescript: true,
      srcDir: true,
      appDir: "src/app",
      database: "postgres",
      orm: "drizzle",
      storage: "s3",
      configFile: null,
    });
  });

  it("uses the Prisma datasource and runs Better Media through Kysely next to it", async () => {
    await write("package.json", { dependencies: { "@prisma/client": "^6", express: "^5" } });
    await write(
      "prisma/schema.prisma",
      'datasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}'
    );
    const stack = await detectStack(dir);
    expect(stack).toMatchObject({
      framework: "express",
      prisma: true,
      database: "mysql",
      orm: "kysely",
    });
  });

  it("needs .js imports under NodeNext and honours packageManager", async () => {
    await write("package.json", { packageManager: "bun@1.2.0", dependencies: { hono: "^4" } });
    await write(
      "tsconfig.json",
      '{ "compilerOptions": { "module": "NodeNext", /* c */ "moduleResolution": "NodeNext" } }'
    );
    const stack = await detectStack(dir);
    expect(stack).toMatchObject({ framework: "hono", packageManager: "bun", jsExtensions: true });
  });
});

describe("buildSetupPlan", () => {
  it("marks everything it had to assume, so the assistant confirms with the user", async () => {
    await write("package.json", { name: "empty" });
    const plan = await buildSetupPlan(dir);
    expect(plan.decisions.map((d) => [d.name, d.value, d.source])).toEqual([
      ["framework", "node", "default"],
      ["database", "postgres", "default"],
      ["orm", "kysely", "default"],
      ["storage", "filesystem", "default"],
      ["plugins", "validation", "default"],
      ["jobs", "memory", "default"],
    ]);
    const md = renderSetupPlan(plan);
    expect(md).toContain("**Confirm with the user before writing files:**");
    expect(md).toContain(
      'npm install @better-media/framework @better-media/core @better-media/adapter-db-kysely "kysely@^0.29.2" pg'
    );
    expect(md).toContain("npm install -D @better-media/cli @types/pg");
    expect(md).toContain("npx better-media migrate --yes");
    expect(md).toContain("Ask the user before applying to any database that isn't local");
    expect(md).toContain("uploads/");
  });

  it("builds a Next.js plan from the project and the user's choices", async () => {
    await write("package.json", {
      dependencies: { next: "^16.0.0", mongodb: "^6.8.0" },
      devDependencies: { typescript: "^5" },
    });
    await write("app/page.tsx", "");
    await write("lib/better-media/media.ts", "// existing");
    const plan = await buildSetupPlan(
      dir,
      { storage: "s3", plugins: ["validation", "video-streaming"] },
      { hasBinary: async () => true }
    );

    expect(plan.files.map((f) => [f.path, f.exists])).toEqual([
      ["media.config.ts", false],
      ["lib/better-media/database.ts", false],
      ["lib/better-media/media.ts", true],
      ["app/api/media/route.ts", false],
      ["app/api/media/[id]/route.ts", false],
      ["app/api/media/[id]/file/route.ts", false],
    ]);
    expect(plan.env.map((e) => e.name)).toEqual([
      "MONGODB_URI",
      "MONGODB_DB",
      "S3_BUCKET",
      "AWS_REGION",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "S3_ENDPOINT",
    ]);
    expect(plan.systemTools).toEqual([expect.objectContaining({ binary: "ffmpeg", found: true })]);
    const md = renderSetupPlan(plan);
    expect(md).not.toContain("Confirm with the user");
    expect(md).toContain("`lib/better-media/media.ts` (exists)");
    expect(md).toContain('serverExternalPackages: ["fluent-ffmpeg"]');
    expect(md).toContain("await runMigrations(database);");
    expect(md).toContain(".env.local");
    // mongodb is already installed; the driver range only matters when installing it.
    expect(md).not.toContain("mongodb@");
  });

  it("warns when a different config file already exists", async () => {
    await write("package.json", { dependencies: { express: "^5" } });
    await write("better-media.config.ts", "export default {}");
    const plan = await buildSetupPlan(dir);
    expect(plan.warnings.join("\n")).toContain("already has better-media.config.ts");
  });
});

describe("installCommands", () => {
  it("skips installed packages, splits dev dependencies and quotes ranges", () => {
    const deps = [
      { name: "a" },
      { name: "b", dev: true },
      { name: "c", range: "^5.0.0" },
      { name: "a" },
      { name: "d" },
    ];
    expect(installCommands("pnpm", deps, { d: "1" })).toEqual([
      'pnpm add a "c@^5.0.0"',
      "pnpm add -D b",
    ]);
    expect(installCommands("yarn", deps, {})).toEqual(['yarn add a "c@^5.0.0" d', "yarn add -D b"]);
    expect(installCommands("bun", [{ name: "b", dev: true }], {})).toEqual(["bun add -d b"]);
  });
});

describe("templates", () => {
  const input = {
    framework: "express" as const,
    database: "postgres" as const,
    orm: "drizzle" as const,
    postgresJs: false,
    storage: "filesystem" as const,
    plugins: ["validation" as const, "cloud" as const],
    jobs: "bullmq" as const,
    typescript: true,
    jsExtensions: true,
    libDir: "src/lib/better-media",
    routes: true,
  };

  it("keys Drizzle tables by Better Media model name and keeps the CLI config self-contained", () => {
    const files = Object.fromEntries(renderFiles(input).map((f) => [f.path, f.content]));
    expect(Object.keys(files)).toEqual([
      "media.config.ts",
      "src/lib/better-media/database.ts",
      "src/lib/better-media/media.ts",
      "src/lib/better-media/worker.ts",
      "src/routes/media.ts",
    ]);
    expect(files["src/lib/better-media/database.ts"]).toContain(
      "media_versions: tables.mediaVersions,"
    );
    expect(files["src/lib/better-media/database.ts"]).toContain('from "./better-media-schema.js"');
    expect(files["media.config.ts"]).not.toMatch(/from "\./);
    expect(files["media.config.ts"]).toContain(
      'schemaOutput: "src/lib/better-media/better-media-schema.ts"'
    );
    expect(files["src/lib/better-media/media.ts"]).toContain("plugins: reporter.wrap([");
    expect(files["src/routes/media.ts"]).toContain('from "../lib/better-media/media.js"');
    // The adapter classes, not the factories: the factories in 0.10.0 and earlier break database.delete().
    expect(files["src/lib/better-media/database.ts"]).toContain("new DrizzleDbAdapter(db, {");
    // Unique keys, and rejected uploads are removed from storage.
    expect(files["src/routes/media.ts"]).toContain("key: uploadKey(req.file.originalname),");
    expect(files["src/routes/media.ts"]).toContain("await media.files.delete(err.recordId)");
    expect(files["src/lib/better-media/media.ts"]).toContain('return "originals/" + randomUUID()');
    // Filesystem storage has no URLs, so the file route sends bytes.
    expect(files["src/routes/media.ts"]).toContain("media.files.download");
  });

  it("writes JavaScript without type syntax", () => {
    const files = renderFiles({
      ...input,
      framework: "nextjs",
      typescript: false,
      jsExtensions: false,
      appDir: "app",
      nextMajor: 16,
    });
    const media = files.find((f) => f.path.endsWith("media.js"))!.content;
    expect(media).not.toMatch(/as unknown|: string|import type/);
    expect(files.find((f) => f.path === "app/api/media/[id]/route.js")!.content).toContain(
      "export async function GET(_request, { params }) {"
    );
  });
});

describe("checkSetup", () => {
  async function workingProject() {
    await write("package.json", {
      dependencies: {
        express: "^5",
        "@better-media/framework": "^0.11.0",
        "@better-media/core": "^0.11.0",
        "@better-media/adapter-db-kysely": "^0.10.0",
        "@better-media/plugin-video-streaming": "^0.10.0",
        kysely: "^0.29.0",
        pg: "^8",
        "fluent-ffmpeg": "^2",
      },
    });
    await installed("@better-media/framework", "0.11.0");
    await installed("@better-media/core", "0.11.0");
    await installed("@better-media/adapter-db-kysely", "0.10.0", {
      peerDependencies: { "@better-media/framework": ">=0.9.0" },
      dependencies: { kysely: "^0.29.2" },
    });
    await installed("@better-media/plugin-video-streaming", "0.10.0");
    await installed("kysely", "0.29.5");
    await installed("pg", "8.16.0");
    await installed("fluent-ffmpeg", "2.1.3");
    await write(
      "media.config.ts",
      'export default { createDatabase: () => null, dialect: "postgres" };'
    );
    await write(
      "src/lib/better-media/media.ts",
      `import { createBetterMedia } from "@better-media/framework";
const bucket = process.env.S3_BUCKET ?? "";
const dir = process.env.MEDIA_UPLOAD_DIR ?? "./uploads";
export const media = createBetterMedia({} as never);`
    );
    await write(".env", "S3_BUCKET=super-secret-bucket-value\n");
  }

  it("passes a working project without reading secret values into the report", async () => {
    await workingProject();
    const report = await checkSetup(dir, { hasBinary: async () => true, env: {} });
    const md = renderSetupReport(report);
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => [c.name, c.status])).toEqual([
      ["packages", "pass"],
      ["installed", "pass"],
      ["versions", "pass"],
      ["dependencies", "pass"],
      ["config", "pass"],
      ["instance", "pass"],
      ["schema", "info"],
      ["env", "pass"],
      ["env-optional", "info"],
      ["ffmpeg", "pass"],
    ]);
    expect(md).toContain("MEDIA_UPLOAD_DIR");
    expect(md).not.toContain("super-secret-bucket-value");
  });

  it("reports each problem with a fix", async () => {
    await workingProject();
    await write(".env", "S3_BUCKET=\n");
    await installed("@better-media/adapter-db-kysely", "0.10.0", {
      peerDependencies: { "@better-media/framework": ">=0.12.0" },
      dependencies: { kysely: "^0.29.2" },
    });
    await installed("kysely", "0.30.1");
    await fs.rm(path.join(dir, "node_modules/pg"), { recursive: true });
    await fs.rm(path.join(dir, "node_modules/@better-media/plugin-video-streaming"), {
      recursive: true,
    });

    const report = await checkSetup(dir, { hasBinary: async () => false, env: {} });
    const failed = Object.fromEntries(
      report.checks.filter((c) => c.status === "fail").map((c) => [c.name, `${c.message} ${c.fix}`])
    );
    expect(report.ok).toBe(false);
    expect(failed.installed).toContain("@better-media/plugin-video-streaming");
    expect(failed.versions).toContain("needs framework >=0.12.0");
    expect(failed["driver-versions"]).toContain(
      "kysely 0.30.1 (@better-media/adapter-db-kysely supports ^0.29.2)"
    );
    expect(failed.dependencies).toContain("pg or mysql2 or better-sqlite3");
    expect(failed.env).toContain("S3_BUCKET (used in src/lib/better-media/media.ts)");
    expect(failed.ffmpeg).toContain("brew install ffmpeg");
  });

  it("fails a project without Better Media and points at setup_plan", async () => {
    await write("package.json", { dependencies: { express: "^5" } });
    const report = await checkSetup(dir, { env: {} });
    expect(report.checks.filter((c) => c.status === "fail").map((c) => c.name)).toEqual([
      "packages",
      "config",
      "instance",
    ]);
  });
});

describe("satisfies", () => {
  it.each([
    ["0.11.0", ">=0.9.0", true],
    ["0.8.9", ">=0.9.0", false],
    ["0.29.10", "^0.29.2", true],
    ["0.30.0", "^0.29.2", false],
    ["6.20.0", "^6.8.0", true],
    ["7.0.0", "^6.8.0", false],
    ["1.2.3", "workspace:*", null],
  ])("%s in %s → %s", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });
});

describe("envReferences", () => {
  it("treats empty-string fallbacks as required", () => {
    const refs = envReferences([
      {
        path: "a.ts",
        content:
          'process.env.A ?? ""; process.env.B ?? "x"; process.env.C || undefined; process.env.D; process.env.NODE_ENV',
      },
    ]);
    expect(refs.map((r) => [r.name, r.optional])).toEqual([
      ["A", false],
      ["B", true],
      ["C", true],
      ["D", false],
    ]);
  });
});

describe("buildAddPluginPlan", () => {
  it("gives the import and plugins entry for the file that creates the instance", async () => {
    await write("package.json", {
      dependencies: { next: "^16", "@better-media/framework": "^0.11.0" },
    });
    await write(
      "src/lib/media.ts",
      'import { createBetterMedia } from "@better-media/framework";\ncreateBetterMedia({ plugins: [] } as never);'
    );
    const md = await buildAddPluginPlan(dir, "audio-streaming", { hasBinary: async () => false });
    expect(md).toContain("## 2. Add it to `src/lib/media.ts`");
    expect(md).toContain(
      'import { audioStreamingPlugin } from "@better-media/plugin-audio-streaming";'
    );
    expect(md).toContain("audioStreamingPlugin(),");
    expect(md).toContain("npm install @better-media/plugin-audio-streaming fluent-ffmpeg");
    expect(md).toContain("ffmpeg is **not** on PATH");
    expect(md).toContain('Add "fluent-ffmpeg" to `serverExternalPackages`');
  });

  it("wraps the plugins for the cloud reporter and says when a plugin is already there", async () => {
    await write("package.json", { dependencies: { express: "^5" } });
    await write(
      "lib/media.ts",
      'import { createBetterMedia } from "@better-media/framework";\nimport { validationPlugin } from "@better-media/plugin-validation";\ncreateBetterMedia({} as never);'
    );
    const cloud = await buildAddPluginPlan(dir, "cloud");
    expect(cloud).toContain("plugins: reporter.wrap([");
    expect(cloud).toContain("BETTER_MEDIA_API_KEY=");
    expect(await buildAddPluginPlan(dir, "validation")).toContain(
      "already imports @better-media/plugin-validation"
    );
  });
});
