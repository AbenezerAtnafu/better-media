import { PLUGIN_INFO, type PluginId } from "./catalog";
import { detectStack } from "./detect";
import { installCommands, systemToolsFor, type PlanOptions } from "./plan";
import { findBetterMediaFiles, findInstanceFile } from "./scan";

function fence(lang: string, code: string): string {
  return `\`\`\`${lang}\n${code.trimEnd()}\n\`\`\``;
}

const NOTES: Partial<Record<PluginId, string>> = {
  validation:
    'Validation runs in `"sync"` mode so a rejected file throws `ValidationError` before a record is kept; route handlers should answer 422. Set `allowedMimeTypes`, `maxBytes` and dimension limits for the app (see the docs page).',
  "virus-scan":
    'The scanner runs in `"sync"` mode and aborts infected uploads with `ValidationError`. ClamAV must be installed where the app runs, with fresh signatures (`freshclam`).',
  "media-processing":
    "Thumbnails are written as versions of the record; read them from `media_versions` or through `media.files`. Processing runs in the background by default.",
  "video-streaming":
    "Transcoding runs in the background. Serve the result with `resolveStreamingUrls` / `createStreamingProxy` from the same package (see the docs page).",
  "audio-streaming":
    "Transcoding runs in the background. Serve the result with `resolveAudioStreamingUrls` / `createAudioStreamingProxy` from the same package (see the docs page).",
  "video-processing": "Runs ffmpeg in the background to extract metadata and thumbnails.",
};

/** Markdown instructions for adding one plugin to an existing setup. */
export async function buildAddPluginPlan(
  start: string,
  plugin: PluginId,
  options: PlanOptions = {}
): Promise<string> {
  const stack = await detectStack(start);
  const info = PLUGIN_INFO[plugin];
  const files = await findBetterMediaFiles(stack.root);
  const instance = findInstanceFile(files);
  const already = instance?.content.includes(info.package) ?? false;

  const out: string[] = [`# Add the ${info.title} plugin`, "", info.summary, ""];

  if (!instance) {
    out.push(
      "**No file calls `createBetterMedia()` yet.** Call `setup_plan` with this plugin in `plugins` to set Better Media up first."
    );
    return out.join("\n");
  }
  if (already) {
    out.push(
      `\`${instance.path}\` already imports ${info.package}. Nothing to add; call \`get_doc\` with \`${info.docs}\` to change its options.`
    );
    return out.join("\n");
  }

  const install = installCommands(
    stack.packageManager,
    [{ name: info.package }, ...info.deps],
    stack.deps
  );
  out.push(
    `## 1. Install`,
    "",
    install.length ? fence("bash", install.join("\n")) : "Already in package.json.",
    ""
  );

  out.push(`## 2. Add it to \`${instance.path}\``, "");
  const importLine = `import { ${info.imports.join(", ")} } from "${info.package}";`;
  if (plugin === "cloud") {
    out.push(
      "Import it, create the reporter next to the storage adapter, and wrap the existing plugins array with it:",
      "",
      fence(
        "ts",
        `${importLine}

const reporter = cloudReporter({ apiKey: process.env.BETTER_MEDIA_API_KEY ?? "" });

// in createBetterMedia({ ... }):
plugins: reporter.wrap([
  /* the existing plugins, unchanged */
]),`
      )
    );
  } else {
    out.push(
      "Add the import and append the entry to the `plugins` array passed to `createBetterMedia`. Order matters: validation and virus scan go first so bad files are rejected before processing.",
      "",
      fence(
        "ts",
        `${importLine}\n\n// in plugins: [ ... ]\n${info.code.replace(/\n {4}/g, "\n  ")},`
      )
    );
  }
  out.push("");

  let step = 3;
  if (info.env.length) {
    out.push(
      `## ${step++}. Environment`,
      "",
      `Add to ${stack.framework === "nextjs" ? "`.env.local`" : "`.env`"} (ask the user for the value; never print or commit it):`,
      "",
      fence("bash", info.env.map((v) => `# ${v.description}\n${v.name}=${v.example}`).join("\n")),
      ""
    );
  }

  const tools = systemToolsFor([plugin]);
  for (const tool of tools) {
    const found = options.hasBinary ? await options.hasBinary(tool.binary) : null;
    out.push(
      `## ${step++}. ${tool.name}`,
      "",
      found
        ? `${tool.name} is on PATH here. Make sure it's installed in production too:`
        : `${tool.name} is ${found === false ? "**not** on PATH" : "required"}. Install it here and wherever the app runs:`,
      "",
      fence(
        "bash",
        `# macOS\n${tool.install.macos}\n# Debian/Ubuntu\n${tool.install.debian}\n# Dockerfile\n${tool.install.docker}`
      ),
      ""
    );
  }

  if (stack.framework === "nextjs" && info.nextExternal?.length) {
    out.push(
      `## ${step++}. Next.js`,
      "",
      `Add ${info.nextExternal.map((p) => `"${p}"`).join(", ")} to \`serverExternalPackages\` in next.config.`,
      ""
    );
  }

  out.push(`## ${step++}. Check`, "");
  if (NOTES[plugin]) out.push(NOTES[plugin]!, "");
  out.push(
    `Options and behaviour: \`get_doc\` with \`${info.docs}\`. When done, call \`check_setup\`.`
  );
  return out.join("\n");
}
