import { MigrationPlanner, applyOperationsToMetadata, indexName } from "./plan";
import type { BmSchema, TableMetadata } from "./types";

const schema: BmSchema = {
  media: {
    fields: {
      id: { type: "string", primaryKey: true },
      storageKey: { type: "string" },
      checksumSha256: { type: "string" },
    },
    indexes: [{ fields: ["checksumSha256", "storageKey"] }, { fields: ["storageKey"] }],
  },
};

const columns = [
  { name: "id", dataType: "text", isNullable: false },
  { name: "storageKey", dataType: "text", isNullable: true },
  { name: "checksumSha256", dataType: "text", isNullable: true },
];

describe("MigrationPlanner indexes", () => {
  const planner = new MigrationPlanner("postgres");

  it("adds a schema index the table is missing", () => {
    const tables: TableMetadata[] = [
      {
        name: "media",
        columns,
        indexes: [
          { name: "media_pkey", columns: ["id"] },
          {
            name: "idx_media_checksum_sha256_storage_key",
            columns: ["checksumSha256", "storageKey"],
          },
        ],
      },
    ];

    expect(planner.plan(schema, tables)).toEqual([
      {
        type: "createIndex",
        table: "media",
        name: "idx_media_storage_key",
        fields: ["storageKey"],
        unique: undefined,
      },
    ]);
  });

  it("matches indexes by columns, whatever they are called", () => {
    const tables: TableMetadata[] = [
      {
        name: "media",
        columns,
        indexes: [
          { name: "a", columns: ["checksumSha256", "storageKey"] },
          { name: "b", columns: ["storageKey"] },
        ],
      },
    ];

    expect(planner.plan(schema, tables)).toEqual([]);
  });

  it("leaves indexes alone when the adapter doesn't report them", () => {
    expect(planner.plan(schema, [{ name: "media", columns }])).toEqual([]);
  });

  it("names indexes after the table and columns", () => {
    expect(indexName("media_versions", ["storageKey"])).toBe("idx_media_versions_storage_key");
  });

  it("projects new indexes into the metadata", () => {
    const after = applyOperationsToMetadata(
      [{ name: "media", columns, indexes: [] }],
      [
        {
          type: "createIndex",
          table: "media",
          name: "idx_media_storage_key",
          fields: ["storageKey"],
        },
      ],
      "postgres"
    );
    expect(after[0]!.indexes).toEqual([{ name: "idx_media_storage_key", columns: ["storageKey"] }]);
  });
});
