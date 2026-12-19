import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server";

async function connect(options: Parameters<typeof createServer>[0] = {}) {
  const server = createServer(options);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
}

describe("MCP server", () => {
  let client: Client;
  beforeAll(async () => {
    client = await connect();
  });
  afterAll(() => client.close());

  it("identifies itself and gives usage instructions", () => {
    expect(client.getServerVersion()?.name).toBe("better-media");
    expect(client.getInstructions()).toContain("project_info");
  });

  it("lists the four read-only tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "get_doc",
      "list_docs",
      "project_info",
      "search_docs",
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("search_docs returns ranked sections with slugs", async () => {
    const out = textOf(
      await client.callTool({ name: "search_docs", arguments: { query: "audio streaming proxy" } })
    );
    expect(out).toMatch(/^1\. Audio Streaming/);
    expect(out).toContain("slug: plugins/audio-streaming");
  });

  it("get_doc returns a full page, and suggests pages when not found", async () => {
    const ok = textOf(
      await client.callTool({ name: "get_doc", arguments: { page: "/docs/plugins/cloud" } })
    );
    expect(ok).toMatch(
      /^# Cloud Reporter\n\nSource: https:\/\/better-media\.dev\/docs\/plugins\/cloud/
    );

    const missing = await client.callTool({
      name: "get_doc",
      arguments: { page: "plugins/audio" },
    });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("plugins/audio-streaming");
  });

  it("list_docs filters by section", async () => {
    const out = textOf(
      await client.callTool({ name: "list_docs", arguments: { section: "storage" } })
    );
    expect(out).toContain("- storage/s3: ");
    expect(out).not.toContain("plugins/");
  });

  it("rejects invalid arguments", async () => {
    const res = await client.callTool({ name: "search_docs", arguments: { query: "" } });
    expect(res.isError).toBe(true);
  });

  it("serves docs pages as resources", async () => {
    const { resources } = await client.listResources();
    const audio = resources.find((r) => r.name === "plugins/audio-streaming");
    expect(audio).toMatchObject({ mimeType: "text/markdown", title: "Audio Streaming" });

    const read = await client.readResource({ uri: audio!.uri });
    expect((read.contents[0] as { text: string }).text).toMatch(/^# Audio Streaming/);

    expect(audio!.uri).toBe("better-media://docs/plugins%2Faudio-streaming");

    await expect(client.readResource({ uri: "better-media://docs/nope" })).rejects.toThrow(
      /No docs page/
    );
  });
});

describe("project_info tool", () => {
  it("inspects the given directory and reports errors as tool errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-mcp-srv-"));
    try {
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ dependencies: { "@better-media/framework": "^0.11.0" } })
      );
      const client = await connect({ cwd: dir, checkFfmpeg: async () => true });
      const info = JSON.parse(
        textOf(await client.callTool({ name: "project_info", arguments: {} }))
      );
      expect(info.projectRoot).toBe(dir);
      expect(info.packages[0].name).toBe("@better-media/framework");

      const bad = await client.callTool({
        name: "project_info",
        arguments: { path: path.parse(dir).root },
      });
      expect(bad.isError).toBe(true);
      await client.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
