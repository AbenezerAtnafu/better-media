/* global console, process */
/**
 * Proves the setup templates work: renders every framework × database combination (with storage,
 * plugins and jobs rotated through), then
 *   - type-checks the TypeScript output against the real packages,
 *   - syntax-checks the JavaScript output,
 *   - loads each media.config with the real better-media CLI, and runs `generate` for Drizzle.
 *
 * Runs from dist, so build first. Output goes under node_modules/.cache so lint and format skip it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderFiles } from "../dist/index.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(pkgDir, "node_modules/.cache/better-media-template-check");
const bin = (name) => path.join(pkgDir, "node_modules/.bin", name);
const cliEntry = path.join(pkgDir, "node_modules/@better-media/cli/dist/index.js");

const FRAMEWORKS = ["nextjs", "express", "hono", "nestjs", "node"];
const DATABASES = [
  { database: "postgres", orm: "kysely" },
  { database: "mysql", orm: "kysely" },
  { database: "sqlite", orm: "kysely" },
  { database: "postgres", orm: "drizzle" },
  { database: "postgres", orm: "drizzle", postgresJs: true },
  { database: "mysql", orm: "drizzle" },
  { database: "sqlite", orm: "drizzle" },
  { database: "mongodb", orm: "kysely" },
  { database: "memory", orm: "kysely" },
];
const STORAGES = ["s3", "gcs", "filesystem", "memory"];
const ALL_PLUGINS = [
  "validation",
  "virus-scan",
  "media-processing",
  "video-processing",
  "video-streaming",
  "audio-streaming",
  "cloud",
];

/** @type {{ name: string, group: "dom" | "node" | "nodenext" | "js", input: object }[]} */
const cases = [];
let i = 0;
for (const framework of FRAMEWORKS) {
  for (const db of DATABASES) {
    const name = `${framework}-${db.database}-${db.orm}${db.postgresJs ? "-pgjs" : ""}`;
    cases.push({
      name,
      group: framework === "nextjs" ? "dom" : "node",
      input: {
        framework,
        database: db.database,
        orm: db.orm,
        postgresJs: !!db.postgresJs,
        storage: STORAGES[i % STORAGES.length],
        plugins: i % 2 === 0 ? ALL_PLUGINS : i % 3 === 0 ? [] : ["validation", "cloud"],
        jobs: i % 3 === 1 ? "bullmq" : "memory",
        typescript: true,
        jsExtensions: false,
        libDir:
          framework === "nestjs"
            ? "src/better-media"
            : i % 2
              ? "lib/better-media"
              : "src/lib/better-media",
        appDir: i % 2 ? "app" : "src/app",
        nextMajor: i % 4 === 0 ? 14 : 16,
        routes: i % 5 !== 4,
      },
    });
    i++;
  }
}
// Every storage with every framework that streams or redirects differently.
for (const framework of ["nextjs", "express", "hono", "nestjs"]) {
  for (const storage of STORAGES) {
    cases.push({
      name: `${framework}-storage-${storage}`,
      group: framework === "nextjs" ? "dom" : "node",
      input: {
        framework,
        database: "postgres",
        orm: "kysely",
        postgresJs: false,
        storage,
        plugins: ["validation"],
        jobs: "memory",
        typescript: true,
        jsExtensions: false,
        libDir: framework === "nestjs" ? "src/better-media" : "src/lib/better-media",
        appDir: "src/app",
        nextMajor: 16,
        routes: true,
      },
    });
  }
}
// NodeNext ESM projects (relative imports need .js).
for (const framework of ["express", "hono", "nestjs", "node"]) {
  cases.push({
    name: `${framework}-nodenext`,
    group: "nodenext",
    input: {
      framework,
      database: "postgres",
      orm: "drizzle",
      postgresJs: false,
      storage: "s3",
      plugins: ALL_PLUGINS,
      jobs: "bullmq",
      typescript: true,
      jsExtensions: true,
      libDir: framework === "nestjs" ? "src/better-media" : "src/lib/better-media",
      routes: true,
    },
  });
}
// JavaScript projects.
for (const framework of ["nextjs", "express", "hono", "node"]) {
  cases.push({
    name: `${framework}-js`,
    group: "js",
    input: {
      framework,
      database: "postgres",
      orm: "kysely",
      postgresJs: false,
      storage: "filesystem",
      plugins: ALL_PLUGINS,
      jobs: "bullmq",
      typescript: false,
      jsExtensions: framework !== "nextjs",
      libDir: "src/lib/better-media",
      appDir: "src/app",
      nextMajor: 16,
      routes: true,
    },
  });
}

// Run the generated routes: upload, read, download, reject, delete.
for (const framework of ["express", "hono", "nextjs"]) {
  cases.push({
    name: `${framework}-runtime`,
    group: "runtime",
    input: {
      framework,
      database: "memory",
      orm: "kysely",
      postgresJs: false,
      storage: "memory",
      plugins: ["validation"],
      jobs: "memory",
      typescript: true,
      jsExtensions: false,
      libDir: "src/lib/better-media",
      appDir: "src/app",
      nextMajor: 16,
      routes: true,
    },
  });
}

fs.rmSync(outDir, { recursive: true, force: true });
for (const c of cases) {
  const dir = path.join(outDir, c.group, c.name);
  for (const file of renderFiles(c.input)) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
  if (c.group === "js" || c.group === "nodenext") {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  }
}

const failures = [];

// 1. The CLI loads every TypeScript config; Drizzle configs also generate their tables.
for (const c of cases.filter((c) => c.group !== "js" && c.group !== "runtime")) {
  const dir = path.join(outDir, c.group, c.name);
  const run = (args) =>
    spawnSync(process.execPath, [cliEntry, ...args, "--cwd", dir], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "postgres://user:pass@127.0.0.1:1/none" },
    });
  const loaded = run(["config"]);
  if (loaded.status !== 0) {
    failures.push(`${c.name}: better-media config failed\n${loaded.stderr || loaded.stdout}`);
    continue;
  }
  if (
    c.input.orm === "drizzle" &&
    c.input.database !== "mongodb" &&
    c.input.database !== "memory"
  ) {
    // better-sqlite3 needs its native build, which this repo doesn't run: generate SQLite tables
    // through a config with a stand-in connection. The real config was loaded above.
    let args = ["generate"];
    if (c.input.database === "sqlite") {
      const alt = path.join(dir, "generate.config.mjs");
      fs.writeFileSync(
        alt,
        `import { drizzleAdapter } from "@better-media/adapter-db-drizzle";
import { schema as bmSchema } from "@better-media/core";
export default {
  dialect: "sqlite",
  schemaOutput: ${JSON.stringify(`${c.input.libDir}/better-media-schema.ts`)},
  createDatabase: () => drizzleAdapter({}, { config: { provider: "sqlite" }, schema: {}, bmSchema }),
};
`
      );
      args = ["generate", "--config", "generate.config.mjs"];
    }
    const generated = run(args);
    const schema = path.join(dir, c.input.libDir, "better-media-schema.ts");
    if (generated.status !== 0 || !fs.existsSync(schema)) {
      failures.push(
        `${c.name}: better-media generate failed\n${generated.stderr || generated.stdout}`
      );
    }
  }
}

// 2. Type-check each TypeScript group in one program.
const base = {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  esModuleInterop: true,
  experimentalDecorators: true,
  emitDecoratorMetadata: true,
  target: "ES2022",
  noUnusedLocals: true,
};
const groups = {
  dom: {
    ...base,
    module: "ESNext",
    moduleResolution: "Bundler",
    lib: ["ES2022", "DOM", "DOM.Iterable"],
    jsx: "preserve",
  },
  node: { ...base, module: "ESNext", moduleResolution: "Bundler", lib: ["ES2022"] },
  nodenext: { ...base, module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2022"] },
};
for (const [group, compilerOptions] of Object.entries(groups)) {
  const dir = path.join(outDir, group);
  if (!fs.existsSync(dir)) continue;
  fs.writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          ...compilerOptions,
          typeRoots: [path.join(pkgDir, "node_modules/@types")],
        },
        include: ["**/*.ts"],
        exclude: ["**/generate.config.mjs"],
      },
      null,
      2
    )
  );
  try {
    execFileSync(bin("tsc"), ["-p", dir], { encoding: "utf8", stdio: "pipe" });
  } catch (err) {
    failures.push(`type errors in ${group} templates:\n${err.stdout || err.message}`);
  }
}

// 3. JavaScript output parses as ES modules.
for (const c of cases.filter((c) => c.group === "js")) {
  const dir = path.join(outDir, c.group, c.name);
  for (const file of renderFiles(c.input)) {
    const res = spawnSync(process.execPath, ["--check", path.join(dir, file.path)], {
      encoding: "utf8",
    });
    if (res.status !== 0) failures.push(`${c.name}/${file.path}: ${res.stderr}`);
  }
}

// 4. The generated routes work at runtime.
const smoke = fs.readFileSync(path.join(pkgDir, "scripts/smoke.template.ts"), "utf8");
for (const c of cases.filter((c) => c.group === "runtime")) {
  const dir = path.join(outDir, c.group, c.name);
  fs.writeFileSync(path.join(dir, "smoke.ts"), smoke.replace("__FRAMEWORK__", c.input.framework));
  const res = spawnSync(bin("tsx"), ["smoke.ts"], { cwd: dir, encoding: "utf8" });
  if (res.status !== 0 || !res.stdout.includes("ok")) {
    failures.push(`${c.name}: runtime smoke test failed\n${res.stderr || res.stdout}`);
  }
}

if (failures.length) {
  console.error(failures.join("\n\n"));
  console.error(`\n${failures.length} template check(s) failed (${cases.length} setups).`);
  process.exit(1);
}
console.log(
  `Template check passed: ${cases.length} setups type-checked and loaded by the CLI, Drizzle tables generated, and routes run for Express, Hono and Next.js.`
);
