import type {
  DeskSendMessageBody,
  DeskSendMessageResponse,
  Topic,
  UserMessage,
  WorkerSession,
} from "../contracts/index.js";
import { executeSecretaryRunOp } from "./desk-secretary-runner.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
} from "./desk-types.js";
import { executeWorkerTurnOp } from "./desk-worker-turn.js";

export async function sendMessageOp(
  ctx: DeskRuntimeContext,
  threadId: string,
  body: DeskSendMessageBody,
): Promise<
  | { status: 200; data: DeskSendMessageResponse }
  | { status: 404; code: "thread_not_found" }
  | { status: 409; code: "thread_busy" | "worker_human_taken_over" | "submission_conflict" }
> {
  if (threadId === "secretary") {
    ctx.preemptCallbackDrain();
  }

  const admission = ctx.store.transaction<
    | { kind: "replay"; data: DeskSendMessageResponse }
    | {
        kind: "steered";
        sessionKind: "secretary" | "worker";
        userMessage: UserMessage;
        worker: WorkerSession | null;
      }
    | {
        kind: "admitted";
        sessionKind: "secretary" | "worker";
        runId: string;
        inputMessage: UserMessage;
        worker?: WorkerSession;
        topic?: Topic;
      }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "submission_conflict" }
  >(() => {
    if (threadId === "secretary") {
      ctx.store.ensureSecretarySession();
    }
    const kind = ctx.store.getThreadKind(threadId);
    if (!kind) return { status: 404, code: "thread_not_found" };

    const existing = ctx.store.findRunBySubmission(threadId, body.submissionId);
    if (existing) {
      if (existing.inputMessage.text !== body.text) {
        return { status: 409, code: "submission_conflict" };
      }
      const worker = kind === "worker" ? ctx.store.getWorkerSession(threadId) : null;
      return {
        kind: "replay",
        data: {
          userMessage: existing.inputMessage,
          assistantMessage: existing.assistantMessage,
          workerSession: worker,
          attentionItem: null,
          blockedToolAttempts: [],
        },
      };
    }

    const steeredPrev = ctx.steeredReceipts.get(threadId)?.get(body.submissionId);
    if (steeredPrev) {
      if (steeredPrev.text !== body.text) {
        return { status: 409, code: "submission_conflict" };
      }
      return { kind: "replay", data: steeredPrev.response };
    }

    ctx.ensureSystemBots();

    if (ctx.activeForeground.has(threadId)) {
      const msgId = ctx.store.appendUserMessage(threadId, body.text);
      const userMessage: UserMessage = {
        author: "user",
        id: msgId,
        text: body.text,
        createdAt: new Date().toISOString(),
      };
      const worker =
        kind === "worker"
          ? (ctx.store.updateWorkerState(threadId, "human_taken_over") ??
            ctx.store.getWorkerSession(threadId))
          : null;
      return {
        kind: "steered",
        sessionKind: kind,
        userMessage,
        worker,
      };
    }

    if (kind === "worker") {
      const runningBg = ctx.activeWorkers.get(threadId);
      if (runningBg) {
        runningBg.watchdog?.dispose();
        runningBg.controller.abort();
        ctx.activeWorkers.delete(threadId);
      }
      ctx.autoRetryCountByWorker.delete(threadId);
      const activeRunId = ctx.store.getActiveRunId(threadId);
      if (activeRunId) {
        ctx.store.failDeskRun(threadId, activeRunId, "interrupted");
      }
      const prevWorker = ctx.store.getWorkerSession(threadId);
      if (prevWorker && prevWorker.workerState !== "human_taken_over") {
        const existingMsgs = ctx.store.listMessages(threadId);
        ctx.takeoverBaselineMsgId.set(threadId, existingMsgs.at(-1)?.id ?? null);
      }
      const worker = ctx.store.updateWorkerState(threadId, "human_taken_over");
      if (!worker) return { status: 404, code: "thread_not_found" };
      const topic = ctx.store.getTopic(worker.topicId);
      if (!topic) return { status: 404, code: "thread_not_found" };
      const started = ctx.store.startDeskRun({
        threadId,
        botId: DESK_WORKER_BOT_ID,
        submissionId: body.submissionId,
        userText: body.text,
      });
      return {
        kind: "admitted",
        sessionKind: "worker",
        runId: started.runId,
        inputMessage: started.inputMessage,
        worker,
        topic,
      };
    }

    ctx.store.failAllRunningRuns(threadId, "interrupted");
    ctx.autoRetryCountByWorker.clear();
    const started = ctx.store.startDeskRun({
      threadId,
      botId: DESK_SECRETARY_BOT_ID,
      submissionId: body.submissionId,
      userText: body.text,
    });
    return {
      kind: "admitted",
      sessionKind: "secretary",
      runId: started.runId,
      inputMessage: started.inputMessage,
    };
  });

  if ("status" in admission) return admission;
  if (admission.kind === "replay") return { status: 200, data: admission.data };

  if (admission.kind === "steered") {
    const response: DeskSendMessageResponse = {
      userMessage: admission.userMessage,
      assistantMessage: null,
      workerSession: admission.worker,
      attentionItem: null,
      blockedToolAttempts: [],
    };
    let threadSteers = ctx.steeredReceipts.get(threadId);
    if (!threadSteers) {
      threadSteers = new Map();
      ctx.steeredReceipts.set(threadId, threadSteers);
    }
    threadSteers.set(body.submissionId, { text: body.text, response });
    ctx.emitUpdate("message_committed", {
      threadId,
      ...(admission.worker
        ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
        : {}),
    });
    const delivered = ctx.activeSteerHandlers.get(threadId)?.(body.text) ?? false;
    if (!delivered) {
      const q = ctx.pendingUserQueue.get(threadId) ?? [];
      q.push({
        submissionId: body.submissionId,
        text: body.text,
        ...(body.topicId ? { topicId: body.topicId } : {}),
        message: admission.userMessage,
      });
      ctx.pendingUserQueue.set(threadId, q);
    }
    return { status: 200, data: response };
  }

  ctx.activeForeground.add(threadId);
  ctx.emitUpdate("message_committed", {
    threadId,
    ...(admission.worker
      ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
      : {}),
  });
  if (admission.sessionKind === "worker" && admission.topic) {
    ctx.emitUpdate("worker_updated", {
      topicId: admission.topic.id,
      threadId,
      workerSessionId: threadId,
    });
  }
  ctx.emitStreamEvent("desk.run_started", {
    threadId,
    runId: admission.runId,
    role: admission.sessionKind,
    topicId: admission.topic?.id ?? body.topicId ?? null,
  });

  setImmediate(() =>
    ctx.runGuarded("foreground_submission", () =>
      runForegroundSubmissionOp(ctx, {
        threadId,
        sessionKind: admission.sessionKind,
        runId: admission.runId,
        inputMessage: admission.inputMessage,
        inputText: body.text,
        ...(body.topicId ? { preferredTopicId: body.topicId } : {}),
        ...(admission.worker ? { worker: admission.worker } : {}),
        ...(admission.topic ? { topic: admission.topic } : {}),
      }),
    ),
  );

  return {
    status: 200,
    data: {
      userMessage: admission.inputMessage,
      assistantMessage: null,
      workerSession: admission.worker ?? null,
      attentionItem: null,
      blockedToolAttempts: [],
    },
  };
}

export async function runForegroundSubmissionOp(
  ctx: DeskRuntimeContext,
  input: {
    threadId: string;
    sessionKind: "secretary" | "worker";
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    preferredTopicId?: string;
    worker?: WorkerSession;
    topic?: Topic;
  },
): Promise<void> {
  const controller = new AbortController();
  const { threadId } = input;
  try {
    if (input.sessionKind === "secretary") {
      const out = await executeSecretaryRunOp(ctx, {
        runId: input.runId,
        inputMessage: input.inputMessage,
        inputText: input.inputText,
        ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
        signal: controller.signal,
        onTextDelta: (delta) =>
          ctx.emitStreamEvent("desk.text_delta", {
            threadId,
            runId: input.runId,
            role: "secretary",
            delta,
          }),
        onToolActivity: (evt) =>
          ctx.emitStreamEvent("desk.tool_activity", {
            threadId,
            runId: input.runId,
            role: "secretary",
            topicId: input.preferredTopicId ?? null,
            ...evt,
          }),
        setSteerHandler: (handler) => {
          if (handler) ctx.activeSteerHandlers.set(threadId, handler);
          else ctx.activeSteerHandlers.delete(threadId);
        },
      });
      ctx.emitStreamEvent("desk.run_finished", {
        threadId,
        runId: input.runId,
        role: "secretary",
        topicId: out.workerSession?.topicId ?? out.attentionItem?.topicId ?? null,
        status: "completed",
        blockedToolAttempts: out.blockedToolAttempts,
      });
    } else if (input.worker && input.topic) {
      const out = await executeWorkerTurnOp(
        ctx,
        input.worker,
        input.topic,
        input.runId,
        input.inputText,
        controller.signal,
        true,
        undefined,
        undefined,
        (delta) =>
          ctx.emitStreamEvent("desk.text_delta", {
            threadId,
            runId: input.runId,
            role: "worker",
            delta,
          }),
        (evt) =>
          ctx.emitStreamEvent("desk.tool_activity", {
            threadId,
            runId: input.runId,
            role: "worker",
            topicId: input.topic?.id ?? null,
            ...evt,
          }),
        (handler) => {
          if (handler) ctx.activeSteerHandlers.set(threadId, handler);
          else ctx.activeSteerHandlers.delete(threadId);
        },
      );
      ctx.emitStreamEvent("desk.run_finished", {
        threadId,
        runId: input.runId,
        role: "worker",
        topicId: input.topic.id,
        status: "completed",
        blockedToolAttempts: out.blockedToolAttempts,
      });
      ctx.emitUpdate(out.pageUpdated ? "page_updated" : "worker_updated", {
        topicId: input.topic.id,
        threadId: input.worker.id,
        workerSessionId: input.worker.id,
        pageId: out.pageUpdated,
      });
    }
  } catch {
    ctx.store.transaction(() => {
      ctx.store.failDeskRun(threadId, input.runId, "internal_error");
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId,
      runId: input.runId,
      role: input.sessionKind,
      topicId: input.topic?.id ?? input.preferredTopicId ?? null,
      status: "error",
      blockedToolAttempts: [],
    });
    ctx.emitUpdate("message_committed", {
      threadId,
      ...(input.topic ? { topicId: input.topic.id, workerSessionId: threadId } : {}),
    });
  } finally {
    ctx.activeSteerHandlers.delete(threadId);
    let chained = false;
    const nextQueued = ctx.pendingUserQueue.get(threadId)?.shift();
    if (nextQueued && !ctx.isClosed()) {
      const nextAdmission = ctx.store.transaction(() => {
        const kind = ctx.store.getThreadKind(threadId);
        if (!kind) return null;
        if (kind === "worker") {
          const worker = ctx.store.getWorkerSession(threadId);
          const topic = worker ? ctx.store.getTopic(worker.topicId) : null;
          if (!worker || !topic) return null;
          const started = ctx.store.startDeskRun({
            threadId,
            botId: DESK_WORKER_BOT_ID,
            submissionId: nextQueued.submissionId,
            userText: nextQueued.text,
            reuseLatestUserMessage: true,
          });
          return { sessionKind: "worker" as const, runId: started.runId, worker, topic };
        }
        const started = ctx.store.startDeskRun({
          threadId,
          botId: DESK_SECRETARY_BOT_ID,
          submissionId: nextQueued.submissionId,
          userText: nextQueued.text,
          reuseLatestUserMessage: true,
        });
        return { sessionKind: "secretary" as const, runId: started.runId };
      });
      if (nextAdmission) {
        chained = true;
        ctx.emitStreamEvent("desk.run_started", {
          threadId,
          runId: nextAdmission.runId,
          role: nextAdmission.sessionKind,
          topicId:
            ("topic" in nextAdmission ? nextAdmission.topic?.id : undefined) ??
            nextQueued.topicId ??
            null,
        });
        setImmediate(() =>
          ctx.runGuarded("queued_foreground_submission", () =>
            runForegroundSubmissionOp(ctx, {
              threadId,
              sessionKind: nextAdmission.sessionKind,
              runId: nextAdmission.runId,
              inputMessage: nextQueued.message,
              inputText: nextQueued.text,
              ...(nextQueued.topicId ? { preferredTopicId: nextQueued.topicId } : {}),
              ...("worker" in nextAdmission && nextAdmission.worker
                ? { worker: nextAdmission.worker }
                : {}),
              ...("topic" in nextAdmission && nextAdmission.topic
                ? { topic: nextAdmission.topic }
                : {}),
            }),
          ),
        );
      }
    }
    if (!chained) {
      ctx.activeForeground.delete(threadId);
      if (threadId === "secretary") {
        ctx.scheduleCallbackDrain();
      }
    }
  }
}
