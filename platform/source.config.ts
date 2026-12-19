import { defineConfig, defineDocs, frontmatterSchema } from "fumadocs-mdx/config";
import { remarkMdxMermaid } from "fumadocs-core/mdx-plugins";
import { z } from "zod";

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    // Export each page as plain Markdown for llms.txt and the .mdx routes.
    postprocess: { includeProcessedMarkdown: true },
  },
});

export const blog = defineDocs({
  dir: "content/blog",
  docs: {
    schema: frontmatterSchema.extend({
      date: z.string(),
      author: z.string().default("Better Media"),
      tags: z.array(z.string()).default([]),
      readingTime: z.number().optional(),
      image: z.string().optional(),
    }),
  },
});

export default defineConfig({
  mdxOptions: {
    remarkPlugins: [remarkMdxMermaid],
  },
});
