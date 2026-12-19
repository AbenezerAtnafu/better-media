import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * Build the runtime the same way the app does: createBetterMedia(<config export>).
 * `command` names the CLI command in error messages; `supported` checks the installed framework
 * version has what the command needs.
 */
export async function loadRuntime<T>(
  cwd: string,
  raw: Record<string, unknown>,
  command: { name: string; needs: string; supported: (runtime: T) => boolean }
): Promise<T> {
  if (!raw.storage) {
    throw new Error(
      `[media] Your media config has no \`storage\`. \`media ${command.name}\` builds the runtime ` +
        "from it: export the same options you pass to createBetterMedia (storage, database, plugins)."
    );
  }
  let entry: string;
  try {
    entry = createRequire(path.join(cwd, "package.json")).resolve("@better-media/framework");
  } catch {
    throw new Error('[media] Could not find "@better-media/framework" in this project.');
  }
  const framework = (await import(pathToFileURL(entry).href)) as {
    createBetterMedia?: (config: unknown) => T;
    default?: { createBetterMedia?: (config: unknown) => T };
  };
  const create = framework.createBetterMedia ?? framework.default?.createBetterMedia;
  if (typeof create !== "function") {
    throw new Error("[media] This version of @better-media/framework has no createBetterMedia.");
  }
  const runtime = create(raw);
  if (!command.supported(runtime)) {
    throw new Error(
      `[media] This version of @better-media/framework ${command.needs}. Upgrade it to use ` +
        `\`media ${command.name}\`.`
    );
  }
  return runtime;
}
