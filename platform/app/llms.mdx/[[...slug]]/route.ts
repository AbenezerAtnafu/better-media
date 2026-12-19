import { notFound } from "next/navigation";
import { source } from "@/app/source";
import { getLLMText } from "@/lib/llm";

export const revalidate = false;

/** Served at /docs/<slug>.mdx via a rewrite in next.config.mjs. */
export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();

  return new Response(await getLLMText(page), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}

export function generateStaticParams() {
  return source.generateParams();
}
