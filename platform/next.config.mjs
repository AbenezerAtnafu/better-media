import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX({
  configPath: "source.config.ts",
});

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  async rewrites() {
    return [
      // Markdown version of any docs page: /docs/plugins/cloud.mdx
      { source: "/docs/:path*.mdx", destination: "/llms.mdx/:path*" },
      // Agents that ask for Markdown get it at the normal URL.
      {
        source: "/docs/:path*",
        has: [{ type: "header", key: "accept", value: "(.*)text/markdown(.*)" }],
        destination: "/llms.mdx/:path*",
      },
    ];
  },
};

export default withMDX(config);
