# @better-media/mcp

An [MCP](https://modelcontextprotocol.io) server for [Better Media](https://better-media.dev). It lets AI coding assistants (Claude Code, Cursor, VS Code Copilot, Windsurf, Claude Desktop) set Better Media up in your project, add plugins, check the setup, and read the documentation, so they write code against the API you actually have installed.

Ask your assistant _"Set up Better Media with S3, Postgres and image thumbnails"_ and it plans the setup for your stack, installs the packages, writes the files, creates the tables, and checks the result.

It runs locally over stdio. There's nothing to host and no account needed, and it works offline.

## Setup

**Claude Code**

```bash
claude mcp add better-media -- npx -y @better-media/mcp
```

Add `--scope project` to share it with your team through `.mcp.json`.

**Cursor**: `.cursor/mcp.json` · **Windsurf**: `~/.codeium/windsurf/mcp_config.json` · **Claude Desktop**: `claude_desktop_config.json`

```json
{
  "mcpServers": {
    "better-media": { "command": "npx", "args": ["-y", "@better-media/mcp"] }
  }
}
```

**VS Code (Copilot)**: `.vscode/mcp.json`

```json
{
  "servers": {
    "better-media": { "type": "stdio", "command": "npx", "args": ["-y", "@better-media/mcp"] }
  }
}
```

## Tools

| Tool           | What it does                                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setup_plan`   | Detects the framework, database, package manager and layout, and returns a step-by-step setup: install commands, complete files and routes, env vars, table commands.       |
| `add_plugin`   | Returns what it takes to add one plugin to an existing setup: install command, the code to add, env vars, and whether ffmpeg or ClamAV is installed.                        |
| `check_setup`  | Checks packages and versions, drivers, config, instance, generated schema, env var names and system tools, and returns a fix for each failure.                              |
| `search_docs`  | Searches the docs and returns the best-matching sections, with links.                                                                                                       |
| `get_doc`      | Returns a full docs page as Markdown, looked up by slug, path or URL.                                                                                                       |
| `list_docs`    | Lists every page, optionally filtered to one section.                                                                                                                       |
| `project_info` | Lists the installed `@better-media/*` packages and versions, shows your `media.config` and what it imports, checks whether ffmpeg is available, and reports setup problems. |

Every docs page is also exposed as an MCP resource (`better-media://docs/<slug>`). Two prompts, `setup` and `add-plugin`, run the whole flow; most assistants show them as slash commands.

`setup_plan` supports Next.js (App Router), Express, Hono, NestJS and plain Node; Postgres, MySQL and SQLite through Kysely or Drizzle (and alongside Prisma), MongoDB, and an in-memory database; S3-compatible storage, Google Cloud Storage, the local filesystem and memory; every plugin; and in-process or BullMQ jobs. Each combination is type-checked against the published packages, and its config is loaded by the real CLI, before release.

The tools never write files or run commands. The assistant does that, so you approve each change as usual. They read `package.json`, `node_modules`, `.env` variable names (never values) and source files as text. They never run your config or any other project code, or connect to your database. They inspect the directory the assistant starts the server in. In Claude Desktop, which doesn't start servers in a project, ask the assistant to pass the project's `path`.

The docs are bundled into the package at release time, so they match the version you install.

## Programmatic use

```ts
import { createServer } from "@better-media/mcp";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

await createServer({ cwd: "/path/to/project" }).connect(new StdioServerTransport());
```
