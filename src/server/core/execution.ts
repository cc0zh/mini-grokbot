import type { CoreRuntimeTracker } from "./runtime.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "./session.js";
import type { KernelToolContext } from "./tools.js";

export interface TurnExecutor {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
}

// Modules cannot install session hooks, choose run IDs or set their own depth.
export type TurnInput = Pick<
  CoreRunTurnRequest,
  | "threadId"
  | "workspacePath"
  | "inputText"
  | "policy"
  | "signal"
  | "takeCheckpoint"
  | "traceId"
  | "parentSpanId"
>;
export type ExecuteTurn = (input: TurnInput) => Promise<CoreRunTurnResult>;
// Standalone fixtures may supply a minimal executor; app composition always
// supplies a tracked function. Keep adapter selection inside the kernel.
export type ExecutionTarget = TurnExecutor | ExecuteTurn;
function invoke(target: ExecutionTarget, input: CoreRunTurnRequest) {
  return typeof target === "function" ? target(input) : target.runTurn(input);
}
export function executeTurn(target: ExecutionTarget, input: TurnInput) {
  const {
    threadId,
    workspacePath,
    inputText,
    policy,
    signal,
    takeCheckpoint,
    traceId,
    parentSpanId,
  } = input;
  return invoke(target, {
    threadId,
    workspacePath,
    inputText,
    ...(policy ? { policy } : {}),
    ...(signal ? { signal } : {}),
    ...(takeCheckpoint !== undefined ? { takeCheckpoint } : {}),
    ...(traceId ? { traceId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
  });
}
export async function executeTrackedTurn(
  tracker: Pick<
    CoreRuntimeTracker,
    "registerThreadAbort" | "unregisterThreadAbort" | "trackInFlight"
  >,
  engine: TurnExecutor,
  req: CoreRunTurnRequest,
) {
  const controller = new AbortController();
  const signal = req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal;
  tracker.registerThreadAbort(req.threadId, controller);
  try {
    return await tracker.trackInFlight(engine.runTurn({ ...req, signal }));
  } finally {
    tracker.unregisterThreadAbort(req.threadId, controller);
  }
}

// A synchronous child borrows the parent's execution slot. Its target still
// has its own stop scope. Only the owner of the tool context can mint it.
export function childExecutor(parent: KernelToolContext, executor: ExecutionTarget): ExecuteTurn {
  return (req) => {
    const traceId = parent.traceId ?? req.traceId;
    const parentSpanId = req.parentSpanId ?? parent.spanId;
    return invoke(executor, {
      ...req,
      signal: parent.signal,
      delegationDepth: (parent.delegationDepth ?? 0) + 1,
      ...(traceId ? { traceId } : {}),
      ...(parentSpanId ? { parentSpanId } : {}),
    });
  };
}
