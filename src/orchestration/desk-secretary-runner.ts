import type { DeskSendMessageResponse, UserMessage } from "../contracts/index.js";
import type {
  DeskRuntimeContext,
  DeskSituationSnapshot,
  DeskToolActivityEvent,
} from "./desk-types.js";
import { createSessionKernel } from "./session-kernel.js";

export function buildSituationSnapshotOp(ctx: DeskRuntimeContext): DeskSituationSnapshot {
  return createSessionKernel(ctx).buildSituationSnapshot();
}

export async function drainCallbackQueueOp(ctx: DeskRuntimeContext): Promise<void> {
  return createSessionKernel(ctx).drainCallbackQueue();
}

export async function executeSecretaryRunOp(
  ctx: DeskRuntimeContext,
  input: {
    threadId?: string;
    sessionKind?: "secretary" | "standalone";
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    isCallbackTurn?: boolean;
    allowCallbackDispatch?: boolean;
    preferredTopicId?: string;
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
    onToolActivity?: (evt: DeskToolActivityEvent) => void;
    setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  },
): Promise<DeskSendMessageResponse> {
  return createSessionKernel(ctx).runSecretaryTurn(input);
}
