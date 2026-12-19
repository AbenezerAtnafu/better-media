"use client";

import { useMemo, useRef } from "react";
import { Check, ChevronDown, Copy, ExternalLink } from "lucide-react";
import { buttonVariants } from "fumadocs-ui/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "fumadocs-ui/components/ui/popover";
import { useCopyButton } from "fumadocs-ui/utils/use-copy-button";
import { SITE_URL } from "@/lib/llm";

type PageActionsProps = {
  /** Site-relative URL of this page's Markdown, e.g. /docs/plugins/cloud.mdx */
  markdownUrl: string;
  /** This page's source file on GitHub. */
  githubUrl: string;
};

const buttonClass = buttonVariants({
  color: "secondary",
  size: "sm",
  className: "gap-2 [&_svg]:size-3.5 [&_svg]:text-fd-muted-foreground",
});

/** "Copy Markdown" + "Open in …" menu shown under each docs page title. */
export function PageActions({ markdownUrl, githubUrl }: PageActionsProps) {
  const cache = useRef<string | null>(null);

  const [copied, onCopy] = useCopyButton(async () => {
    // Pass a promise to ClipboardItem so Safari keeps the user-gesture context.
    const text = cache.current
      ? Promise.resolve(cache.current)
      : fetch(markdownUrl).then(async (res) => {
          const body = await res.text();
          cache.current = body;
          return body;
        });
    await navigator.clipboard.write([
      new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) }),
    ]);
  });

  const items = useMemo(() => {
    const fullUrl = `${SITE_URL}${markdownUrl}`;
    const prompt = encodeURIComponent(`Read ${fullUrl}, I want to ask questions about it.`);
    return [
      { title: "View as Markdown", href: markdownUrl },
      { title: "Open in Claude", href: `https://claude.ai/new?q=${prompt}` },
      { title: "Open in ChatGPT", href: `https://chatgpt.com/?hints=search&q=${prompt}` },
      { title: "Open in Cursor", href: `https://cursor.com/link/prompt?text=${prompt}` },
      { title: "View source on GitHub", href: githubUrl },
    ];
  }, [markdownUrl, githubUrl]);

  return (
    <div className="not-prose mt-4 mb-8 flex flex-wrap items-center gap-2 border-b border-fd-border pb-6">
      <button type="button" className={buttonClass} onClick={onCopy}>
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy Markdown"}
      </button>
      <Popover>
        <PopoverTrigger className={buttonClass}>
          Open in
          <ChevronDown />
        </PopoverTrigger>
        <PopoverContent className="flex w-56 flex-col p-1" align="start">
          {items.map((item) => (
            <a
              key={item.title}
              href={item.href}
              target="_blank"
              rel="noreferrer noopener"
              className="flex items-center justify-between rounded-md px-2 py-1.5 text-sm text-fd-foreground hover:bg-fd-accent hover:text-fd-accent-foreground"
            >
              {item.title}
              <ExternalLink className="size-3.5 text-fd-muted-foreground" />
            </a>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  );
}
