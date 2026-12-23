import type { KernelDb } from "../db.js";

// Materialize only the requested methods. A TypeScript Pick alone would leave
// the connection and all writers reachable at runtime.
export function grant<K extends keyof KernelDb>(db: KernelDb, ...keys: K[]): Pick<KernelDb, K> {
  const result = {} as Pick<KernelDb, K>;
  for (const key of keys) result[key] = db[key];
  return Object.freeze(result);
}

export type ThreadTools = Pick<
  KernelDb,
  "getThread" | "listActiveMessages" | "searchMessages" | "updateThreadTodos"
>;
export function threadTools(db: KernelDb, threadId: string): ThreadTools {
  const check = (id: string) => {
    if (id !== threadId) throw Error("Thread outside execution scope");
  };
  return {
    getThread(id) {
      const thread = db.getThread(id);
      return id === threadId || thread?.parentThreadId === threadId ? thread : null;
    },
    listActiveMessages(id, opts) {
      check(id);
      return db.listActiveMessages(id, opts);
    },
    searchMessages(query, opts) {
      return db.searchMessages(query, { ...opts, threadId });
    },
    updateThreadTodos(id, todos, now) {
      check(id);
      return db.updateThreadTodos(id, todos, now);
    },
  };
}
