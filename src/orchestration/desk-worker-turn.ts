import type { Topic, WorkerSession } from "../contracts/index.js";
import type { DeskRuntimeContext, DeskToolActivityEvent } from "./desk-types.js";
import { prepareTaskCompletionCheckpoint } from "./session-checkpoint.js";
import { createSessionKernel, type WorkerTurnOutcome } from "./session-kernel.js";

export { prepareTaskCompletionCheckpoint, type WorkerTurnOutcome };

export async function executeWorkerTurnOp(
  ctx: DeskRuntimeContext,
  worker: WorkerSession,
  topic: Topic,
  runId: string,
  task: string,
  signal: AbortSignal,
  isHumanTakeover: boolean,
  onProgress?: (cause: "model" | "text" | "tool") => void,
  onTextDelta?: (delta: string) => void,
  onToolActivity?: (evt: DeskToolActivityEvent) => void,
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void,
): Promise<WorkerTurnOutcome> {
  return createSessionKernel(ctx).executeWorkerTurn({
    worker,
    topic,
    runId,
    task,
    signal,
    isHumanTurn: isHumanTakeover,
    ...(onProgress ? { onProgress } : {}),
    ...(onTextDelta ? { onTextDelta } : {}),
    ...(onToolActivity ? { onToolActivity } : {}),
    ...(setSteerHandler ? { setSteerHandler } : {}),
  });
}
