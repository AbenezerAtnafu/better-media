/* In-memory database and storage fakes shared by the runtime specs. */
import type { DatabaseAdapter, StorageAdapter, WhereClause } from "@better-media/core";

type Row = Record<string, unknown>;

export function fakeDatabase() {
  const tables = new Map<string, Row[]>();
  const rows = (model: string) => {
    if (!tables.has(model)) tables.set(model, []);
    return tables.get(model)!;
  };
  const matches = (row: Row, where: WhereClause = []) =>
    where.every((c) =>
      c.operator === "in" ? (c.value as unknown[]).includes(row[c.field]) : row[c.field] === c.value
    );
  const remove = (model: string, where: WhereClause) => {
    const before = rows(model).length;
    tables.set(
      model,
      rows(model).filter((r) => !matches(r, where))
    );
    return before - rows(model).length;
  };
  const db = {
    rows,
    async create({ model, data }: { model: string; data: Row }) {
      rows(model).push(structuredClone(data));
      return data;
    },
    async findOne({ model, where }: { model: string; where?: WhereClause }) {
      return rows(model).find((r) => matches(r, where)) ?? null;
    },
    async findMany({
      model,
      where,
      sortBy,
      limit,
      offset = 0,
      select,
    }: {
      model: string;
      where?: WhereClause;
      sortBy?: { field: string; direction: "asc" | "desc" };
      limit?: number;
      offset?: number;
      select?: string[];
    }) {
      let found = rows(model).filter((r) => matches(r, where));
      if (sortBy) {
        const dir = sortBy.direction === "desc" ? -1 : 1;
        found = [...found].sort((a, b) => {
          const x = a[sortBy.field] as number | string;
          const y = b[sortBy.field] as number | string;
          return x < y ? -dir : x > y ? dir : 0;
        });
      }
      found = found.slice(offset, limit != null ? offset + limit : undefined);
      return select ? found.map((r) => Object.fromEntries(select.map((k) => [k, r[k]]))) : found;
    },
    async update({ model, where, update }: { model: string; where: WhereClause; update: Row }) {
      const row = rows(model).find((r) => matches(r, where));
      if (row) Object.assign(row, structuredClone(update));
      return row ?? null;
    },
    async delete({ model, where }: { model: string; where: WhereClause }) {
      remove(model, where);
    },
    async deleteMany({ model, where }: { model: string; where: WhereClause }) {
      return remove(model, where);
    },
    async count({ model, where }: { model: string; where?: WhereClause }) {
      return rows(model).filter((r) => matches(r, where)).length;
    },
  };
  return db as typeof db & DatabaseAdapter;
}

export function fakeStorage() {
  const store = new Map<string, Buffer>();
  const puts: string[] = [];
  const storage: StorageAdapter = {
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      puts.push(key);
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
    async exists(key) {
      return store.has(key);
    },
    async getSize(key) {
      return store.get(key)?.length ?? null;
    },
  };
  return { storage, store, puts };
}

/** Wait until `check` passes (in-memory jobs run on setImmediate). */
export async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 2000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}
