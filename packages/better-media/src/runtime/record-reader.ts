import type { DatabaseAdapter, MediaRecordReader } from "@better-media/core";

/**
 * Pages through the `media` table by id (keyset paging: each page is one
 * indexed range query, however far in). Every row, soft-deleted ones included:
 * callers skip what they don't want, so paging stays a plain range scan.
 * Given to plugins as `runtime.records`; `media sync` builds one from your config.
 */
export function createRecordReader(database: DatabaseAdapter): MediaRecordReader {
  return {
    page({ after, limit }) {
      return database.findMany({
        model: "media",
        where: after ? [{ field: "id", operator: ">", value: after }] : undefined,
        sortBy: { field: "id", direction: "asc" },
        limit,
      });
    },
    count() {
      return database.count({ model: "media" });
    },
  };
}
