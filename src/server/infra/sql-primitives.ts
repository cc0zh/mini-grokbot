import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";

export type Row = Record<string, SQLOutputValue>;

const stmtCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

export const nowIso = (): string => new Date().toISOString();

export const encodeText = (text: string): string => JSON.stringify(text);

export function decodeText(value: SQLOutputValue | undefined): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  if (raw.length === 0) return "";
  return JSON.parse(raw) as string;
}

export function stmt(db: DatabaseSync, sql: string): StatementSync {
  let cache = stmtCache.get(db);
  if (!cache) {
    cache = new Map();
    stmtCache.set(db, cache);
  }
  let prepared = cache.get(sql);
  if (!prepared) {
    prepared = db.prepare(sql);
    cache.set(sql, prepared);
  }
  return prepared;
}

export function sqlEnumList(values: readonly string[]): string {
  if (values.length === 0) {
    throw new Error("sqlEnumList requires at least one enum value");
  }
  return values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ");
}

export function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
