import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SqliteDatabase = DatabaseSync;
const SCHEMA_VERSION = 1;

const RETIRED_TABLES = [
  "bots",
  "runtime_queue",
  "thread_bots",
  "thread_events",
  "bot_memories",
  "pages",
] as const;

type PrepareSchema = (db: DatabaseSync) => void;
const schemaPreparers = new Map<string, PrepareSchema>();
const registeredDdls = new Map<string, string>();
const appliedModulesByDb = new WeakMap<DatabaseSync, Set<string>>();
const executorByDb = new WeakMap<DatabaseSync, SqliteExecutor>();

export function registerSchemaDdl(moduleId: string, ddl: string, prepare?: PrepareSchema): void {
  if (prepare) schemaPreparers.set(moduleId, prepare);
  registeredDdls.set(moduleId, ddl);
}

function getRegisteredSchemaDdl(moduleIds?: readonly string[]): string {
  const parts = moduleIds
    ? moduleIds.map((id) => registeredDdls.get(id) ?? "").filter(Boolean)
    : [...registeredDdls.values()];
  return parts.join("\n");
}

function markRegisteredDdlsApplied(db: DatabaseSync, moduleIds?: Iterable<string>): void {
  let applied = appliedModulesByDb.get(db);
  if (!applied) {
    applied = new Set();
    appliedModulesByDb.set(db, applied);
  }
  for (const id of moduleIds ?? registeredDdls.keys()) {
    if (registeredDdls.has(id)) applied.add(id);
  }
}

function parseSchemaDdlTables(ddl: string): {
  readonly strictTables: ReadonlyMap<string, readonly string[]>;
} {
  const strictTables = new Map<string, readonly string[]>();
  const headerRe =
    /CREATE\s+(VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)(?:\s+USING\s+[a-z0-9_]+)?\s*\(/gi;
  for (let m = headerRe.exec(ddl); m !== null; m = headerRe.exec(ddl)) {
    const tableName = m[2];
    if (!tableName) continue;
    let depth = 1;
    let quote = "";
    let itemStart = headerRe.lastIndex;
    const items: string[] = [];
    for (let idx = itemStart; idx < ddl.length && depth > 0; idx += 1) {
      const ch = ddl[idx];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) items.push(ddl.slice(itemStart, idx));
      } else if (ch === "," && depth === 1) {
        items.push(ddl.slice(itemStart, idx));
        itemStart = idx + 1;
      }
    }
    if (m[1]) continue;
    const cols = items
      .map((raw) => raw.trim())
      .filter((s) => s && !/^(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(s))
      .map((s) => /^([a-z0-9_]+)\s+/i.exec(s)?.[1])
      .filter((c): c is string => Boolean(c));
    strictTables.set(tableName, Object.freeze(cols));
  }
  return { strictTables };
}

function hasIncompatibleExistingTables(
  db: DatabaseSync,
  expected: ReturnType<typeof parseSchemaDdlTables>,
): boolean {
  const hasTableStmt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  if (RETIRED_TABLES.some((name) => Boolean(hasTableStmt.get(name)))) return true;
  const colsStmt = db.prepare("SELECT name FROM pragma_table_info(?)");
  for (const [tableName, expectedCols] of expected.strictTables) {
    if (!hasTableStmt.get(tableName)) continue;
    const existing = new Set(colsStmt.all(tableName).map((row) => String(row.name)));
    if (existing.size !== expectedCols.length || !expectedCols.every((c) => existing.has(c))) {
      return true;
    }
  }
  return false;
}

export function openDatabase(
  path: string,
  options?: { readonly moduleIds?: readonly string[] },
): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const initialVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const hasExistingTables = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get(),
    );
    const isFresh = initialVersion === 0 && !hasExistingTables;
    const targetDdl = getRegisteredSchemaDdl(options?.moduleIds);
    db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;");
    if (isFresh || initialVersion === SCHEMA_VERSION) {
      for (const id of options?.moduleIds ?? registeredDdls.keys()) schemaPreparers.get(id)?.(db);
    }
    const isCompatible =
      initialVersion === SCHEMA_VERSION &&
      !hasIncompatibleExistingTables(db, parseSchemaDdlTables(targetDdl));
    if (!isFresh && !isCompatible) {
      throw new Error(
        `数据库版本 ${initialVersion} 不兼容（需要 ${SCHEMA_VERSION}）；请删除数据库文件后重启。`,
      );
    }
    if (targetDdl.trim().length > 0) db.exec(targetDdl);
    if (db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("数据库外键一致性检查失败；请删除损坏的数据库文件后重启。");
    }
    db.exec(
      `PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;`,
    );
    markRegisteredDdlsApplied(db, options?.moduleIds);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class SqliteExecutor {
  private txDepth = 0;
  private readonly pendingEffects: Array<() => void> = [];

  constructor(readonly db: DatabaseSync) {
    if (!executorByDb.has(db)) executorByDb.set(db, this);
  }

  ensureModuleDdl(moduleId: string): void {
    let applied = appliedModulesByDb.get(this.db);
    if (!applied) {
      applied = new Set();
      appliedModulesByDb.set(this.db, applied);
    }
    if (applied.has(moduleId)) return;
    const ddl = registeredDdls.get(moduleId);
    if (ddl === undefined) throw new Error(`未注册 SQLite 模块架构：${moduleId}`);
    this.transaction(() => {
      schemaPreparers.get(moduleId)?.(this.db);
      if (hasIncompatibleExistingTables(this.db, parseSchemaDdlTables(ddl))) {
        throw new Error(
          `数据库版本 ${SCHEMA_VERSION} 不兼容（需要 ${SCHEMA_VERSION}）；请删除数据库文件后重启。`,
        );
      }
      this.db.exec(ddl);
      if (this.db.prepare("PRAGMA foreign_key_check").get()) {
        throw new Error("数据库外键一致性检查失败；请删除损坏的数据库文件后重启。");
      }
    });
    // RELEASE can still be rolled back by its parent. Publish only after COMMIT.
    this.afterCommit(() => applied.add(moduleId));
  }

  afterCommit(effect: () => void): void {
    if (this.txDepth === 0) effect();
    else this.pendingEffects.push(effect);
  }

  transaction<T>(operation: () => T, begin = "BEGIN IMMEDIATE"): T {
    const savepoint = this.txDepth ? `sp_desk_${this.txDepth}` : null;
    const mark = this.pendingEffects.length;
    this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : begin);
    this.txDepth++;
    let value: T;
    try {
      value = operation();
      this.db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
    } catch (error) {
      this.pendingEffects.length = mark;
      this.db.exec(
        savepoint
          ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`
          : "ROLLBACK",
      );
      throw error;
    } finally {
      this.txDepth--;
    }
    if (!savepoint && this.pendingEffects.length) {
      const errors: unknown[] = [];
      for (const effect of this.pendingEffects.splice(0)) {
        try {
          effect();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Post-commit effect failed");
    }
    return value;
  }
}

export type SqliteExecutorTarget =
  | DatabaseSync
  | SqliteExecutor
  | { readonly executor: SqliteExecutor };

export function getSqliteExecutor(target: SqliteExecutorTarget): SqliteExecutor {
  if (target instanceof SqliteExecutor) return target;
  if ("executor" in target && target.executor instanceof SqliteExecutor) return target.executor;
  const db = target as DatabaseSync;
  return executorByDb.get(db) ?? new SqliteExecutor(db);
}
