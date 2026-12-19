/* global console */
// Bundle the docs site's MDX pages into src/generated/docs.json so the MCP
// server ships with docs that match its own version and works offline.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const docsDir = path.resolve(pkgDir, "../../platform/content/docs");
const outFile = path.join(pkgDir, "src/generated/docs.json");

async function walk(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return e.name.endsWith(".mdx") || e.name.endsWith(".md") ? [full] : [];
    })
  );
  return files.flat();
}

function parseFrontmatter(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return { data: {}, body: source };
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^(\w+):\s*(.*)$/.exec(line);
    if (!m) continue;
    data[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { data, body: source.slice(match[0].length) };
}

function slugFor(file) {
  const rel = path.relative(docsDir, file).split(path.sep).join("/");
  const noExt = rel.replace(/\.mdx?$/, "");
  return noExt === "index" ? "" : noExt.replace(/\/index$/, "");
}

const files = (await walk(docsDir)).sort();
const pages = [];
for (const file of files) {
  const raw = await fs.readFile(file, "utf8");
  const { data, body } = parseFrontmatter(raw);
  const slug = slugFor(file);
  pages.push({
    slug,
    url: `/docs${slug ? `/${slug}` : ""}`,
    title: data.title ?? slug,
    description: data.description ?? "",
    // MDX import/export lines are build plumbing, not documentation.
    content: body
      .split("\n")
      .filter((l) => !/^(import|export)\s/.test(l))
      .join("\n")
      .trim(),
  });
}

const pkg = JSON.parse(await fs.readFile(path.join(pkgDir, "package.json"), "utf8"));
await fs.mkdir(path.dirname(outFile), { recursive: true });
await fs.writeFile(outFile, JSON.stringify({ version: pkg.version, pages }));
console.log(`bundled ${pages.length} docs pages -> ${path.relative(pkgDir, outFile)}`);
