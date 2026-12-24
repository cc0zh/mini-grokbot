import { type BusinessModule, defineBuiltinModule } from "../core/module.js";

import { systemClock } from "../infra/timers.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createSecretaryTools, type SecretaryToolsDeps } from "./tools.js";

export const GLOBAL_THREAD_ID = "global";

export type SecretaryModuleDeps = SecretaryToolsDeps;

/**
 * Vertically closed cross-project Secretary & proxy-answer business module.
 * Seeds the protected global orchestrator thread and contributes `orchestratorOnly` tools.
 */
export function createSecretaryModule(
  deps: SecretaryModuleDeps,
): BusinessModule<ToolExecutionContext> {
  const clock = deps.clock ?? systemClock;
  const tools = createSecretaryTools<ToolExecutionContext>(deps);

  return {
    id: "secretary",
    defaultThreadId: GLOBAL_THREAD_ID,
    protectedThreadIds: [GLOBAL_THREAD_ID],
    initDb() {
      const db = deps.db;
      if (!db.getThread(GLOBAL_THREAD_ID)) {
        const now = clock.nowMs();
        db.upsertThread({
          id: GLOBAL_THREAD_ID,
          title: "Global Orchestrator",
          defaultPolicy: { orchestrator: true, readOnly: true },
          createdAt: now,
          updatedAt: now,
        });
      }
    },
    createTools() {
      return tools;
    },
  };
}

export const secretaryModuleRegistration = defineBuiltinModule({
  id: "secretary",
  tables: [],
  db: [
    "getThread",
    "upsertThread",
    "getTopic",
    "listTopics",
    "listThreads",
    "getActiveRunForThread",
    "listPendingDecisions",
    "getDecision",
  ],
  ports: ["spawnTurn", "settleDecision"],
  spawnPolicy: {},
  bind({ db, ports, env }) {
    return createSecretaryModule({
      db,
      spawnTurn: ports.spawnTurn,
      settleDecision: ports.settleDecision,
      clock: env.clock,
      emit: env.emit,
    });
  },
});
