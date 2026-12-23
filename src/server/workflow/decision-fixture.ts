import type { SettleDecisionRequest } from "../core/decisions.js";
import { createKernelRuntime } from "../core/runtime.js";
import type { KernelDb } from "../db.js";
import { ADVANCE_COMMAND, type WorkflowEngine } from "./engine.js";

// Exercise the production transaction and job handler even in model-checking
// traces, where each transition may close and reopen its own database.
export function workflowDecisions(db: KernelDb, engine: WorkflowEngine) {
  const runtime = createKernelRuntime({
    db,
    clock: db.clock,
    defaultWorkspacePath: "",
    canContinueTurn: false,
    engine: {
      runTurn: async () => {
        throw Error("Unexpected unclaimed turn");
      },
      resolveDecision: async (ctx) => ({
        kind: "continue_turn",
        decisionStatus: "resolved",
        inputText: ctx.text ?? "",
      }),
      decisionResolvers: [engine.createDecisionResolver()],
    },
    continuationHandlers: [engine.createDecisionContinuationHandler()],
    commandHandlers: { [ADVANCE_COMMAND]: engine.resumeCommand },
  });
  return runtime;
}
export async function settleWorkflow(
  db: KernelDb,
  engine: WorkflowEngine,
  request: SettleDecisionRequest,
) {
  const runtime = workflowDecisions(db, engine);
  try {
    return await runtime.decisionService.settle(request);
  } finally {
    await runtime.close();
  }
}
