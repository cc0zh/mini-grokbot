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

export function hasSqliteTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    stmt(db, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(tableName),
  );
}

export function sqlEnumList(values: readonly string[]): string {
  if (values.length === 0) {
    throw new Error("sqlEnumList requires at least one enum value");
  }
  return values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ");
}

export function hasLoneSurrogateOrNul(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
