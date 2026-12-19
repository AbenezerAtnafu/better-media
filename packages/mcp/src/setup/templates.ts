import path from "node:path";
import {
  PLUGIN_INFO,
  STORAGE_INFO,
  type DatabaseKind,
  type Framework,
  type JobsKind,
  type Orm,
  type PluginId,
  type StorageKind,
} from "./catalog";

/** Everything the templates need, with every choice already made. */
export interface TemplateInput {
  framework: Framework;
  database: DatabaseKind;
  orm: Orm;
  postgresJs: boolean;
  storage: StorageKind;
  plugins: PluginId[];
  jobs: JobsKind;
  typescript: boolean;
  /** Add `.js` to relative imports (NodeNext, or plain-Node ESM JavaScript). */
  jsExtensions: boolean;
  /** Directory for database.ts / media.ts, relative to the project root. */
  libDir: string;
  /** Next.js App Router directory, relative to the project root. */
  appDir?: string;
  /** Next.js major version; 15+ passes route params as a Promise. */
  nextMajor?: number;
  /** Generate HTTP routes for the framework. */
  routes: boolean;
}

export interface GeneratedFile {
  /** Path relative to the project root, with forward slashes. */
  path: string;
  content: string;
  /** One line on what the file is for. */
  purpose: string;
}

const PROVIDER: Record<"postgres" | "mysql" | "sqlite", "pg" | "mysql" | "sqlite"> = {
  postgres: "pg",
  mysql: "mysql",
  sqlite: "sqlite",
};

/** Better Media model name → table export in the CLI-generated Drizzle schema. */
export const DRIZZLE_TABLES: [model: string, exportName: string][] = [
  ["media", "media"],
  ["media_versions", "mediaVersions"],
  ["media_jobs", "mediaJobs"],
  ["media_validation_results", "mediaValidationResults"],
  ["media_virus_scan_results", "mediaVirusScanResults"],
];

function ext(input: TemplateInput): ".ts" | ".js" {
  return input.typescript ? ".ts" : ".js";
}

/** Only in TypeScript output. */
function ts(input: TemplateInput, code: string): string {
  return input.typescript ? code : "";
}

/** Import specifier from one project file to another (both relative to root, `to` without extension). */
function importPath(input: TemplateInput, from: string, to: string): string {
  let rel = path.posix.relative(path.posix.dirname(from), to);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return input.jsExtensions ? `${rel}.js` : rel;
}

function lib(input: TemplateInput, name: string): string {
  return `${input.libDir}/${name}`;
}

export function schemaFile(input: TemplateInput): string {
  return `${lib(input, "better-media-schema")}.ts`;
}

// ---------------------------------------------------------------------------
// Database connection (shared by database.ts and media.config.ts)
// ---------------------------------------------------------------------------

interface DbCode {
  imports: string[];
  /** Statements that create the driver connection, ending in a `db` (or `client`) const. */
  setup: string;
}

function sqlConnection(input: TemplateInput): DbCode {
  const db = input.database;
  if (input.orm === "drizzle") {
    if (db === "postgres" && input.postgresJs) {
      return {
        imports: [
          `import postgres from "postgres";`,
          `import { drizzle } from "drizzle-orm/postgres-js";`,
        ],
        setup: `const db = drizzle(postgres(process.env.DATABASE_URL ?? ""));`,
      };
    }
    if (db === "postgres") {
      return {
        imports: [
          `import { Pool } from "pg";`,
          `import { drizzle } from "drizzle-orm/node-postgres";`,
        ],
        setup: `const db = drizzle(new Pool({ connectionString: process.env.DATABASE_URL }));`,
      };
    }
    if (db === "mysql") {
      return {
        imports: [
          `import mysql from "mysql2/promise";`,
          `import { drizzle } from "drizzle-orm/mysql2";`,
        ],
        setup: `const db = drizzle(mysql.createPool({ uri: process.env.DATABASE_URL ?? "" }));`,
      };
    }
    return {
      imports: [
        `import Database from "better-sqlite3";`,
        `import { drizzle } from "drizzle-orm/better-sqlite3";`,
      ],
      setup: `const db = drizzle(new Database(process.env.DATABASE_PATH ?? "./media.db"));`,
    };
  }
  if (db === "postgres") {
    return {
      imports: [`import { Pool } from "pg";`, `import { Kysely, PostgresDialect } from "kysely";`],
      setup: `const db = new Kysely${ts(input, "<DbSchema>")}({
  dialect: new PostgresDialect({
    pool: new Pool({ connectionString: process.env.DATABASE_URL }),
  }),
});`,
    };
  }
  if (db === "mysql") {
    return {
      imports: [
        `import { createPool } from "mysql2";`,
        `import { Kysely, MysqlDialect } from "kysely";`,
      ],
      setup: `const db = new Kysely${ts(input, "<DbSchema>")}({
  dialect: new MysqlDialect({
    pool: createPool({ uri: process.env.DATABASE_URL ?? "" }),
  }),
});`,
    };
  }
  return {
    imports: [
      `import Database from "better-sqlite3";`,
      `import { Kysely, SqliteDialect } from "kysely";`,
    ],
    setup: `const db = new Kysely${ts(input, "<DbSchema>")}({
  dialect: new SqliteDialect({
    database: new Database(process.env.DATABASE_PATH ?? "./media.db"),
  }),
});`,
  };
}

/** `<libDir>/database.ts`: the database adapter the app uses. */
function databaseFile(input: TemplateInput): GeneratedFile {
  const file = `${lib(input, "database")}${ext(input)}`;
  const purpose = "Database adapter Better Media stores its records with";

  if (input.database === "memory") {
    return {
      path: file,
      purpose,
      content: `import { MemoryDbAdapter } from "@better-media/adapter-db-memory";

// In-memory: records are lost when the process restarts. Switch to a real database before production.
export const database = new MemoryDbAdapter();
`,
    };
  }

  if (input.database === "mongodb") {
    return {
      path: file,
      purpose,
      content: `import { MongoClient } from "mongodb";
import { MongoDbAdapter } from "@better-media/mongodb-adapter";
import { schema } from "@better-media/core";

// The driver connects on first use. Reuse your app's MongoClient here if it already has one.
const client = new MongoClient(process.env.MONGODB_URI ?? "mongodb://localhost:27017");

export const database = new MongoDbAdapter(client, {
  config: { databaseName: process.env.MONGODB_DB ?? "app" },
  schema,
});
`,
    };
  }

  const conn = sqlConnection(input);
  const provider = PROVIDER[input.database];

  if (input.orm === "drizzle") {
    const tables = DRIZZLE_TABLES.map(([model, name]) => `    ${model}: tables.${name},`).join(
      "\n"
    );
    return {
      path: file,
      purpose,
      content: `${conn.imports.join("\n")}
import { DrizzleDbAdapter } from "@better-media/adapter-db-drizzle";
import { schema as bmSchema } from "@better-media/core";
// Generated by \`better-media generate\` (see media.config). Do not edit by hand.
import * as tables from "${importPath(input, file, lib(input, "better-media-schema"))}";

// Reuse your app's Drizzle \`db\` here if it already has one.
${conn.setup}

export const database = new DrizzleDbAdapter(db, {
  config: { provider: "${provider}" },
  // Keys are Better Media model names, values the generated Drizzle tables.
  schema: {
${tables}
  },
  bmSchema,
});
`,
    };
  }

  return {
    path: file,
    purpose,
    content: `${conn.imports.join("\n")}
import { KyselyDbAdapter${ts(input, ", type DbSchema")} } from "@better-media/adapter-db-kysely";
import { schema } from "@better-media/core";

${conn.setup}

export const database = new KyselyDbAdapter(db, { config: { provider: "${provider}" }, schema });
`,
  };
}

/**
 * `media.config.ts` at the project root, read by the `better-media` CLI (generate, migrate, import,
 * sync). Self-contained on purpose: the CLI loads it without your bundler or path aliases.
 */
function configFile(input: TemplateInput): GeneratedFile {
  const file = `media.config${ext(input)}`;
  const purpose = "Config the better-media CLI loads for generate, migrate, import and sync";
  const header = `// Read by the better-media CLI (generate, migrate, import, sync), not by your app.
// Keep it self-contained: the CLI loads this file on its own, without your bundler or path aliases.
`;

  if (input.database === "memory") {
    return {
      path: file,
      purpose,
      content: `${header}import { MemoryDbAdapter } from "@better-media/adapter-db-memory";

export default {
  database: new MemoryDbAdapter(),
};
`,
    };
  }

  if (input.database === "mongodb") {
    return {
      path: file,
      purpose,
      content: `${header}import { MongoClient } from "mongodb";
import { MongoDbAdapter } from "@better-media/mongodb-adapter";
import { schema } from "@better-media/core";

export default {
  createDatabase: () =>
    new MongoDbAdapter(new MongoClient(process.env.MONGODB_URI ?? "mongodb://localhost:27017"), {
      config: { databaseName: process.env.MONGODB_DB ?? "app" },
      schema,
    }),
};
`,
    };
  }

  const conn = sqlConnection(input);
  const provider = PROVIDER[input.database];

  if (input.orm === "drizzle") {
    return {
      path: file,
      purpose,
      content: `${header}${conn.imports.join("\n")}
import { DrizzleDbAdapter } from "@better-media/adapter-db-drizzle";
import { schema as bmSchema } from "@better-media/core";

export default {
  dialect: "${input.database}",
  // \`better-media generate\` writes the Drizzle tables here.
  schemaOutput: "${schemaFile(input)}",
  // The CLI only needs the dialect to generate tables, so no table map here.
  createDatabase: () => {
    ${conn.setup.replace(/\n/g, "\n    ")}
    return new DrizzleDbAdapter(db, { config: { provider: "${provider}" }, schema: {}, bmSchema });
  },
};
`,
    };
  }

  return {
    path: file,
    purpose,
    content: `${header}${conn.imports.join("\n")}
import { KyselyDbAdapter${ts(input, ", type DbSchema")} } from "@better-media/adapter-db-kysely";
import { schema } from "@better-media/core";

export default {
  dialect: "${input.database}",
  createDatabase: () => {
    ${conn.setup.replace(/\n/g, "\n    ")}
    return new KyselyDbAdapter(db, { config: { provider: "${provider}" }, schema });
  },
};
`,
  };
}

// ---------------------------------------------------------------------------
// media.ts
// ---------------------------------------------------------------------------

function storageCode(storage: StorageKind): { imports: string; code: string } {
  switch (storage) {
    case "s3":
      return {
        imports: `import { S3StorageAdapter } from "@better-media/adapter-storage-s3";`,
        code: `new S3StorageAdapter({
  bucket: process.env.S3_BUCKET ?? "",
  region: process.env.AWS_REGION ?? "us-east-1",
  accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "",
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "",
  // Set S3_ENDPOINT for R2, MinIO and other S3-compatible services.
  endpoint: process.env.S3_ENDPOINT || undefined,
  forcePathStyle: Boolean(process.env.S3_ENDPOINT),
})`,
      };
    case "gcs":
      return {
        imports: `import { GCSStorageAdapter } from "@better-media/adapter-storage-gcs";`,
        code: `new GCSStorageAdapter({
  bucket: process.env.GCS_BUCKET ?? "",
  projectId: process.env.GOOGLE_CLOUD_PROJECT,
  keyFilename: process.env.GOOGLE_APPLICATION_CREDENTIALS,
})`,
      };
    case "filesystem":
      return {
        imports: `import { FileSystemStorageAdapter } from "@better-media/adapter-storage-filesystem";`,
        code: `new FileSystemStorageAdapter({ baseDir: process.env.MEDIA_UPLOAD_DIR ?? "./uploads" })`,
      };
    case "memory":
      return {
        imports: `import { memoryStorage } from "@better-media/adapter-storage-memory";`,
        code: `memoryStorage()`,
      };
  }
}

/** Import lines and array entries for the chosen plugins (cloud handled by the caller). */
export function pluginCode(plugins: PluginId[]): { imports: string[]; entries: string[] } {
  const imports: string[] = [];
  const entries: string[] = [];
  for (const id of plugins) {
    const info = PLUGIN_INFO[id];
    imports.push(`import { ${info.imports.join(", ")} } from "${info.package}";`);
    if (id !== "cloud") entries.push(info.code);
  }
  return { imports, entries };
}

const REDIS_HELPER = (input: TemplateInput) => `
/** BullMQ wants host/port/password rather than a URL. */
function redisConnection(url${ts(input, ": string")}) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port) || 6379,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.protocol === "rediss:" ? { tls: {} } : {}),
  };
}
`;

function mediaFile(input: TemplateInput): GeneratedFile {
  const file = `${lib(input, "media")}${ext(input)}`;
  const storage = storageCode(input.storage);
  const plugins = pluginCode(input.plugins);
  const cloud = input.plugins.includes("cloud");
  const next = input.framework === "nextjs";

  const imports = [
    `import { randomUUID } from "node:crypto";`,
    `import { createBetterMedia } from "@better-media/framework";`,
    ...(next && input.typescript
      ? [`import type { BetterMediaRuntime } from "@better-media/framework";`]
      : []),
    storage.imports,
    ...plugins.imports,
    ...(input.jobs === "bullmq"
      ? [`import { bullmqJobAdapter } from "@better-media/adapter-jobs-bullmq";`]
      : []),
    `import { database } from "${importPath(input, file, lib(input, "database"))}";`,
  ];

  const indent = (s: string, n: number) => s.replace(/\n/g, `\n${" ".repeat(n)}`);
  const list = plugins.entries.length
    ? `[\n${plugins.entries.map((e) => `    ${e},`).join("\n")}\n  ]`
    : "[]";
  const pluginsExpr = cloud ? `reporter.wrap(${indent(list, 2)})` : list;

  const options = [
    `  storage,`,
    `  database,`,
    `  plugins: ${pluginsExpr},`,
    ...(input.jobs === "bullmq"
      ? [
          `  // Background work goes to Redis; run worker${ext(input)} as a separate process to consume it.`,
          `  jobs: bullmqJobAdapter({ connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") }),`,
        ]
      : []),
  ].join("\n");

  const create = `createBetterMedia({\n${options}\n})`;

  const body = next
    ? `// Reuse one instance across hot reloads in development.
const globalForMedia = globalThis${ts(input, " as unknown as { betterMedia?: BetterMediaRuntime }")};

export const media = globalForMedia.betterMedia ?? ${indent(create, 0)};

if (process.env.NODE_ENV !== "production") globalForMedia.betterMedia = media;`
    : `export const media = ${create};`;

  return {
    path: file,
    purpose:
      "The Better Media instance: storage, database and plugins. Import `media` anywhere on the server",
    content: `${imports.join("\n")}
${input.jobs === "bullmq" ? REDIS_HELPER(input) : ""}
export const storage = ${storage.code};
${
  cloud
    ? `
// Reports uploads and processing to the Better Media dashboard.
const reporter = cloudReporter({ apiKey: process.env.BETTER_MEDIA_API_KEY ?? "" });
`
    : ""
}
${body}

export { database };

/** A unique storage key per upload that keeps the original name: originals/<uuid>/<name>. */
export function uploadKey(filename${ts(input, ": string")}) {
  return "originals/" + randomUUID() + "/" + filename.replace(/[^\\w.-]+/g, "_");
}
`,
  };
}

function workerFile(input: TemplateInput): GeneratedFile {
  const file = `${lib(input, "worker")}${ext(input)}`;
  return {
    path: file,
    purpose:
      "BullMQ worker. Run it as its own process (e.g. `tsx " +
      file +
      "`) to process background jobs",
    content: `import { createBullMQWorker } from "@better-media/adapter-jobs-bullmq";
${ts(input, `import type { BackgroundJobPayload } from "@better-media/framework";\n`)}import { media } from "${importPath(input, file, lib(input, "media"))}";
${REDIS_HELPER(input)}
const worker = createBullMQWorker(
  async (payload) => {
    await media.runBackgroundJob(payload${ts(input, " as unknown as BackgroundJobPayload")});
  },
  {
    connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379"),
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5),
  }
);

console.log("[better-media] worker started");

async function shutdown() {
  await worker.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
`,
  };
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

const UPLOAD_HELP = 'Send the file as multipart/form-data in a field named \\"file\\".';

function nextRoutes(input: TemplateInput): GeneratedFile[] {
  const appDir = input.appDir ?? "app";
  const base = `${appDir}/api/media`;
  const e = ext(input);
  const asyncParams = (input.nextMajor ?? 15) >= 15;
  const paramsType = ts(
    input,
    asyncParams ? `: { params: Promise<{ id: string }> }` : `: { params: { id: string } }`
  );
  const getId = asyncParams ? `const { id } = await params;` : `const { id } = params;`;
  const mediaImport = (file: string, names = "media") =>
    `import { ${names} } from "${importPath({ ...input, jsExtensions: false }, file, lib(input, "media"))}";`;

  const uploadFile = `${base}/route${e}`;
  const itemFile = `${base}/[id]/route${e}`;
  const contentFile = `${base}/[id]/file/route${e}`;
  const urls = STORAGE_INFO[input.storage].urls;

  return [
    {
      path: uploadFile,
      purpose: "POST /api/media: upload a file (multipart field `file`)",
      content: `import { ValidationError } from "@better-media/framework";
${mediaImport(uploadFile, "media, uploadKey")}

export const runtime = "nodejs";

export async function POST(request${ts(input, ": Request")}) {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json({ error: "${UPLOAD_HELP}" }, { status: 400 });
  }

  try {
    const result = await media.upload.fromBuffer(Buffer.from(await file.arrayBuffer()), {
      key: uploadKey(file.name),
      metadata: {
        filename: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
      },
    });
    return Response.json(result, { status: 201 });
  } catch (err) {
    // A plugin (validation, virus scan) rejected the file. Remove what was stored so
    // rejected (possibly infected) files don't stay in storage.
    if (err instanceof ValidationError) {
      await media.files.delete(err.recordId).catch(() => undefined);
      return Response.json({ error: err.message }, { status: 422 });
    }
    throw err;
  }
}
`,
    },
    {
      path: itemFile,
      purpose: "GET /api/media/:id returns the record; DELETE removes the file and record",
      content: `${mediaImport(itemFile)}

export const runtime = "nodejs";

export async function GET(_request${ts(input, ": Request")}, { params }${paramsType}) {
  ${getId}
  const record = await media.files.get(id);
  if (!record) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(record);
}

export async function DELETE(_request${ts(input, ": Request")}, { params }${paramsType}) {
  ${getId}
  await media.files.delete(id);
  return new Response(null, { status: 204 });
}
`,
    },
    {
      path: contentFile,
      purpose: urls
        ? "GET /api/media/:id/file redirects to a short-lived signed URL"
        : "GET /api/media/:id/file streams the file",
      content: urls
        ? `${mediaImport(contentFile)}

export const runtime = "nodejs";

export async function GET(_request${ts(input, ": Request")}, { params }${paramsType}) {
  ${getId}
  if (!(await media.files.exists(id))) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.redirect(await media.files.getUrl(id, { expiresIn: 300 }), 302);
}
`
        : `${mediaImport(contentFile)}

export const runtime = "nodejs";

export async function GET(_request${ts(input, ": Request")}, { params }${paramsType}) {
  ${getId}
  const record = await media.files.get(id);
  const stream = record ? await media.files.stream(id) : null;
  if (!record || !stream) return Response.json({ error: "Not found" }, { status: 404 });
  return new Response(stream, {
    headers: { "content-type": String(record.mimeType ?? "application/octet-stream") },
  });
}
`,
    },
  ];
}

function serverRoutesDir(input: TemplateInput): string {
  return input.libDir.startsWith("src/") ? "src/routes" : "routes";
}

function expressRoutes(input: TemplateInput): GeneratedFile[] {
  const file = `${serverRoutesDir(input)}/media${ext(input)}`;
  const urls = STORAGE_INFO[input.storage].urls;
  return [
    {
      path: file,
      purpose:
        "Express router: POST /, GET /:id, GET /:id/file, DELETE /:id. Mount it at /api/media",
      content: `import os from "node:os";
import { Router } from "express";
import multer from "multer";
import { ValidationError } from "@better-media/framework";
import { media, uploadKey } from "${importPath(input, file, lib(input, "media"))}";

// Multer writes uploads to a temp file; Better Media deletes it after ingest.
const upload = multer({ dest: os.tmpdir() });

export const mediaRouter = Router();

mediaRouter.post("/", upload.single("file"), async (req, res, next) => {
  if (!req.file) {
    res.status(400).json({ error: "${UPLOAD_HELP}" });
    return;
  }
  try {
    const result = await media.upload.ingest({
      file: { path: req.file.path },
      key: uploadKey(req.file.originalname),
      metadata: {
        filename: req.file.originalname,
        mimeType: req.file.mimetype,
        size: req.file.size,
      },
    });
    res.status(201).json(result);
  } catch (err) {
    // A plugin (validation, virus scan) rejected the file. Remove what was stored so
    // rejected (possibly infected) files don't stay in storage.
    if (err instanceof ValidationError) {
      await media.files.delete(err.recordId).catch(() => undefined);
      res.status(422).json({ error: err.message });
      return;
    }
    next(err);
  }
});

mediaRouter.get("/:id", async (req, res, next) => {
  try {
    const record = await media.files.get(req.params.id);
    if (!record) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(record);
  } catch (err) {
    next(err);
  }
});

mediaRouter.get("/:id/file", async (req, res, next) => {
  try {
${
  urls
    ? `    if (!(await media.files.exists(req.params.id))) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.redirect(await media.files.getUrl(req.params.id, { expiresIn: 300 }));`
    : `    const record = await media.files.get(req.params.id);
    const bytes = record ? await media.files.download(req.params.id) : null;
    if (!record || !bytes) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.type(String(record.mimeType ?? "application/octet-stream")).send(bytes);`
}
  } catch (err) {
    next(err);
  }
});

mediaRouter.delete("/:id", async (req, res, next) => {
  try {
    await media.files.delete(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
`,
    },
  ];
}

function honoRoutes(input: TemplateInput): GeneratedFile[] {
  const file = `${serverRoutesDir(input)}/media${ext(input)}`;
  const urls = STORAGE_INFO[input.storage].urls;
  return [
    {
      path: file,
      purpose: "Hono routes: POST /, GET /:id, GET /:id/file, DELETE /:id. Mount at /api/media",
      content: `import { Hono } from "hono";
import { ValidationError } from "@better-media/framework";
import { media, uploadKey } from "${importPath(input, file, lib(input, "media"))}";

export const mediaRoutes = new Hono();

mediaRoutes.post("/", async (c) => {
  const body = await c.req.parseBody();
  const file = body["file"];
  if (!(file instanceof File)) {
    return c.json({ error: "${UPLOAD_HELP}" }, 400);
  }
  try {
    const result = await media.upload.fromBuffer(Buffer.from(await file.arrayBuffer()), {
      key: uploadKey(file.name),
      metadata: {
        filename: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
      },
    });
    return c.json({ id: result.id, key: result.key, status: result.status, url: result.url }, 201);
  } catch (err) {
    // A plugin (validation, virus scan) rejected the file. Remove what was stored so
    // rejected (possibly infected) files don't stay in storage.
    if (err instanceof ValidationError) {
      await media.files.delete(err.recordId).catch(() => undefined);
      return c.json({ error: err.message }, 422);
    }
    throw err;
  }
});

mediaRoutes.get("/:id", async (c) => {
  const record = await media.files.get(c.req.param("id"));
  if (!record) return c.json({ error: "Not found" }, 404);
  return c.body(JSON.stringify(record), 200, { "content-type": "application/json" });
});

mediaRoutes.get("/:id/file", async (c) => {
  const id = c.req.param("id");
${
  urls
    ? `  if (!(await media.files.exists(id))) return c.json({ error: "Not found" }, 404);
  return c.redirect(await media.files.getUrl(id, { expiresIn: 300 }));`
    : `  const record = await media.files.get(id);
  const bytes = record ? await media.files.download(id) : null;
  if (!record || !bytes) return c.json({ error: "Not found" }, 404);
  return c.body(new Uint8Array(bytes), 200, {
    "content-type": String(record.mimeType ?? "application/octet-stream"),
  });`
}
});

mediaRoutes.delete("/:id", async (c) => {
  await media.files.delete(c.req.param("id"));
  return c.body(null, 204);
});
`,
    },
  ];
}

function nestFiles(input: TemplateInput): GeneratedFile[] {
  const dir = input.libDir;
  const urls = STORAGE_INFO[input.storage].urls;
  const moduleFile = `${dir}/better-media.module.ts`;
  const controllerFile = `${dir}/media.controller.ts`;
  const tokenFile = `${dir}/better-media.constants.ts`;
  const files: GeneratedFile[] = [
    {
      path: tokenFile,
      purpose: "Injection token for the Better Media instance",
      content: `export const BETTER_MEDIA = "BETTER_MEDIA";\n`,
    },
    {
      path: moduleFile,
      purpose:
        "Global Nest module providing the Better Media instance (inject with @Inject(BETTER_MEDIA))",
      content: `import { Global, Module } from "@nestjs/common";
import { media } from "${importPath(input, moduleFile, lib(input, "media"))}";
import { BETTER_MEDIA } from "${importPath(input, moduleFile, `${dir}/better-media.constants`)}";
${input.routes ? `import { MediaController } from "${importPath(input, moduleFile, `${dir}/media.controller`)}";\n` : ""}
export { BETTER_MEDIA };

@Global()
@Module({
  providers: [{ provide: BETTER_MEDIA, useValue: media }],
  exports: [BETTER_MEDIA],${input.routes ? "\n  controllers: [MediaController]," : ""}
})
export class BetterMediaModule {}
`,
    },
  ];
  if (!input.routes) return files;
  files.push({
    path: controllerFile,
    purpose: "Nest controller: POST /media, GET /media/:id, GET /media/:id/file, DELETE /media/:id",
    content: `import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Res,
  UnprocessableEntityException,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Response } from "express";
import { ValidationError, type BetterMediaRuntime } from "@better-media/framework";
import { BETTER_MEDIA } from "${importPath(input, controllerFile, `${dir}/better-media.constants`)}";
import { uploadKey } from "${importPath(input, controllerFile, lib(input, "media"))}";

@Controller("media")
export class MediaController {
  constructor(@Inject(BETTER_MEDIA) private readonly media: BetterMediaRuntime) {}

  @Post()
  @UseInterceptors(FileInterceptor("file"))
  async upload(@UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException("${UPLOAD_HELP}");
    try {
      return await this.media.upload.fromBuffer(file.buffer, {
        key: uploadKey(file.originalname),
        metadata: { filename: file.originalname, mimeType: file.mimetype, size: file.size },
      });
    } catch (err) {
      // A plugin (validation, virus scan) rejected the file. Remove what was stored so
      // rejected (possibly infected) files don't stay in storage.
      if (err instanceof ValidationError) {
        await this.media.files.delete(err.recordId).catch(() => undefined);
        throw new UnprocessableEntityException(err.message);
      }
      throw err;
    }
  }

  @Get(":id")
  async get(@Param("id") id: string) {
    const record = await this.media.files.get(id);
    if (!record) throw new NotFoundException();
    return record;
  }

  @Get(":id/file")
  async file(@Param("id") id: string, @Res() res: Response) {
${
  urls
    ? `    if (!(await this.media.files.exists(id))) throw new NotFoundException();
    res.redirect(await this.media.files.getUrl(id, { expiresIn: 300 }));`
    : `    const record = await this.media.files.get(id);
    const bytes = record ? await this.media.files.download(id) : null;
    if (!record || !bytes) throw new NotFoundException();
    res.type(String(record.mimeType ?? "application/octet-stream")).send(bytes);`
}
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string) {
    await this.media.files.delete(id);
  }
}
`,
  });
  return files;
}

/** All files a setup creates. */
export function renderFiles(input: TemplateInput): GeneratedFile[] {
  const files = [configFile(input), databaseFile(input), mediaFile(input)];
  if (input.jobs === "bullmq") files.push(workerFile(input));
  if (input.framework === "nestjs") files.push(...nestFiles(input));
  else if (input.routes) {
    if (input.framework === "nextjs") files.push(...nextRoutes(input));
    if (input.framework === "express") files.push(...expressRoutes(input));
    if (input.framework === "hono") files.push(...honoRoutes(input));
  }
  return files;
}
