import { source } from "@/app/source";
import { getLLMText } from "@/lib/llm";

export const revalidate = false;

export async function GET() {
  const pages = await Promise.all(source.getPages().map(getLLMText));
  return new Response(pages.join("\n\n---\n\n"), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}
