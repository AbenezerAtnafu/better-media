# @better-media/mcp

An [MCP](https://modelcontextprotocol.io) server for [Better Media](https://better-media.dev). It gives AI coding assistants (Claude Code, Cursor, VS Code Copilot, Windsurf, Claude Desktop) the Better Media documentation and a read-only view of your project's setup, so they write code against the API you actually have installed.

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
| `search_docs`  | Searches the docs and returns the best-matching sections, with links.                                                                                                       |
| `get_doc`      | Returns a full docs page as Markdown, looked up by slug, path or URL.                                                                                                       |
| `list_docs`    | Lists every page, optionally filtered to one section.                                                                                                                       |
| `project_info` | Lists the installed `@better-media/*` packages and versions, shows your `media.config` and what it imports, checks whether ffmpeg is available, and reports setup problems. |

Every docs page is also exposed as an MCP resource (`better-media://docs/<slug>`).

All tools are read-only. `project_info` reads `package.json`, `node_modules` and your config file as text. It never runs your config or any other project code. It inspects the directory the assistant starts the server in. In Claude Desktop, which doesn't start servers in a project, ask the assistant to pass the project's `path`.

The docs are bundled into the package at release time, so they match the version you install.

## Programmatic use

```ts
import { createServer } from "@better-media/mcp";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

await createServer({ cwd: "/path/to/project" }).connect(new StdioServerTransport());
```
