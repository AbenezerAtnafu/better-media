import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { betterMediaImports, inspectProject } from "./project";

let dir: string;

async function write(rel: string, content: string | object) {
  const file = path.join(dir, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-mcp-"));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("betterMediaImports", () => {
  it("collects named, default, namespace and type imports from @better-media packages", () => {
    const src = `
      import { createBetterMedia, type MediaConfig } from "@better-media/framework";
      import { s3Storage as storage } from '@better-media/adapter-storage-s3';
      import validation, { maxSize } from "@better-media/plugin-validation";
      import * as cloud from "@better-media/plugin-cloud";
      import type { Foo } from "@better-media/core";
      import { z } from "zod";
    `;
    expect(betterMediaImports(src)).toEqual({
      "@better-media/framework": ["createBetterMedia", "MediaConfig"],
      "@better-media/adapter-storage-s3": ["s3Storage"],
      "@better-media/plugin-validation": ["maxSize", "validation"],
      "@better-media/plugin-cloud": ["* as cloud"],
      "@better-media/core": ["Foo"],
    });
  });
});

describe("inspectProject", () => {
  it("reports packages, installed versions, config and docs links", async () => {
    await write("package.json", {
      dependencies: {
        "@better-media/framework": "^0.11.0",
        "@better-media/plugin-validation": "^0.11.0",
        react: "^19.0.0",
      },
      devDependencies: { "@better-media/cli": "^0.11.0" },
    });
    await write("node_modules/@better-media/framework/package.json", { version: "0.11.0" });
    await write("node_modules/@better-media/cli/package.json", { version: "0.11.2" });
    await write(
      "media.config.ts",
      'import { createBetterMedia } from "@better-media/framework";\nexport default {};\n'
    );
    await write("src/app/page.tsx", "");

    // Started from a subdirectory: finds the project root above it.
    const info = await inspectProject(path.join(dir, "src/app"), "0.12.0");

    expect(info.projectRoot).toBe(dir);
    expect(info.docsVersion).toBe("0.12.0");
    expect(info.packages).toEqual([
      {
        name: "@better-media/cli",
        declared: "^0.11.0",
        installed: "0.11.2",
        docs: "architecture/cli",
      },
      {
        name: "@better-media/framework",
        declared: "^0.11.0",
        installed: "0.11.0",
        docs: "architecture/api",
      },
      {
        name: "@better-media/plugin-validation",
        declared: "^0.11.0",
        installed: null,
        docs: "plugins/validation",
      },
    ]);
    expect(info.config).toMatchObject({
      path: path.join(dir, "media.config.ts"),
      imports: { "@better-media/framework": ["createBetterMedia"] },
      truncated: false,
    });
    expect(info.ffmpeg).toBeUndefined();
    expect(info.warnings).toEqual([
      expect.stringContaining(
        "@better-media/plugin-validation is in package.json but not installed"
      ),
    ]);
  });

  it("warns when there is no config file or no Better Media packages", async () => {
    await write("package.json", { dependencies: { "@better-media/framework": "^0.11.0" } });
    await write("node_modules/@better-media/framework/package.json", { version: "0.11.0" });
    const info = await inspectProject(dir, "0.12.0");
    expect(info.config).toBeNull();
    expect(info.warnings).toEqual([expect.stringContaining("No config file found")]);

    await write("package.json", { dependencies: {} });
    expect((await inspectProject(dir, "0.12.0")).warnings).toEqual([
      "No @better-media/* packages in package.json.",
    ]);
  });

  it("checks ffmpeg only when a transcoding plugin is installed", async () => {
    await write("package.json", {
      dependencies: { "@better-media/plugin-audio-streaming": "^0.11.0" },
    });
    await write("node_modules/@better-media/plugin-audio-streaming/package.json", {
      version: "0.11.0",
    });
    await write("media.config.js", "export default {}");
    const info = await inspectProject(dir, "0.12.0", { checkFfmpeg: async () => false });
    expect(info.ffmpeg).toBe(false);
    expect(info.warnings).toEqual([expect.stringContaining("ffmpeg is not on PATH")]);
  });

  it("throws when there is no package.json", async () => {
    await expect(inspectProject(path.parse(dir).root, "0.12.0")).rejects.toThrow(/No package.json/);
  });
});
