import type { SseEvent } from "../../shared/protocol.js";
import type { BusinessModule } from "../core/module.js";
import type { KernelDb } from "../db.js";
import type { ToolDefinition, ToolExecutionContext } from "../tools/types.js";
import { createCollaborationCallbacks, type DelegationTurnExecutor } from "./delegation.js";
import {
  collaborationTools,
  compareCandidatesTool,
  delegateTaskTool,
  deriveCandidateTool,
} from "./tools.js";

export interface CollaborationModuleDeps {
  readonly db: KernelDb;
  readonly getEngine: () => DelegationTurnExecutor;
  readonly emit: (event: SseEvent) => void;
}

/**
 * Vertically closed collaboration business module (delegation, multi-candidate comparison,
 * and candidate derivation). When `deps` is provided, tools bind directly to the module's
 * callbacks without requiring extra composition-root glue.
 */
export function createCollaborationModule(
  deps?: CollaborationModuleDeps,
): BusinessModule<ToolExecutionContext> {
  if (!deps) {
    return {
      id: "collaboration",
      createTools() {
        return collaborationTools;
      },
    };
  }

  const callbacks = createCollaborationCallbacks(deps);
  const withBoundCallbacks = (ctx: ToolExecutionContext): ToolExecutionContext => {
    const traceMeta = {
      ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
      ...(ctx.spanId ? { parentSpanId: ctx.spanId } : {}),
      parentRunId: ctx.runId,
    };
    return {
      ...ctx,
      onDelegateTask:
        ctx.onDelegateTask ??
        ((input) =>
          callbacks.onDelegateTask({
            ...input,
            ...traceMeta,
            parentThreadId: ctx.threadId,
            parentPolicy: ctx.policy,
            workspacePath: ctx.workspacePath,
            signal: ctx.signal,
          })),
      onCompareCandidates:
        ctx.onCompareCandidates ??
        ((input) =>
          callbacks.onCompareCandidates({
            ...input,
            ...traceMeta,
            parentThreadId: ctx.threadId,
            parentPolicy: ctx.policy,
            workspacePath: ctx.workspacePath,
            signal: ctx.signal,
          })),
      onDeriveCandidate:
        ctx.onDeriveCandidate ??
        ((input) =>
          callbacks.onDeriveCandidate({
            ...input,
            ...traceMeta,
            parentThreadId: ctx.threadId,
            parentPolicy: ctx.policy,
            workspacePath: ctx.workspacePath,
            signal: ctx.signal,
          })),
    };
  };

  const wrap = (def: ToolDefinition): ToolDefinition => ({
    ...def,
    execute(args, ctx, helpers) {
      return def.execute(args, withBoundCallbacks(ctx), helpers);
    },
  });

  const boundTools: readonly ToolDefinition[] = [
    wrap(delegateTaskTool),
    wrap(compareCandidatesTool),
    wrap(deriveCandidateTool),
  ];

  return {
    id: "collaboration",
    createTools() {
      return boundTools;
    },
  };
}
