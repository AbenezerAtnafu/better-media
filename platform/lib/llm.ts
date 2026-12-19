import type { InferPageType } from "fumadocs-core/source";
import type { source } from "@/app/source";

export const SITE_URL = "https://better-media.dev";
export const GITHUB_DOCS_URL =
  "https://github.com/AbenezerAtnafu/better-media/blob/main/platform/content/docs";

type DocsPage = InferPageType<typeof source>;

/** URL of the plain-Markdown version of a docs page. */
export function markdownUrl(pageUrl: string): string {
  return `${pageUrl}.mdx`;
}

/** A docs page as Markdown: title, source URL, description, then the body. */
export async function getLLMText(page: DocsPage): Promise<string> {
  const body = (await page.data.getText("processed"))
    // Drop heading anchors like "## Installation [#installation]".
    .replace(/^(\s*#{1,6} .*?) \[#[\w-]+\]$/gm, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return [
    `# ${page.data.title}`,
    `Source: ${SITE_URL}${page.url}`,
    page.data.description ?? "",
    body,
  ]
    .filter(Boolean)
    .join("\n\n");
}
