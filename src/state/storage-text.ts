import type { DatabaseSync, SQLOutputValue, StatementSync } from "node:sqlite";

export const encodeText = (text: string) => JSON.stringify(text);
export const decodeText = (value: SQLOutputValue | undefined) =>
  JSON.parse(String(value)) as string;

const stmtCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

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
