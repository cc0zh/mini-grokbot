import type { DeskRuntimeContext } from "./desk-types.js";
import { createSessionKernel } from "./session-kernel.js";

export async function runWorkerInBackgroundOp(
  ctx: DeskRuntimeContext,
  workerSessionId: string,
  task: string,
): Promise<void> {
  return createSessionKernel(ctx).runWorkerInBackground(workerSessionId, task);
}
