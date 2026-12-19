import { llms } from "fumadocs-core/source";
import { source } from "@/app/source";
import { SITE_URL } from "@/lib/llm";

export const revalidate = false;

const HEADER = `# Better Media

> Better Media is a TypeScript media pipeline: uploads, validation, virus scanning, image processing, audio and video streaming, with pluggable storage, database and job adapters.

Each link below is the Markdown version of a page; drop \`.mdx\` for the HTML page. The full documentation as one file: ${SITE_URL}/llms-full.txt
`;

export function GET() {
  // Absolute links to the Markdown version of each page.
  const index = llms(source)
    .index()
    .replace(/\]\((\/docs[^)]*)\)/g, (_, path: string) => `](${SITE_URL}${path}.mdx)`);
  return new Response(`${HEADER}\n${index}`, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}
