import bundle from "./generated/docs.json";

export const SITE_URL = "https://better-media.dev";

export interface DocPage {
  /** e.g. "plugins/audio-streaming"; "" for the docs root. */
  slug: string;
  /** Site path, e.g. "/docs/plugins/audio-streaming". */
  url: string;
  title: string;
  description: string;
  /** Page body as MDX. */
  content: string;
}

export interface DocsBundle {
  /** Version of @better-media/mcp the docs were bundled with. */
  version: string;
  pages: DocPage[];
}

export interface SearchHit {
  slug: string;
  url: string;
  pageTitle: string;
  /** Heading of the matching section, if it isn't the page intro. */
  section?: string;
  snippet: string;
  score: number;
}

interface Section {
  page: DocPage;
  heading?: string;
  anchor?: string;
  text: string;
  tokens: string[];
  headingTokens: Set<string>;
}

const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from how i if in is it its of on or so that the this to use using what when where which with you your".split(
    " "
  )
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9_.-]*[a-z0-9]|[a-z0-9]/g) ?? [])
    .flatMap((t) => {
      // Keep "plugin-cloud" searchable as a whole and by its parts.
      const parts = t.split(/[-_.]/).filter(Boolean);
      return parts.length > 1 ? [t, ...parts] : [t];
    })
    .filter((t) => !STOP_WORDS.has(t));
}

function slugifyHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

/** Split a page into its intro plus one section per ## / ### heading (outside code blocks). */
function splitSections(page: DocPage): Section[] {
  const sections: Section[] = [];
  let heading: string | undefined;
  let lines: string[] = [];
  let inFence = false;

  const flush = () => {
    const text = lines.join("\n").trim();
    if (text || heading) {
      const head = heading ?? "";
      sections.push({
        page,
        heading,
        anchor: heading ? slugifyHeading(heading) : undefined,
        text,
        tokens: tokenize(`${head}\n${text}`),
        headingTokens: new Set(tokenize(`${page.title} ${head}`)),
      });
    }
  };

  for (const line of page.content.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence && /^\s*#{2,3}\s+(.+?)\s*$/.exec(line);
    if (m) {
      flush();
      heading = m[1]!.replace(/`/g, "");
      lines = [];
    } else {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

function makeSnippet(text: string, terms: string[], max = 320): string {
  const flat = text
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lower = flat.toLowerCase();
  let at = -1;
  for (const t of terms) {
    at = lower.indexOf(t);
    if (at >= 0) break;
  }
  const start = Math.max(0, at - 80);
  const snippet = flat.slice(start, start + max);
  return `${start > 0 ? "…" : ""}${snippet}${start + max < flat.length ? "…" : ""}`;
}

export class DocsIndex {
  readonly version: string;
  readonly pages: DocPage[];
  private readonly sections: Section[];
  private readonly df = new Map<string, number>();
  private readonly avgLength: number;

  constructor(docs: DocsBundle) {
    this.version = docs.version;
    this.pages = docs.pages;
    this.sections = docs.pages.flatMap(splitSections);
    for (const s of this.sections) {
      for (const t of new Set(s.tokens)) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    }
    this.avgLength =
      this.sections.reduce((n, s) => n + s.tokens.length, 0) / Math.max(1, this.sections.length);
  }

  /** Look up a page by slug, URL or path; tolerant of "/docs/" prefixes, ".mdx" and trailing slashes. */
  getPage(ref: string): DocPage | undefined {
    const slug = ref
      .trim()
      .replace(/^https?:\/\/[^/]+/, "")
      .replace(/#.*$/, "")
      .replace(/^\/?docs\/?/, "")
      .replace(/\.mdx?$/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/index$/, "")
      .replace(/^index$/, "");
    return this.pages.find((p) => p.slug === slug);
  }

  /** BM25 over page sections, with a boost when terms appear in the page title or heading. */
  search(query: string, limit = 5): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    const n = this.sections.length;
    const k1 = 1.2;
    const b = 0.75;

    const scored = this.sections.map((s) => {
      const tf = new Map<string, number>();
      for (const t of s.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      let score = 0;
      for (const term of terms) {
        const f = tf.get(term) ?? 0;
        const df = this.df.get(term) ?? 0;
        if (f > 0) {
          const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
          score +=
            (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * s.tokens.length) / this.avgLength));
        }
        if (s.headingTokens.has(term)) score += 1.5;
      }
      return { s, score };
    });

    const hits: SearchHit[] = [];
    const perPage = new Map<string, number>();
    for (const { s, score } of scored.sort((a, b) => b.score - a.score)) {
      if (score <= 0 || hits.length >= limit) break;
      // At most two sections from one page, so results cover more pages.
      const count = perPage.get(s.page.slug) ?? 0;
      if (count >= 2) continue;
      perPage.set(s.page.slug, count + 1);
      hits.push({
        slug: s.page.slug,
        url: `${SITE_URL}${s.page.url}${s.anchor ? `#${s.anchor}` : ""}`,
        pageTitle: s.page.title,
        section: s.heading,
        snippet: makeSnippet(s.text || s.page.description, terms),
        score: Math.round(score * 100) / 100,
      });
    }
    return hits;
  }
}

let defaultIndex: DocsIndex | undefined;

/** The docs bundled into this package at build time. */
export function bundledDocs(): DocsIndex {
  defaultIndex ??= new DocsIndex(bundle as DocsBundle);
  return defaultIndex;
}
