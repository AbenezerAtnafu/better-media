import { DrizzleDbAdapter, type DrizzleDbOptions } from "./drizzle-db.adapter";
import type { DrizzleDb } from "./drizzle-db-config.interface";
import type { DatabaseAdapter, DeleteOptions } from "@better-media/core";

export * from "./drizzle-db-config.interface";
export * from "./drizzle-db.adapter";

export function drizzleAdapter(db: DrizzleDb, options: DrizzleDbOptions): DatabaseAdapter {
  const adapter = new DrizzleDbAdapter(db, options);
  return new Proxy(adapter, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (key: string) =>
          adapter.findOne({ model: "legacy", where: [{ field: "id", value: key }] });
      }
      if (prop === "put") {
        return async (key: string, data: Record<string, unknown>) =>
          adapter.create({ model: "legacy", data: { id: key, ...data } });
      }
      if (prop === "delete") {
        // `delete(key)` is the old key-value API; `delete({ model, where })` is the real adapter method
        // (used by media.files.delete), so only strings go to the legacy table.
        return async (arg: string | DeleteOptions) =>
          typeof arg === "string"
            ? adapter.delete({ model: "legacy", where: [{ field: "id", value: arg }] })
            : adapter.delete(arg);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}
