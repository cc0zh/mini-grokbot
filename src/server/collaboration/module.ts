import type { SseEvent } from "../../shared/protocol.js";
import type { SpawnTurnCapability } from "../core/execution.js";
import { type BusinessModule, defineBuiltinModule } from "../core/module.js";

import type { ToolExecutionContext } from "../tools/types.js";
import { type CollaborationData, createCollaborationCallbacks } from "./delegation.js";
import { collaborationTools, createCollaborationTools } from "./tools.js";

export interface CollaborationModuleDeps {
  readonly db: CollaborationData;
  readonly spawnTurn: SpawnTurnCapability;
  readonly emit: (event: SseEvent) => void;
}

/**
 * Vertically closed collaboration business module (delegation, multi-candidate comparison,
 * and candidate derivation). When `deps` is provided, tools close directly over the module's
 * callbacks without requiring extra composition-root or ToolExecutionContext glue.
 */
export function createCollaborationModule(
  deps?: CollaborationModuleDeps,
): BusinessModule<ToolExecutionContext> {
  const tools = deps
    ? createCollaborationTools((ctx) => {
        const callbacks = createCollaborationCallbacks({
          ...deps,
          spawnTurn: ctx.spawnTurn ?? deps.spawnTurn,
        });
        const base = {
          ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
          ...(ctx.spanId ? { parentSpanId: ctx.spanId } : {}),
          parentRunId: ctx.runId,
          parentThreadId: ctx.threadId,
          parentPolicy: ctx.policy,
          workspacePath: ctx.workspacePath,
          signal: ctx.signal,
        };
        return {
          onCompareCandidates: (input) => callbacks.onCompareCandidates({ ...input, ...base }),
          onDeriveCandidate: (input) => callbacks.onDeriveCandidate({ ...input, ...base }),
        };
      })
    : collaborationTools;

  return {
    id: "collaboration",
    createTools() {
      return tools;
    },
  };
}

export const collaborationModuleRegistration = defineBuiltinModule({
  id: "collaboration",
  tables: [],
  db: ["clock", "getThread", "upsertThread", "updateThreadRefs", "trace"],
  ports: ["spawnTurn"],
  bind({ db, ports, env }) {
    return createCollaborationModule({
      db,
      spawnTurn: ports.spawnTurn,
      emit: env.emit,
    });
  },
});
