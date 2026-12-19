import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { bundledDocs, SITE_URL, type DocsIndex, type DocPage } from "./docs";
import { inspectProject } from "./project";
import {
  DATABASES,
  FRAMEWORKS,
  JOBS,
  ORMS,
  PLUGIN_INFO,
  PLUGINS,
  STORAGES,
  buildAddPluginPlan,
  buildSetupPlan,
  checkSetup,
  hasBinary,
  renderSetupPlan,
  renderSetupReport,
  type PluginId,
} from "./setup";

export const SERVER_NAME = "better-media";

export interface CreateServerOptions {
  /** Docs to serve. Default: the docs bundled into this package. */
  docs?: DocsIndex;
  /** Directory project_info inspects when no path is given. Default: process.cwd(). */
  cwd?: string;
  /** Override the ffmpeg check (tests). */
  checkFfmpeg?: () => Promise<boolean>;
  /** Override the PATH lookup for system tools like ffmpeg and clamscan (tests). */
  hasBinary?: (binary: string) => Promise<boolean>;
}

const INSTRUCTIONS = `Better Media is a TypeScript media pipeline (uploads, validation, virus scanning, image processing, audio/video streaming) with pluggable storage, database and job adapters.

Adding Better Media to a project: call setup_plan and follow its steps (it detects the framework, database and package manager and returns tested code), then call check_setup and fix what it reports. Adding a plugin to an existing setup: call add_plugin.

Before writing or changing other Better Media code:
1. Call project_info to see which @better-media packages and versions the project uses and read its media config.
2. Call search_docs for the task, then get_doc for the relevant pages. Prefer these docs over memory: the API changes between versions.

None of these tools write files or run commands; you do, with the user's approval. Ask the user before applying migrations to a non-local database, and never print secret values.`;

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function docUri(page: DocPage): string {
  return `better-media://docs/${encodeURIComponent(page.slug || "index")}`;
}

function renderPage(page: DocPage): string {
  return [`# ${page.title}`, `Source: ${SITE_URL}${page.url}`, page.description, page.content]
    .filter(Boolean)
    .join("\n\n");
}

/** Build the Better Media MCP server. Connect it to a transport to serve it. */
export function createServer(options: CreateServerOptions = {}): McpServer {
  const docs = options.docs ?? bundledDocs();
  const server = new McpServer(
    { name: SERVER_NAME, version: docs.version },
    { instructions: INSTRUCTIONS }
  );

  server.registerTool(
    "search_docs",
    {
      title: "Search Better Media docs",
      description:
        "Search the Better Media documentation. Returns the best-matching sections with a snippet and the page slug to pass to get_doc.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe("What to look for, e.g. 'signed upload URLs' or 'HLS proxy'."),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum results. Default 5."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      const hits = docs.search(query, limit ?? 5);
      if (hits.length === 0) {
        return text(`No matches for "${query}". Try other words, or call list_docs to browse.`);
      }
      return text(
        hits
          .map(
            (h, i) =>
              `${i + 1}. ${h.pageTitle}${h.section ? ` › ${h.section}` : ""}\n` +
              `   slug: ${h.slug || "index"} · ${h.url}\n` +
              `   ${h.snippet}`
          )
          .join("\n\n")
      );
    }
  );

  server.registerTool(
    "get_doc",
    {
      title: "Read a Better Media docs page",
      description:
        "Return a full Better Media documentation page as Markdown. Accepts a slug ('plugins/audio-streaming'), a docs path or a docs URL.",
      inputSchema: {
        page: z.string().min(1).describe("Slug, path or URL of the page."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ page }) => {
      const found = docs.getPage(page);
      if (!found) {
        const suggestions = docs
          .search(page.replace(/[/-]/g, " "), 3)
          .map((h) => h.slug || "index");
        return {
          ...text(
            `No docs page "${page}".` +
              (suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "") +
              " Call list_docs to see every page."
          ),
          isError: true,
        };
      }
      return text(renderPage(found));
    }
  );

  server.registerTool(
    "list_docs",
    {
      title: "List Better Media docs pages",
      description:
        "List every Better Media documentation page with its slug and one-line description.",
      inputSchema: {
        section: z
          .string()
          .optional()
          .describe("Only pages in this section, e.g. 'plugins', 'storage', 'database'."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ section }) => {
      const prefix = section?.replace(/^\/+|\/+$/g, "");
      const pages = docs.pages.filter(
        (p) => !prefix || p.slug === prefix || p.slug.startsWith(`${prefix}/`)
      );
      if (pages.length === 0) return text(`No pages in section "${section}".`);
      return text(
        `Better Media docs (bundled with @better-media/mcp ${docs.version})\n\n` +
          pages
            .map(
              (p) =>
                `- ${p.slug || "index"}: ${p.title}${p.description ? ` — ${p.description}` : ""}`
            )
            .join("\n")
      );
    }
  );

  server.registerTool(
    "project_info",
    {
      title: "Inspect the project's Better Media setup",
      description:
        "Read-only summary of the current project: installed @better-media packages and versions, the media config file and what it imports, whether ffmpeg is available, and setup warnings. Does not run project code.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Project directory. Default: the directory the server was started in."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path }) => {
      try {
        const info = await inspectProject(path ?? options.cwd ?? process.cwd(), docs.version, {
          checkFfmpeg: options.checkFfmpeg,
        });
        return text(JSON.stringify(info, null, 2));
      } catch (err) {
        return { ...text(err instanceof Error ? err.message : String(err)), isError: true };
      }
    }
  );

  const binary = options.hasBinary ?? hasBinary;
  const projectPath = z
    .string()
    .optional()
    .describe("Project directory. Default: the directory the server was started in.");
  const fail = (err: unknown) => ({
    ...text(err instanceof Error ? err.message : String(err)),
    isError: true,
  });

  server.registerTool(
    "setup_plan",
    {
      title: "Plan a Better Media setup",
      description:
        "Step-by-step plan to add Better Media to the project: install commands for its package manager, the complete files (media config, database, media instance, upload/download/delete routes for Next.js, Express, Hono or NestJS), wiring, environment variables, database table commands and system tools. Detects what it can from the project; anything not detected or given is a default to confirm with the user. Read-only: returns the plan, you apply it.",
      inputSchema: {
        path: projectPath,
        framework: z.enum(FRAMEWORKS).optional().describe("Default: detected from package.json."),
        database: z
          .enum(DATABASES)
          .optional()
          .describe("Default: detected from the drivers or Prisma schema."),
        orm: z
          .enum(ORMS)
          .optional()
          .describe(
            "How a SQL database is accessed. Default: drizzle if the project uses Drizzle, else kysely."
          ),
        storage: z
          .enum(STORAGES)
          .optional()
          .describe("Where file bytes go. Default: detected, else filesystem."),
        plugins: z
          .array(z.enum(PLUGINS))
          .optional()
          .describe(
            `Plugins to include. Default: ["validation"]. ${PLUGINS.map((p) => `${p}: ${PLUGIN_INFO[p].summary}`).join(" ")}`
          ),
        jobs: z
          .enum(JOBS)
          .optional()
          .describe(
            "Background jobs: memory (in-process, default) or bullmq (Redis queue + worker)."
          ),
        routes: z.boolean().optional().describe("Generate HTTP routes. Default true."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path, ...choices }) => {
      try {
        const plan = await buildSetupPlan(path ?? options.cwd ?? process.cwd(), choices, {
          hasBinary: binary,
        });
        return text(renderSetupPlan(plan));
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "add_plugin",
    {
      title: "Add a Better Media plugin",
      description:
        "Instructions to add one plugin to a project that already uses Better Media: install command, the import and plugins-array entry for the file that calls createBetterMedia, environment variables, system tools (ffmpeg, ClamAV) and whether they are installed. Read-only.",
      inputSchema: {
        plugin: z.enum(PLUGINS).describe("The plugin to add."),
        path: projectPath,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ plugin, path }) => {
      try {
        return text(
          await buildAddPluginPlan(path ?? options.cwd ?? process.cwd(), plugin, {
            hasBinary: binary,
          })
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "check_setup",
    {
      title: "Check the Better Media setup",
      description:
        "Verify the project's Better Media setup without running its code or connecting to its database: packages installed and compatible, drivers and plugin dependencies present, CLI config, createBetterMedia instance, generated schema, environment variable names set, ffmpeg/ClamAV on PATH, Next.js bundling. Returns pass/fail per check with a fix. Never reads or prints secret values.",
      inputSchema: { path: projectPath },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path }) => {
      try {
        return text(
          renderSetupReport(
            await checkSetup(path ?? options.cwd ?? process.cwd(), { hasBinary: binary })
          )
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerPrompt(
    "setup",
    {
      title: "Set up Better Media",
      description:
        "Add Better Media to this project end to end: plan, install, write files, migrate, verify.",
      argsSchema: {
        goal: z
          .string()
          .optional()
          .describe("What you need, e.g. 'S3 and Postgres, image thumbnails and virus scanning'."),
      },
    },
    ({ goal }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Set up Better Media in this project${goal ? `. What I need: ${goal}` : ""}.

1. Call setup_plan. Pass the choices my request makes clear (framework, database, orm, storage, plugins, jobs); leave the rest for it to detect.
2. If the plan lists defaults to confirm, show them to me with their options and wait for my answer, then call setup_plan again with my choices.
3. Carry out the steps in order: run the install commands, write the files (merge into files that exist), wire the routes or module into the app, and add the environment variable names. Ask me for real secret values instead of making them up, and never print them.
4. Create the database tables as the plan says. Ask me before applying migrations to any database that isn't local.
5. Call check_setup and fix every failure, then run it again until nothing fails.
6. Tell me what changed, anything left for me to do, and how to try an upload.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "add-plugin",
    {
      title: "Add a Better Media plugin",
      description: `Add a plugin to an existing Better Media setup. Plugins: ${PLUGINS.join(", ")}.`,
      argsSchema: {
        plugin: z.string().describe(`One of: ${PLUGINS.join(", ")}.`),
      },
    },
    ({ plugin }) => {
      const known = (PLUGINS as readonly string[]).includes(plugin);
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: known
                ? `Add the ${PLUGIN_INFO[plugin as PluginId].title} plugin (${plugin}) to this project's Better Media setup. Call add_plugin with plugin "${plugin}" and follow its steps, read the docs page it points to if I need options beyond the defaults, then call check_setup and fix any failure.`
                : `I want to add the Better Media plugin "${plugin}". That isn't one of ${PLUGINS.join(", ")}; ask me which one I meant, then call add_plugin with it.`,
            },
          },
        ],
      };
    }
  );

  server.registerResource(
    "docs",
    new ResourceTemplate("better-media://docs/{slug}", {
      list: async () => ({
        resources: docs.pages.map((p) => ({
          uri: docUri(p),
          name: p.slug || "index",
          title: p.title,
          description: p.description,
          mimeType: "text/markdown",
        })),
      }),
    }),
    {
      title: "Better Media docs page",
      description: "A Better Media documentation page as Markdown.",
      mimeType: "text/markdown",
    },
    async (uri, { slug }) => {
      const raw = decodeURIComponent(Array.isArray(slug) ? slug.join("/") : String(slug));
      const page = docs.getPage(raw === "index" ? "" : raw);
      if (!page) throw new Error(`No docs page "${raw}".`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderPage(page) }] };
    }
  );

  return server;
}
