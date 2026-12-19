import fs from "node:fs/promises";
import path from "node:path";
import {
  BASE_DEPS,
  BULLMQ_INFO,
  DATABASES,
  FRAMEWORK_DEPS,
  FRAMEWORKS,
  JOBS,
  ORMS,
  PLUGIN_INFO,
  PLUGINS,
  STORAGE_INFO,
  STORAGES,
  databaseInfo,
  type DatabaseKind,
  type Dependency,
  type EnvVar,
  type Framework,
  type JobsKind,
  type Orm,
  type PackageManager,
  type PluginId,
  type StorageKind,
  type SystemTool,
} from "./catalog";
import { detectStack, type DetectedStack } from "./detect";
import { renderFiles, schemaFile, type GeneratedFile, type TemplateInput } from "./templates";

export interface SetupChoices {
  framework?: Framework;
  database?: DatabaseKind;
  orm?: Orm;
  storage?: StorageKind;
  plugins?: PluginId[];
  jobs?: JobsKind;
  /** Generate HTTP routes. Default true. */
  routes?: boolean;
}

export interface Decision {
  name: string;
  value: string;
  /** `you`: passed in; `detected`: read from the project; `default`: assumed, confirm with the user. */
  source: "you" | "detected" | "default";
  options: string[];
  note?: string;
}

export interface PlannedFile extends GeneratedFile {
  /** The file is already there: merge instead of overwriting. */
  exists: boolean;
}

export interface Step {
  title: string;
  body: string;
}

export interface SetupPlan {
  projectRoot: string;
  decisions: Decision[];
  files: PlannedFile[];
  env: EnvVar[];
  steps: Step[];
  systemTools: (SystemTool & { found: boolean | null })[];
  warnings: string[];
}

export interface PlanOptions {
  /** Look a binary up on PATH (injected in tests). */
  hasBinary?: (binary: string) => Promise<boolean>;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Package manager commands
// ---------------------------------------------------------------------------

export function installCommand(pm: PackageManager, names: string[], dev = false): string {
  const list = names.join(" ");
  switch (pm) {
    case "pnpm":
      return `pnpm add ${dev ? "-D " : ""}${list}`;
    case "yarn":
      return `yarn add ${dev ? "-D " : ""}${list}`;
    case "bun":
      return `bun add ${dev ? "-d " : ""}${list}`;
    default:
      return `npm install ${dev ? "-D " : ""}${list}`;
  }
}

export function execCommand(pm: PackageManager, bin: string): string {
  switch (pm) {
    case "pnpm":
      return `pnpm exec ${bin}`;
    case "yarn":
      return `yarn ${bin}`;
    case "bun":
      return `bunx ${bin}`;
    default:
      return `npx ${bin}`;
  }
}

/** Install commands for the dependencies the project doesn't have yet. */
export function installCommands(
  pm: PackageManager,
  deps: Dependency[],
  installed: Record<string, string>
): string[] {
  const seen = new Set<string>();
  const runtime: string[] = [];
  const dev: string[] = [];
  for (const d of deps) {
    if (seen.has(d.name) || d.name in installed) continue;
    seen.add(d.name);
    // Quote ranges so shells don't read `^` or `>`.
    (d.dev ? dev : runtime).push(d.range ? `"${d.name}@${d.range}"` : d.name);
  }
  return [
    ...(runtime.length ? [installCommand(pm, runtime)] : []),
    ...(dev.length ? [installCommand(pm, dev, true)] : []),
  ];
}

function fence(lang: string, code: string): string {
  return `\`\`\`${lang}\n${code.trimEnd()}\n\`\`\``;
}

function libDirFor(framework: Framework, stack: DetectedStack): string {
  if (framework === "nestjs") return "src/better-media";
  return stack.srcDir ? "src/lib/better-media" : "lib/better-media";
}

function uniqueEnv(vars: EnvVar[]): EnvVar[] {
  const seen = new Set<string>();
  return vars.filter((v) => (seen.has(v.name) ? false : (seen.add(v.name), true)));
}

export function systemToolsFor(plugins: PluginId[]): SystemTool[] {
  const tools = new Map<string, SystemTool>();
  for (const p of plugins) {
    const tool = PLUGIN_INFO[p].system;
    if (tool) tools.set(tool.binary, tool);
  }
  return [...tools.values()];
}

// ---------------------------------------------------------------------------
// Setup plan
// ---------------------------------------------------------------------------

function decide<T extends string>(
  name: string,
  given: T | undefined,
  detected: T | null,
  fallback: T,
  options: readonly string[],
  note?: string
): { value: T; decision: Decision } {
  const value = given ?? detected ?? fallback;
  const source = given ? "you" : detected ? "detected" : "default";
  return {
    value,
    decision: { name, value, source, options: [...options], ...(note && !given ? { note } : {}) },
  };
}

export async function buildSetupPlan(
  start: string,
  choices: SetupChoices = {},
  options: PlanOptions = {}
): Promise<SetupPlan> {
  const stack = await detectStack(start);
  const warnings: string[] = [];
  const decisions: Decision[] = [];

  const framework = decide(
    "framework",
    choices.framework,
    stack.framework,
    "node",
    FRAMEWORKS,
    stack.framework ? undefined : "No Next.js, Express, Hono or NestJS dependency found."
  );
  decisions.push(framework.decision);

  const database = decide(
    "database",
    choices.database,
    stack.database,
    "postgres",
    DATABASES,
    stack.prisma
      ? "Prisma found. Better Media keeps its own tables next to Prisma's, through Kysely on the same database."
      : stack.database
        ? undefined
        : "No database driver found. PostgreSQL is the recommended production database."
  );
  decisions.push(database.decision);

  const sql = database.value !== "mongodb" && database.value !== "memory";
  const orm = decide("orm", choices.orm, sql ? stack.orm : null, "kysely", ORMS);
  if (sql) {
    decisions.push(orm.decision);
  }

  const storage = decide(
    "storage",
    choices.storage,
    stack.storage,
    "filesystem",
    STORAGES,
    stack.storage ? undefined : "Local disk works for development. Use s3 or gcs in production."
  );
  decisions.push(storage.decision);

  const pluginList: PluginId[] = choices.plugins ?? ["validation"];
  decisions.push({
    name: "plugins",
    value: pluginList.join(", ") || "none",
    source: choices.plugins ? "you" : "default",
    options: [...PLUGINS],
  });

  const jobs = decide(
    "jobs",
    choices.jobs,
    "bullmq" in stack.deps ? "bullmq" : null,
    "memory",
    JOBS,
    "memory runs background work in-process; bullmq queues it in Redis."
  );
  decisions.push(jobs.decision);

  const fw = framework.value;
  const typescript = fw === "nestjs" || stack.typescript;
  if (!typescript) {
    warnings.push(
      'No TypeScript found: the files are written as JavaScript ES modules. Plain Node needs "type": "module" in package.json.'
    );
  }
  const pkgType = await readPkgType(stack.root);
  const input: TemplateInput = {
    framework: fw,
    database: database.value,
    orm: orm.value,
    postgresJs: stack.postgresJs,
    storage: storage.value,
    plugins: pluginList,
    jobs: jobs.value,
    typescript,
    jsExtensions: fw !== "nextjs" && (stack.jsExtensions || (!typescript && pkgType === "module")),
    libDir: libDirFor(fw, stack),
    ...(stack.appDir ? { appDir: stack.appDir } : {}),
    ...(stack.nextMajor ? { nextMajor: stack.nextMajor } : {}),
    routes: choices.routes ?? true,
  };

  const files: PlannedFile[] = await Promise.all(
    renderFiles(input).map(async (f) => ({
      ...f,
      exists: await exists(path.join(stack.root, f.path)),
    }))
  );
  if (stack.configFile && !files.some((f) => f.path === stack.configFile)) {
    warnings.push(
      `The project already has ${stack.configFile}. The CLI loads that one first, so merge the media.config changes into it instead of adding a second config.`
    );
  }

  const dbInfo = databaseInfo(database.value, orm.value, stack.postgresJs);
  const deps: Dependency[] = [
    ...BASE_DEPS,
    ...dbInfo.deps,
    ...STORAGE_INFO[storage.value].deps,
    ...pluginList.flatMap((p) => [{ name: PLUGIN_INFO[p].package }, ...PLUGIN_INFO[p].deps]),
    ...(jobs.value === "bullmq" ? BULLMQ_INFO.deps : []),
    ...(input.routes ? FRAMEWORK_DEPS[fw] : []),
  ];
  const env = uniqueEnv([
    ...dbInfo.env,
    ...STORAGE_INFO[storage.value].env,
    ...pluginList.flatMap((p) => PLUGIN_INFO[p].env),
    ...(jobs.value === "bullmq" ? BULLMQ_INFO.env : []),
  ]);

  const tools = systemToolsFor(pluginList);
  const systemTools = await Promise.all(
    tools.map(async (t) => ({
      ...t,
      found: options.hasBinary ? await options.hasBinary(t.binary) : null,
    }))
  );

  const pm = stack.packageManager;
  const steps: Step[] = [];

  // 1. Install
  const install = installCommands(pm, deps, stack.deps);
  steps.push({
    title: "Install packages",
    body: install.length
      ? fence("bash", install.join("\n")) +
        (pm === "pnpm" && deps.some((d) => d.name === "sharp" || d.name === "better-sqlite3")
          ? "\n\npnpm 10 skips native build scripts by default. If sharp or better-sqlite3 fails to load, run `pnpm approve-builds` and reinstall."
          : "")
      : "Everything needed is already in package.json.",
  });

  // 2. Files
  steps.push({
    title: "Create the files",
    body:
      "Write each file below at its path. For a file marked **exists**, merge the Better Media parts into it instead of overwriting.\n\n" +
      files
        .map(
          (f) =>
            `### \`${f.path}\`${f.exists ? " (exists)" : ""}\n${f.purpose}.\n\n${fence(f.path.endsWith(".ts") ? "ts" : "js", f.content)}`
        )
        .join("\n\n"),
  });

  // 3. Wire into the app
  const wiring = wiringStep(input, stack);
  if (wiring) steps.push(wiring);

  // 4. Env
  if (env.length) {
    const envFile = fw === "nextjs" ? ".env.local" : ".env";
    steps.push({
      title: "Add environment variables",
      body:
        `Add the names that are missing to \`${envFile}\` (keep existing values; never print or commit real secrets). Ask the user for real values; optional ones can stay empty.\n\n` +
        fence(
          "bash",
          env
            .map(
              (v) => `# ${v.description}${v.optional ? " (optional)" : ""}\n${v.name}=${v.example}`
            )
            .join("\n")
        ),
    });
  }

  // 5. Database tables
  const tables = tablesStep(input, pm, stack);
  if (tables) steps.push(tables);

  // 6. System tools
  if (systemTools.length) {
    steps.push({
      title: "Install system tools",
      body: systemTools
        .map(
          (t) =>
            `**${t.name}** (${t.found === null ? "not checked" : t.found ? "found on PATH" : "NOT found on PATH"}):\n` +
            fence(
              "bash",
              `# macOS\n${t.install.macos}\n# Debian/Ubuntu\n${t.install.debian}\n# Dockerfile\n${t.install.docker}`
            )
        )
        .join("\n\n"),
    });
  }

  // 7. .gitignore
  const ignore = [
    ...(storage.value === "filesystem" ? ["uploads/"] : []),
    ...(database.value === "sqlite" ? ["media.db*"] : []),
  ];
  if (ignore.length) {
    steps.push({
      title: "Ignore local data",
      body: `Add to \`.gitignore\` if it isn't there:\n\n${fence("gitignore", ignore.join("\n"))}`,
    });
  }

  // 8. Verify
  steps.push({
    title: "Verify",
    body:
      "Call the `check_setup` tool and fix anything it reports. Then start the app and upload a file" +
      (input.routes && fw !== "node"
        ? `:\n\n${fence("bash", `curl -F "file=@./some-image.png" http://localhost:3000/${fw === "nestjs" ? "media" : "api/media"}`)}\n\nAdjust the port to the app's.`
        : `, e.g. from a script:\n\n${fence("ts", `import { media } from "./${input.libDir}/media";\n\nconst result = await media.upload.fromPath("./photo.jpg");\nconsole.log(result.id);`)}`),
  });

  if (storage.value === "memory")
    warnings.push("In-memory storage loses every file on restart. Use it for tests only.");
  if (database.value === "memory")
    warnings.push(
      "The in-memory database loses every record on restart. Use it for development only."
    );

  return { projectRoot: stack.root, decisions, files, env, steps, systemTools, warnings };
}

async function readPkgType(root: string): Promise<string | undefined> {
  try {
    return (
      JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")) as { type?: string }
    ).type;
  } catch {
    return undefined;
  }
}

function wiringStep(input: TemplateInput, stack: DetectedStack): Step | null {
  const fw = input.framework;
  const ext = input.jsExtensions ? ".js" : "";
  if (fw === "express" && input.routes) {
    return {
      title: "Mount the routes",
      body: `In the file that creates the Express app (find \`express()\`), add:\n\n${fence(
        "ts",
        `import { mediaRouter } from "./routes/media${ext}";\n\napp.use("/api/media", mediaRouter);`
      )}\n\nAdjust the import path to where that file lives.`,
    };
  }
  if (fw === "hono" && input.routes) {
    return {
      title: "Mount the routes",
      body: `In the file that creates the Hono app (find \`new Hono()\`), add:\n\n${fence(
        "ts",
        `import { mediaRoutes } from "./routes/media${ext}";\n\napp.route("/api/media", mediaRoutes);`
      )}\n\nAdjust the import path to where that file lives. On Node, serve with \`@hono/node-server\`: Better Media needs Node APIs (Buffer, fs), not an edge runtime.`,
    };
  }
  if (fw === "nestjs") {
    return {
      title: "Register the module",
      body: `Add \`BetterMediaModule\` to the \`imports\` of your root module (usually \`src/app.module.ts\`):\n\n${fence(
        "ts",
        `import { BetterMediaModule } from "./better-media/better-media.module";\n\n@Module({\n  imports: [BetterMediaModule /* , ...existing */],\n})\nexport class AppModule {}`
      )}\n\nInject the instance anywhere with \`@Inject(BETTER_MEDIA) private readonly media: BetterMediaRuntime\`.`,
    };
  }
  if (fw === "nextjs") {
    const external = [...new Set(input.plugins.flatMap((p) => PLUGIN_INFO[p].nextExternal ?? []))];
    const parts = [
      "Only import `media` in server code (route handlers, server actions, server components). It uses Node APIs and secrets.",
    ];
    if (external.length) {
      const key =
        (stack.nextMajor ?? 15) >= 15
          ? "serverExternalPackages"
          : "experimental.serverComponentsExternalPackages";
      parts.push(
        `Keep native and binary-wrapping packages out of the bundle. In \`next.config\`, add to \`${key}\`:\n\n${fence(
          "ts",
          `${key}: ${JSON.stringify(external)},`
        )}`
      );
    }
    return { title: "Wire it into Next.js", body: parts.join("\n\n") };
  }
  if (fw === "node") {
    return {
      title: "Use it",
      body: `Import \`media\` from \`${input.libDir}/media\` wherever you handle files:\n\n${fence(
        "ts",
        `const result = await media.upload.fromBuffer(buffer, {\n  metadata: { filename: "photo.jpg", mimeType: "image/jpeg" },\n});\nconst record = await media.files.get(result.id);`
      )}`,
    };
  }
  return null;
}

function tablesStep(input: TemplateInput, pm: PackageManager, stack: DetectedStack): Step | null {
  const cli = execCommand(pm, "better-media");
  if (input.database === "memory") return null;
  if (input.database === "mongodb") {
    return {
      title: "Create the collections",
      body: `MongoDB doesn't use the CLI's migrations. Create the collections and indexes once at startup (safe to repeat), for example in your server bootstrap${
        input.framework === "nextjs" ? " or `instrumentation.ts` `register()`" : ""
      }:\n\n${fence("ts", `import { runMigrations } from "@better-media/core";\nimport { database } from "./${input.libDir}/database";\n\nawait runMigrations(database);`)}`,
    };
  }
  if (input.orm === "drizzle") {
    const kit = execCommand(pm, "drizzle-kit");
    return {
      title: "Create the tables (Drizzle)",
      body: [
        `1. Generate the Better Media tables as a Drizzle schema (writes \`${schemaFile(input)}\`, which \`database\` imports):\n\n${fence("bash", `${cli} generate`)}`,
        `2. Add that file to \`schema\` in \`drizzle.config\` so drizzle-kit includes it, e.g. \`schema: ["./src/db/schema.ts", "./${schemaFile(input)}"]\`.`,
        `3. Create and apply the migration. **Ask the user before applying to any database that isn't local.**\n\n${fence("bash", `${kit} generate\n${kit} migrate`)}`,
      ].join("\n\n"),
    };
  }
  return {
    title: "Create the tables",
    body: [
      `Preview the SQL (writes it to \`better-media-migrations/\`, touches nothing):\n\n${fence("bash", `${cli} generate`)}`,
      `Apply it. \`migrate\` prompts for confirmation; \`--yes\` skips the prompt. **Ask the user before applying to any database that isn't local.**\n\n${fence("bash", `${cli} migrate --yes`)}`,
      ...(stack.prisma
        ? [
            "Prisma: the media tables are not in `schema.prisma`. If `prisma migrate dev` reports drift because of them, run `prisma db pull` to add them, or give Better Media its own schema or database.",
          ]
        : []),
    ].join("\n\n"),
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

export function renderSetupPlan(plan: SetupPlan): string {
  // In-process jobs are a safe default that needs no infrastructure; not worth a question.
  const assumed = plan.decisions.filter((d) => d.source === "default" && d.name !== "jobs");
  const lines: string[] = [
    `# Better Media setup plan`,
    `Project: \`${plan.projectRoot}\``,
    "",
    "Follow the steps in order. Use the code exactly as given: it is checked against the published packages. Don't invent options or imports; if you need something else, call `search_docs`.",
    "",
    "## Choices",
    "",
    "| Choice | Value | Source | Options |",
    "| --- | --- | --- | --- |",
    ...plan.decisions.map(
      (d) => `| ${d.name} | **${d.value}** | ${d.source} | ${d.options.join(", ")} |`
    ),
    "",
    ...plan.decisions.filter((d) => d.note).map((d) => `- ${d.name}: ${d.note}`),
  ];
  if (assumed.length) {
    lines.push(
      "",
      `**Confirm with the user before writing files:** ${assumed
        .map((d) => `${d.name} = ${d.value}`)
        .join(
          ", "
        )} ${assumed.length === 1 ? "is a default" : "are defaults"}, not read from the project. Call \`setup_plan\` again with their answers if they want something else.`
    );
  }
  if (plan.warnings.length) {
    lines.push("", "## Warnings", "", ...plan.warnings.map((w) => `- ${w}`));
  }
  plan.steps.forEach((s, i) => {
    lines.push("", `## ${i + 1}. ${s.title}`, "", s.body);
  });
  return lines.join("\n");
}
