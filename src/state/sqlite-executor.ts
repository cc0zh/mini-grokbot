import type { DatabaseSync } from "node:sqlite";

const registeredDdls = new Map<string, string>();
const appliedModulesByDb = new WeakMap<DatabaseSync, Set<string>>();
const executorByDb = new WeakMap<DatabaseSync, SqliteExecutor>();

export function registerSchemaDdl(moduleId: string, ddl: string): void {
  registeredDdls.set(moduleId, ddl);
}

export function getRegisteredSchemaDdl(): string {
  return [...registeredDdls.values()].join("\n");
}

export function markRegisteredDdlsApplied(db: DatabaseSync): void {
  let applied = appliedModulesByDb.get(db);
  if (!applied) {
    applied = new Set();
    appliedModulesByDb.set(db, applied);
  }
  for (const moduleId of registeredDdls.keys()) {
    applied.add(moduleId);
  }
}

export class SqliteExecutor {
  private txDepth = 0;
  private readonly pendingEffects: Array<() => void> = [];

  constructor(readonly db: DatabaseSync) {
    if (!executorByDb.has(db)) {
      executorByDb.set(db, this);
    }
  }

  ensureModuleDdl(moduleId: string, ddl: string): void {
    let applied = appliedModulesByDb.get(this.db);
    if (!applied) {
      applied = new Set();
      appliedModulesByDb.set(this.db, applied);
    }
    if (applied.has(moduleId)) return;
    this.db.exec(ddl);
    applied.add(moduleId);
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
  let executor = executorByDb.get(db);
  if (!executor) {
    executor = new SqliteExecutor(db);
    executorByDb.set(db, executor);
  }
  return executor;
}
