import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server";

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  // stdout carries the protocol; log to stderr only.
  console.error("better-media MCP server running on stdio");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
