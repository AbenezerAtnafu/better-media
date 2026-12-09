import type {
  WhereClause,
  CreateOptions,
  FindOptions,
  UpdateOptions,
  DeleteOptions,
  CountOptions,
  DatabaseAdapter,
  DatabaseTransactionAdapter,
} from "./interfaces/adapter.interface";

export type {
  WhereClause,
  CreateOptions,
  FindOptions,
  UpdateOptions,
  DeleteOptions,
  CountOptions,
  DatabaseAdapter,
  DatabaseTransactionAdapter,
};

export type FieldType = "string" | "number" | "boolean" | "date" | "json";

export interface FieldDefinition {
  type: FieldType;
  /** Whether this field is the primary key */
  primaryKey?: boolean;
  /** Whether this field must always have a value */
  required?: boolean;
  /** Whether the values in this field must be unique across the table */
  unique?: boolean;
  /** Default value for new records */
  defaultValue?: unknown | (() => unknown);
  /** Foreign key reference */
  references?: {
    model: string;
    field: string;
    onDelete?: "cascade" | "set null" | "restrict";
  };
}

export interface IndexDefinition {
  fields: string[];
  unique?: boolean;
}

export interface ModelDefinition {
  fields: Record<string, FieldDefinition>;
  indexes?: IndexDefinition[];
  /** Whether to enable soft delete for this model */
  softDelete?: boolean;
}

export type BmSchema = Record<string, ModelDefinition>;

/**
 * Context passed to database hooks.
 */
export interface DatabaseHookContext {
  model: string;
  adapter: DatabaseAdapter;
  transaction?: DatabaseTransactionAdapter;
}

export type HookHandler<T = unknown, R = unknown> = (
  data: T,
  context: DatabaseHookContext
) => Promise<R>;

export interface DbHooks {
  before?: {
    create?: HookHandler<Record<string, unknown>, Record<string, unknown>>[];
    update?: HookHandler<Record<string, unknown>, Record<string, unknown>>[];
    delete?: HookHandler<WhereClause, void>[];
  };
  after?: {
    create?: HookHandler<Record<string, unknown>, void>[];
    update?: HookHandler<Record<string, unknown>, void>[];
    delete?: HookHandler<WhereClause, void>[];
  };
}

export type SqlDialect = "postgres" | "mysql" | "sqlite" | "mssql";

export interface ColumnMetadata {
  name: string;
  dataType: string;
  isNullable: boolean;
  isUnique?: boolean;
}

export interface IndexMetadata {
  name: string;
  /** Indexed columns, in order, as camelCase field names. */
  columns: string[];
}

export interface TableMetadata {
  name: string;
  columns: ColumnMetadata[];
  /**
   * Existing indexes. Adapters that report them get missing schema indexes added by
   * migrations; when left out, indexes are only created with new tables.
   */
  indexes?: IndexMetadata[];
}

export type MigrationOperation =
  | { type: "createTable"; table: string; definition: ModelDefinition }
  | { type: "addColumn"; table: string; field: string; definition: FieldDefinition }
  | { type: "createIndex"; table: string; name: string; fields: string[]; unique?: boolean };
