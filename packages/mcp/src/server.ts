import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { bundledDocs, SITE_URL, type DocsIndex, type DocPage } from "./docs";
import { inspectProject } from "./project";

export const SERVER_NAME = "better-media";

export interface CreateServerOptions {
  /** Docs to serve. Default: the docs bundled into this package. */
  docs?: DocsIndex;
  /** Directory project_info inspects when no path is given. Default: process.cwd(). */
  cwd?: string;
  /** Override the ffmpeg check (tests). */
  checkFfmpeg?: () => Promise<boolean>;
}

const INSTRUCTIONS = `Better Media is a TypeScript media pipeline (uploads, validation, virus scanning, image processing, audio/video streaming) with pluggable storage, database and job adapters.

Before writing or changing Better Media code:
1. Call project_info to see which @better-media packages and versions the project uses and read its media config.
2. Call search_docs for the task, then get_doc for the relevant pages. Prefer these docs over memory: the API changes between versions.`;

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
