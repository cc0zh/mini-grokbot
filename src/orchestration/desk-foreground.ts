import type {
  DeskSendMessageBody,
  DeskSendMessageResponse,
  SessionKind,
  Topic,
  UserMessage,
  WorkerSession,
} from "../contracts/index.js";
import { bumpThreadEpoch } from "../state/runtime-state.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { createSessionKernel } from "./session-kernel.js";

export async function sendMessageOp(
  ctx: DeskRuntimeContext,
  threadId: string,
  body: DeskSendMessageBody,
): Promise<
  | { status: 200; data: DeskSendMessageResponse }
  | { status: 404; code: "thread_not_found" }
  | { status: 409; code: "thread_busy" | "worker_human_taken_over" | "submission_conflict" }
> {
  return createSessionKernel(ctx).sendMessage(threadId, body);
}

export async function runForegroundSubmissionOp(
  ctx: DeskRuntimeContext,
  input: {
    threadId: string;
    sessionKind: SessionKind;
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    isDirectFollowUp?: boolean;
    preferredTopicId?: string;
    worker?: WorkerSession;
    topic?: Topic;
  },
): Promise<void> {
  const epoch = ctx.store.transaction(() => bumpThreadEpoch(ctx.db, input.threadId));
  return createSessionKernel(ctx).runForegroundTurn(
    {
      threadId: input.threadId,
      sessionKind: input.sessionKind,
      runId: input.runId,
      epoch,
      inputMessage: input.inputMessage,
      ...(input.worker ? { worker: input.worker } : {}),
      ...(input.topic ? { topic: input.topic } : {}),
    },
    input.inputText,
    input.preferredTopicId,
  );
}
