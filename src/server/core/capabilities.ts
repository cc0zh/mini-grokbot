import type { KernelDb, ModuleSql } from "../db.js";
import { validateModuleSchemaSql, validateModuleSql } from "./sql-guard.js";

export const CAPABILITY_BADGE = Symbol.for("mini-grokbot.capability.badge");
const FORBIDDEN = new Set([
  "raw",
  "close",
  "insertRun",
  "updateRun",
  "upsertDecision",
  "transitionDecisionStatus",
  "expireDecisions",
  "applyModuleSchema",
]);

export type { ModuleSql };

export type ForbiddenDbKey =
  | "raw"
  | "close"
  | "insertRun"
  | "updateRun"
  | "upsertDecision"
  | "transitionDecisionStatus"
  | "expireDecisions"
  | "applyModuleSchema";

export type GrantableDbKey = Exclude<keyof KernelDb, ForbiddenDbKey>;

export type DirectGrantableDbKey = Exclude<GrantableDbKey, "trace">;

export type BadgedDbCapability<K extends keyof KernelDb> = Readonly<Pick<KernelDb, K>>;

export type TopicLookupCapability = BadgedDbCapability<"getTopic">;

export type TraceRecorderCapability = Pick<KernelDb["trace"], "record">;

export type ModuleStorageCapability<K extends keyof KernelDb = never> = BadgedDbCapability<K> & {
  readonly sql: ModuleSql;
  readonly applyModuleSchema: KernelDb["applyModuleSchema"];
  readonly trace: TraceRecorderCapability;
};

export function getCapabilityBadge(cap: unknown): string | undefined {
  const val =
    cap && typeof cap === "object" ? (cap as Record<symbol, unknown>)[CAPABILITY_BADGE] : undefined;
  return typeof val === "string" ? val : undefined;
}

function defineBadge<T extends object>(target: T, tag: string): Readonly<T> {
  Object.defineProperty(target, CAPABILITY_BADGE, {
    value: tag,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return Object.freeze(target);
}

/**
 * Derives a frozen, badged capability from an existing badged capability.
 * Verifies the source carries `CAPABILITY_BADGE`, omits any excluded keys,
 * attaches additional frozen properties, re-applies the same non-enumerable
 * `CAPABILITY_BADGE`, and freezes the result.
 */
export function deriveCapability<
  Base extends object,
  Ext extends object,
  OmitKeys extends keyof Base = never,
>(
  base: Base,
  extension: Ext,
  options?: { readonly omit?: readonly OmitKeys[] },
): Readonly<Omit<Base, OmitKeys> & Ext> {
  const tag = getCapabilityBadge(base);
  if (!tag) {
    throw Error("Cannot derive capability from an unbadged object");
  }
  const omitted = new Set<PropertyKey>(options?.omit ?? []);
  const out: Record<PropertyKey, unknown> = {};
  for (const key of Object.keys(base)) {
    if (!omitted.has(key)) {
      out[key] = (base as Record<string, unknown>)[key];
    }
  }
  const extRecord = extension as Record<string, unknown>;
  for (const key of Object.keys(extRecord)) {
    if (FORBIDDEN.has(key)) {
      throw Error(`Forbidden capability method "${key}" for badge "${tag}"`);
    }
    out[key] = extRecord[key];
  }
  return defineBadge(out as Omit<Base, OmitKeys> & Ext, tag);
}

// Materialize only requested methods with a non-enumerable audit badge and freeze.
export function grant<K extends keyof KernelDb>(
  db: KernelDb,
  badge: string,
  ...keys: K[]
): BadgedDbCapability<K> {
  const tag = badge.trim();
  if (!tag) throw Error("Capability badge must be non-empty");
  const out = {} as Pick<KernelDb, K>;
  for (const key of keys) {
    if (FORBIDDEN.has(String(key)))
      throw Error(`Forbidden capability method "${String(key)}" for badge "${tag}"`);
    out[key] = db[key];
  }
  return defineBadge(out, tag);
}

// Mint a badged restricted storage capability for modules owning private tables.
// Never exposes KernelDb or raw DatabaseSync.
export function grantModuleStorage<K extends keyof KernelDb>(
  db: KernelDb,
  badge: string,
  tables: readonly string[],
  ...keys: K[]
): ModuleStorageCapability<K> {
  const tag = badge.trim();
  const ownedTables = new Set(tables.map((t) => t.toLowerCase()));
  const sql: ModuleSql = Object.freeze({
    exec: (s: string) => {
      validateModuleSql(s, ownedTables, tag, { allowMultiStatement: true });
      return db.raw.exec(s);
    },
    prepare: (s: string) => {
      validateModuleSql(s, ownedTables, tag, { allowMultiStatement: false });
      return db.raw.prepare(s);
    },
  });
  return defineBadge(
    {
      ...grant(db, tag, ...keys),
      sql,
      applyModuleSchema(schemaSql, tableNames = tables) {
        for (const name of tableNames) {
          if (!ownedTables.has(name.toLowerCase())) {
            throw Error(`Module "${tag}" cannot apply schema for unowned table "${name}"`);
          }
        }
        validateModuleSchemaSql(schemaSql, ownedTables, tag);
        db.applyModuleSchema(schemaSql, tableNames);
      },
      trace: Object.freeze({ record: db.trace.record }),
    },
    tag,
  );
}

export type ThreadTools = Pick<
  KernelDb,
  | "clock"
  | "getThread"
  | "listActiveMessages"
  | "searchMessages"
  | "updateThreadTodos"
  | "upsertThread"
  | "updateThreadRefs"
> & { trace?: Pick<KernelDb["trace"], "record"> };

export function threadTools(db: KernelDb, threadId: string): ThreadTools {
  const check = (id: string) => {
    if (id !== threadId) throw Error("Thread outside execution scope");
  };
  return {
    clock: db.clock,
    trace: { record: (event) => db.trace.record(event) },
    getThread(id) {
      const t = db.getThread(id);
      return id === threadId || t?.parentThreadId === threadId ? t : null;
    },
    listActiveMessages: (id, opts) => (check(id), db.listActiveMessages(id, opts)),
    searchMessages: (query, opts) => db.searchMessages(query, { ...opts, threadId }),
    updateThreadTodos: (id, todos, now) => (check(id), db.updateThreadTodos(id, todos, now)),
    upsertThread(thread) {
      if (thread.parentThreadId !== threadId) throw Error("Child thread outside parent scope");
      return db.upsertThread(thread);
    },
    updateThreadRefs(id, refs, now) {
      if (db.getThread(id)?.parentThreadId !== threadId)
        throw Error("Child thread outside parent scope");
      db.updateThreadRefs(id, refs, now);
    },
  };
}
