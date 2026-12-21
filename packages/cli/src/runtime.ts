import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  getAdapter,
  isPgPoolLike,
  type DatabaseAdapter,
  type GetAdapterOptions,
} from "@better-media/core";

type Framework = Record<string, unknown> & { default?: Record<string, unknown> };

/**
 * Imports the project's own `@better-media/framework`. The CLI can't depend on the framework
 * (the framework depends on the CLI), so it is resolved from the project directory.
 */
async function importFramework(cwd: string): Promise<Framework> {
  let entry: string;
  try {
    entry = createRequire(path.join(cwd, "package.json")).resolve("@better-media/framework");
  } catch {
    throw new Error('[media] Could not find "@better-media/framework" in this project.');
  }
  return (await import(pathToFileURL(entry).href)) as Framework;
}

function frameworkExport<T>(framework: Framework, name: string): T | undefined {
  return (framework[name] ?? framework.default?.[name]) as T | undefined;
}

/**
 * The config's database as a DatabaseAdapter. A bare `pg` Pool (what `media init` writes) is
 * wrapped with the framework's built-in Postgres adapter, the same one createBetterMedia uses.
 */
export async function loadDatabaseAdapter(
  cwd: string,
  config: GetAdapterOptions
): Promise<DatabaseAdapter> {
  const database = config.database ?? (await config.createDatabase?.());
  if (!isPgPoolLike(database) || typeof (database as { create?: unknown }).create === "function") {
    return getAdapter({ database });
  }

  let framework: Framework;
  try {
    framework = await importFramework(cwd);
  } catch {
    throw new Error(
      "[media] Your config passes a pg Pool as `database`. Install @better-media/framework, " +
        "which wraps it with its Postgres adapter, or pass a KyselyDbAdapter instead."
    );
  }
  const toDatabaseAdapter = frameworkExport<(db: unknown) => DatabaseAdapter>(
    framework,
    "toDatabaseAdapter"
  );
  if (typeof toDatabaseAdapter !== "function") {
    throw new Error(
      "[media] This version of @better-media/framework can't wrap a pg Pool. Upgrade it, or " +
        "pass a KyselyDbAdapter as `database`."
    );
  }
  return toDatabaseAdapter(database);
}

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
  const framework = await importFramework(cwd);
  const create = frameworkExport<(config: unknown) => T>(framework, "createBetterMedia");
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
