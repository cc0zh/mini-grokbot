import type { SseEvent } from "../../shared/protocol.js";
import { childExecutor } from "../core/execution.js";
import type { BusinessModule } from "../core/module.js";

import type { ToolExecutionContext } from "../tools/types.js";
import {
  type CollaborationData,
  createCollaborationCallbacks,
  type DelegationTurnExecutor,
} from "./delegation.js";
import { collaborationTools, createCollaborationTools } from "./tools.js";

export interface CollaborationModuleDeps {
  readonly db: CollaborationData;
  readonly getEngine: () => DelegationTurnExecutor;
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
          getEngine: () => childExecutor(ctx, deps.getEngine()),
        });
        const traceMeta = {
          ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
          ...(ctx.spanId ? { parentSpanId: ctx.spanId } : {}),
          parentRunId: ctx.runId,
        };
        return {
          onDelegateTask: (input) =>
            callbacks.onDelegateTask({
              ...input,
              ...traceMeta,
              parentThreadId: ctx.threadId,
              parentPolicy: ctx.policy,
              workspacePath: ctx.workspacePath,
              signal: ctx.signal,
            }),
          onCompareCandidates: (input) =>
            callbacks.onCompareCandidates({
              ...input,
              ...traceMeta,
              parentThreadId: ctx.threadId,
              parentPolicy: ctx.policy,
              workspacePath: ctx.workspacePath,
              signal: ctx.signal,
            }),
          onDeriveCandidate: (input) =>
            callbacks.onDeriveCandidate({
              ...input,
              ...traceMeta,
              parentThreadId: ctx.threadId,
              parentPolicy: ctx.policy,
              workspacePath: ctx.workspacePath,
              signal: ctx.signal,
            }),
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
