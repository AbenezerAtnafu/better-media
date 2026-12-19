/**
 * What Better Media can be set up with: frameworks, databases, storage, plugins and job queues,
 * and the packages, environment variables and system tools each one needs.
 */

export const FRAMEWORKS = ["nextjs", "express", "hono", "nestjs", "node"] as const;
export type Framework = (typeof FRAMEWORKS)[number];

export const DATABASES = ["postgres", "mysql", "sqlite", "mongodb", "memory"] as const;
export type DatabaseKind = (typeof DATABASES)[number];

/** How a SQL database is accessed. MongoDB and memory ignore this. */
export const ORMS = ["kysely", "drizzle"] as const;
export type Orm = (typeof ORMS)[number];

export const STORAGES = ["s3", "gcs", "filesystem", "memory"] as const;
export type StorageKind = (typeof STORAGES)[number];

export const PLUGINS = [
  "validation",
  "virus-scan",
  "media-processing",
  "video-processing",
  "video-streaming",
  "audio-streaming",
  "cloud",
] as const;
export type PluginId = (typeof PLUGINS)[number];

export const JOBS = ["memory", "bullmq"] as const;
export type JobsKind = (typeof JOBS)[number];

export type PackageManager = "pnpm" | "npm" | "yarn" | "bun";

export interface Dependency {
  name: string;
  dev?: boolean;
  /** Version range to install, when the latest release is outside what the adapter supports. */
  range?: string;
}

export interface EnvVar {
  name: string;
  example: string;
  description: string;
  /** Optional variables have a working default. */
  optional?: boolean;
}

export interface SystemTool {
  /** Binary looked up on PATH. */
  binary: string;
  name: string;
  install: { macos: string; debian: string; docker: string };
}

export const FFMPEG: SystemTool = {
  binary: "ffmpeg",
  name: "ffmpeg",
  install: {
    macos: "brew install ffmpeg",
    debian: "apt-get install -y ffmpeg",
    docker: "RUN apt-get update && apt-get install -y ffmpeg",
  },
};

export const CLAMAV: SystemTool = {
  binary: "clamscan",
  name: "ClamAV",
  install: {
    macos: "brew install clamav && freshclam",
    debian: "apt-get install -y clamav clamav-daemon && freshclam",
    docker: "RUN apt-get update && apt-get install -y clamav clamav-daemon && freshclam",
  },
};

export const FRAMEWORK_LABELS: Record<Framework, string> = {
  nextjs: "Next.js (App Router)",
  express: "Express",
  hono: "Hono",
  nestjs: "NestJS",
  node: "Plain Node.js (no HTTP routes generated)",
};

export const DATABASE_LABELS: Record<DatabaseKind, string> = {
  postgres: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  mongodb: "MongoDB",
  memory: "In-memory (development only, data is lost on restart)",
};

export const STORAGE_LABELS: Record<StorageKind, string> = {
  s3: "S3 or S3-compatible (AWS S3, Cloudflare R2, MinIO, ...)",
  gcs: "Google Cloud Storage",
  filesystem: "Local filesystem",
  memory: "In-memory (tests only)",
};

export interface DatabaseInfo {
  deps: Dependency[];
  env: EnvVar[];
  docs: string;
}

const DATABASE_URL_PG: EnvVar = {
  name: "DATABASE_URL",
  example: "postgres://postgres:postgres@localhost:5432/app",
  description: "PostgreSQL connection string",
};
const DATABASE_URL_MYSQL: EnvVar = {
  name: "DATABASE_URL",
  example: "mysql://root:root@localhost:3306/app",
  description: "MySQL connection string",
};
const DATABASE_PATH: EnvVar = {
  name: "DATABASE_PATH",
  example: "./media.db",
  description: "SQLite database file",
  optional: true,
};

/** Packages and env for a database + ORM pair. `postgresJs` is the `postgres` driver with Drizzle. */
export function databaseInfo(db: DatabaseKind, orm: Orm, postgresJs = false): DatabaseInfo {
  if (db === "memory") {
    return {
      deps: [{ name: "@better-media/adapter-db-memory" }],
      env: [],
      docs: "overview/basic-usage",
    };
  }
  if (db === "mongodb") {
    return {
      deps: [{ name: "@better-media/mongodb-adapter" }, { name: "mongodb", range: "^6.8.0" }],
      env: [
        {
          name: "MONGODB_URI",
          example: "mongodb://localhost:27017",
          description: "MongoDB connection string",
        },
        {
          name: "MONGODB_DB",
          example: "app",
          description: "Database the media collections go in",
          optional: true,
        },
      ],
      docs: "database/mongodb",
    };
  }
  const driver: Dependency[] =
    db === "postgres"
      ? postgresJs && orm === "drizzle"
        ? [{ name: "postgres" }]
        : [{ name: "pg" }, { name: "@types/pg", dev: true }]
      : db === "mysql"
        ? [{ name: "mysql2" }]
        : [{ name: "better-sqlite3" }, { name: "@types/better-sqlite3", dev: true }];
  const env =
    db === "postgres" ? [DATABASE_URL_PG] : db === "mysql" ? [DATABASE_URL_MYSQL] : [DATABASE_PATH];
  if (orm === "drizzle") {
    return {
      deps: [
        { name: "@better-media/adapter-db-drizzle" },
        { name: "drizzle-orm", range: "^0.45.2" },
        { name: "drizzle-kit", dev: true },
        ...driver,
      ],
      env,
      docs: "database/tooling/drizzle",
    };
  }
  return {
    deps: [
      { name: "@better-media/adapter-db-kysely" },
      { name: "kysely", range: "^0.29.2" },
      ...driver,
    ],
    env,
    docs: db === "postgres" ? "database/sql/postgres" : `database/sql/${db}`,
  };
}

export interface StorageInfo {
  deps: Dependency[];
  env: EnvVar[];
  docs: string;
  /** Whether the adapter can produce (signed) URLs, so routes can redirect instead of streaming. */
  urls: boolean;
}

export const STORAGE_INFO: Record<StorageKind, StorageInfo> = {
  s3: {
    deps: [{ name: "@better-media/adapter-storage-s3" }],
    env: [
      { name: "S3_BUCKET", example: "my-app-media", description: "Bucket files are stored in" },
      { name: "AWS_REGION", example: "us-east-1", description: "Bucket region (`auto` for R2)" },
      { name: "AWS_ACCESS_KEY_ID", example: "your-access-key", description: "Access key ID" },
      {
        name: "AWS_SECRET_ACCESS_KEY",
        example: "your-secret-key",
        description: "Secret access key",
      },
      {
        name: "S3_ENDPOINT",
        example: "",
        description: "Only for S3-compatible services (R2, MinIO). Leave empty for AWS",
        optional: true,
      },
    ],
    docs: "storage/s3",
    urls: true,
  },
  gcs: {
    deps: [{ name: "@better-media/adapter-storage-gcs" }],
    env: [
      { name: "GCS_BUCKET", example: "my-app-media", description: "Bucket files are stored in" },
      {
        name: "GOOGLE_CLOUD_PROJECT",
        example: "my-project",
        description: "Google Cloud project ID",
        optional: true,
      },
      {
        name: "GOOGLE_APPLICATION_CREDENTIALS",
        example: "./service-account.json",
        description: "Service account key file. Not needed on Google Cloud runtimes",
        optional: true,
      },
    ],
    docs: "storage/index",
    urls: true,
  },
  filesystem: {
    deps: [{ name: "@better-media/adapter-storage-filesystem" }],
    env: [
      {
        name: "MEDIA_UPLOAD_DIR",
        example: "./uploads",
        description: "Directory uploaded files are written to",
        optional: true,
      },
    ],
    docs: "storage/filesystem",
    urls: false,
  },
  memory: {
    deps: [{ name: "@better-media/adapter-storage-memory" }],
    env: [],
    docs: "storage/memory",
    urls: false,
  },
};

export interface PluginInfo {
  id: PluginId;
  package: string;
  title: string;
  summary: string;
  docs: string;
  deps: Dependency[];
  env: EnvVar[];
  system?: SystemTool;
  /** Names imported from the plugin package. */
  imports: string[];
  /** Expression for the plugins array. */
  code: string;
  /** Packages Next.js should leave unbundled (`serverExternalPackages`). */
  nextExternal?: string[];
}

const FFMPEG_DEPS: Dependency[] = [
  { name: "fluent-ffmpeg" },
  { name: "@types/fluent-ffmpeg", dev: true },
];

export const PLUGIN_INFO: Record<PluginId, PluginInfo> = {
  validation: {
    id: "validation",
    package: "@better-media/plugin-validation",
    title: "Validation",
    summary: "Reject files by type, size, dimensions or magic bytes before they are stored.",
    docs: "plugins/validation",
    deps: [],
    env: [],
    imports: ["validationPlugin"],
    code: `validationPlugin({
      executionMode: "sync",
      onFailure: "abort",
      useMagicBytes: true,
      maxBytes: 50 * 1024 * 1024,
    })`,
  },
  "virus-scan": {
    id: "virus-scan",
    package: "@better-media/plugin-virus-scan",
    title: "Virus scan",
    summary: "Scan every upload with ClamAV and block infected files.",
    docs: "plugins/virus-scan",
    deps: [{ name: "clamscan" }],
    env: [],
    system: CLAMAV,
    imports: ["virusScanPlugin", "ClamScanner"],
    code: `virusScanPlugin({
      scanner: new ClamScanner(),
      executionMode: "sync",
      onFailure: "abort",
    })`,
    nextExternal: ["clamscan"],
  },
  "media-processing": {
    id: "media-processing",
    package: "@better-media/plugin-media-processing",
    title: "Image processing",
    summary: "Generate resized and converted image versions (thumbnails, WebP) with sharp.",
    docs: "plugins/media-processing",
    deps: [{ name: "sharp" }],
    env: [],
    imports: ["mediaProcessingPlugin"],
    code: `mediaProcessingPlugin({
      thumbnailPresets: [
        { name: "sm", width: 320, format: "webp" },
        { name: "md", width: 768, format: "webp" },
      ],
    })`,
  },
  "video-processing": {
    id: "video-processing",
    package: "@better-media/plugin-video-processing",
    title: "Video processing",
    summary: "Extract video metadata and generate thumbnails with ffmpeg.",
    docs: "plugins/index",
    deps: FFMPEG_DEPS,
    env: [],
    system: FFMPEG,
    imports: ["videoProcessingPlugin"],
    code: `videoProcessingPlugin()`,
    nextExternal: ["fluent-ffmpeg"],
  },
  "video-streaming": {
    id: "video-streaming",
    package: "@better-media/plugin-video-streaming",
    title: "Video streaming",
    summary: "Transcode videos to adaptive HLS/DASH streams.",
    docs: "plugins/video-streaming",
    deps: FFMPEG_DEPS,
    env: [],
    system: FFMPEG,
    imports: ["videoStreamingPlugin"],
    code: `videoStreamingPlugin()`,
    nextExternal: ["fluent-ffmpeg"],
  },
  "audio-streaming": {
    id: "audio-streaming",
    package: "@better-media/plugin-audio-streaming",
    title: "Audio streaming",
    summary: "Transcode audio to HLS/DASH and progressive renditions.",
    docs: "plugins/audio-streaming",
    deps: FFMPEG_DEPS,
    env: [],
    system: FFMPEG,
    imports: ["audioStreamingPlugin"],
    code: `audioStreamingPlugin()`,
    nextExternal: ["fluent-ffmpeg"],
  },
  cloud: {
    id: "cloud",
    package: "@better-media/plugin-cloud",
    title: "Better Media Cloud",
    summary: "Report uploads and processing to the Better Media dashboard.",
    docs: "plugins/cloud",
    deps: [],
    env: [
      {
        name: "BETTER_MEDIA_API_KEY",
        example: "bm_live_...",
        description: "API key from the Better Media dashboard",
      },
    ],
    imports: ["cloudReporter"],
    // Not an array entry: the reporter wraps the other plugins (see media.ts template).
    code: "",
  },
};

export const BULLMQ_INFO = {
  deps: [
    { name: "@better-media/adapter-jobs-bullmq" },
    { name: "bullmq", range: "^5.0.0" },
  ] as Dependency[],
  env: [
    {
      name: "REDIS_URL",
      example: "redis://localhost:6379",
      description: "Redis connection for the BullMQ job queue",
    },
  ] as EnvVar[],
  docs: "architecture/jobs",
};

/** Packages every setup needs. */
export const BASE_DEPS: Dependency[] = [
  { name: "@better-media/framework" },
  { name: "@better-media/core" },
  { name: "@better-media/cli", dev: true },
];

export const FRAMEWORK_DEPS: Record<Framework, Dependency[]> = {
  nextjs: [],
  express: [{ name: "multer" }, { name: "@types/multer", dev: true }],
  hono: [],
  nestjs: [{ name: "@nestjs/platform-express" }, { name: "@types/multer", dev: true }],
  node: [],
};
