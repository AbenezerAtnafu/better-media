import { DocsIndex, bundledDocs, tokenize, type DocsBundle } from "./docs";

const fixture: DocsBundle = {
  version: "9.9.9",
  pages: [
    {
      slug: "",
      url: "/docs",
      title: "Docs",
      description: "Root",
      content: "Welcome.",
    },
    {
      slug: "storage/s3",
      url: "/docs/storage/s3",
      title: "S3",
      description: "Amazon S3 storage adapter.",
      content:
        "Intro about buckets.\n\n## Signed URLs\n\nUse getUrl with expiresIn to create signed URLs.\n\n```ts\n## not a heading\n```\n\n## CORS\n\nConfigure CORS on the bucket.",
    },
    {
      slug: "plugins/audio-streaming",
      url: "/docs/plugins/audio-streaming",
      title: "Audio Streaming",
      description: "HLS and DASH for audio.",
      content: "## Proxy\n\ncreateAudioStreamingProxy serves HLS playlists with Range support.",
    },
  ],
};

describe("tokenize", () => {
  it("lowercases, drops stop words, and splits compound tokens", () => {
    expect(tokenize("How to use plugin-cloud with S3")).toEqual([
      "plugin-cloud",
      "plugin",
      "cloud",
      "s3",
    ]);
  });
});

describe("DocsIndex", () => {
  const index = new DocsIndex(fixture);

  it.each([
    ["storage/s3", "storage/s3"],
    ["/docs/storage/s3", "storage/s3"],
    ["https://better-media.dev/docs/storage/s3#cors", "storage/s3"],
    ["storage/s3.mdx", "storage/s3"],
    ["storage/s3/", "storage/s3"],
    ["", ""],
    ["/docs", ""],
    ["index", ""],
  ])("getPage(%p) → %p", (ref, slug) => {
    expect(index.getPage(ref)?.slug).toBe(slug);
  });

  it("returns undefined for unknown pages", () => {
    expect(index.getPage("nope")).toBeUndefined();
  });

  it("finds the matching section and links to its anchor", () => {
    const [hit] = index.search("signed urls");
    expect(hit).toMatchObject({
      slug: "storage/s3",
      section: "Signed URLs",
      url: "https://better-media.dev/docs/storage/s3#signed-urls",
    });
    expect(hit!.snippet).toContain("signed URLs");
  });

  it("ignores headings inside code blocks", () => {
    expect(index.search("heading").map((h) => h.section)).not.toContain("not a heading");
  });

  it("boosts page titles", () => {
    expect(index.search("audio proxy")[0]?.slug).toBe("plugins/audio-streaming");
  });

  it("returns nothing for stop-word-only or unmatched queries", () => {
    expect(index.search("the and of")).toEqual([]);
    expect(index.search("kubernetes")).toEqual([]);
  });

  it("respects the limit", () => {
    expect(index.search("s3 cors signed bucket audio", 1)).toHaveLength(1);
  });
});

describe("bundled docs", () => {
  const docs = bundledDocs();

  it("includes the real documentation", () => {
    expect(docs.pages.length).toBeGreaterThan(20);
    expect(docs.getPage("plugins/audio-streaming")?.title).toBe("Audio Streaming");
    expect(docs.getPage("overview")?.content).not.toMatch(/^import /m);
  });

  it("answers realistic questions", () => {
    expect(docs.search("audio HLS proxy range")[0]?.slug).toBe("plugins/audio-streaming");
    expect(docs.search("generate migrations cli").map((h) => h.slug)).toContain("architecture/cli");
  });
});
