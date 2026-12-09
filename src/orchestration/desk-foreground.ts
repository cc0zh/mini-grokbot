import type {
  DeskSendMessageBody,
  DeskSendMessageResponse,
  SessionKind,
  Topic,
  UserMessage,
  WorkerSession,
} from "../contracts/index.js";
import { snapshotBaselineBlobs } from "../state/checkpoints.js";
import {
  enqueuePendingUserMessage,
  getSteeredReceipt,
  resetAllAutoRetryCounts,
  saveSteeredReceipt,
  setAutoRetryCount,
  setTakeoverBaseline,
  shiftPendingUserMessage,
} from "../state/runtime-state.js";
import { getStandaloneSessionRow } from "../state/standalone-sessions.js";
import { getTaskMeta, touchTaskHeartbeat } from "../state/task-meta.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import { executeSecretaryRunOp } from "./desk-secretary-runner.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
} from "./desk-types.js";
import { executeWorkerTurnOp, recordTaskCompletionCheckpoint } from "./desk-worker-turn.js";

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
        sessionKind: SessionKind;
        userMessage: UserMessage;
        worker: WorkerSession | null;
      }
    | {
        kind: "admitted";
        sessionKind: SessionKind;
        runId: string;
        inputMessage: UserMessage;
        isDirectFollowUp?: boolean;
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

    const steeredPrev = getSteeredReceipt(ctx.db, threadId, body.submissionId);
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
      if (runningBg && body.mode === "steer" && ctx.activeSteerHandlers.has(threadId)) {
        const currentWorker = ctx.store.getWorkerSession(threadId);
        if (currentWorker && currentWorker.workerState === "running") {
          const msgId = ctx.store.appendUserMessage(threadId, body.text);
          touchTaskHeartbeat(ctx.db, threadId);
          const userMessage: UserMessage = {
            author: "user",
            id: msgId,
            text: body.text,
            createdAt: new Date().toISOString(),
          };
          return {
            kind: "steered",
            sessionKind: "worker",
            userMessage,
            worker: currentWorker,
          };
        }
      }
      if (runningBg) {
        runningBg.watchdog?.dispose();
        runningBg.controller.abort();
        ctx.activeWorkers.delete(threadId);
        ctx.activeSteerHandlers.delete(threadId);
      }
      setAutoRetryCount(ctx.db, threadId, 0);
      const activeRunId = ctx.store.getActiveRunId(threadId);
      if (activeRunId) {
        ctx.store.failDeskRun(threadId, activeRunId, "interrupted");
      }
      const prevWorker = ctx.store.getWorkerSession(threadId);
      const taskMeta = getTaskMeta(ctx.db, threadId);
      const isDirectFollowUp =
        taskMeta?.lifecycleMode === "long_running" &&
        prevWorker !== null &&
        prevWorker.workerState !== "human_taken_over" &&
        prevWorker.workerState !== "running";

      if (!isDirectFollowUp && prevWorker && prevWorker.workerState !== "human_taken_over") {
        const existingMsgs = ctx.store.listMessages(threadId);
        setTakeoverBaseline(ctx.db, threadId, existingMsgs.at(-1)?.id ?? null);
      }
      const nextState = isDirectFollowUp ? "running" : "human_taken_over";
      const worker = ctx.store.updateWorkerState(threadId, nextState);
      if (!worker) return { status: 404, code: "thread_not_found" };
      if (isDirectFollowUp) touchTaskHeartbeat(ctx.db, threadId);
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
        isDirectFollowUp,
        worker,
        topic,
      };
    }

    if (kind === "standalone") {
      const standalone = getStandaloneSessionRow(ctx.db, threadId);
      if (!standalone || standalone.archivedAt) {
        return { status: 404, code: "thread_not_found" };
      }
    }

    ctx.store.failAllRunningRuns(threadId, "interrupted");
    resetAllAutoRetryCounts(ctx.db);
    const started = ctx.store.startDeskRun({
      threadId,
      botId: DESK_SECRETARY_BOT_ID,
      submissionId: body.submissionId,
      userText: body.text,
    });
    return {
      kind: "admitted",
      sessionKind: kind,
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
    ctx.store.transaction(() => {
      saveSteeredReceipt(ctx.db, threadId, body.submissionId, body.text, response);
    });
    ctx.emitUpdate("message_committed", {
      threadId,
      ...(admission.worker
        ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
        : {}),
    });
    const delivered = ctx.activeSteerHandlers.get(threadId)?.(body.text) ?? false;
    if (!delivered) {
      ctx.store.transaction(() => {
        enqueuePendingUserMessage(ctx.db, {
          threadId,
          submissionId: body.submissionId,
          text: body.text,
          ...(body.topicId ? { topicId: body.topicId } : {}),
          message: admission.userMessage,
        });
      });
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
        ...(admission.isDirectFollowUp ? { isDirectFollowUp: true } : {}),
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
  const controller = new AbortController();
  const { threadId } = input;
  try {
    if (input.sessionKind === "secretary" || input.sessionKind === "standalone") {
      const role = input.sessionKind;
      const out = await executeSecretaryRunOp(ctx, {
        threadId,
        sessionKind: role,
        runId: input.runId,
        inputMessage: input.inputMessage,
        inputText: input.inputText,
        ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
        signal: controller.signal,
        onTextDelta: (delta) =>
          ctx.emitStreamEvent("desk.text_delta", {
            threadId,
            runId: input.runId,
            role,
            delta,
          }),
        onToolActivity: (evt) =>
          ctx.emitStreamEvent("desk.tool_activity", {
            threadId,
            runId: input.runId,
            role,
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
        role,
        topicId: out.workerSession?.topicId ?? out.attentionItem?.topicId ?? null,
        status: "completed",
        blockedToolAttempts: out.blockedToolAttempts,
      });
    } else if (input.worker && input.topic) {
      const baselineManifest = input.isDirectFollowUp
        ? snapshotBaselineBlobs(input.topic.workspacePath)
        : {};
      const out = await executeWorkerTurnOp(
        ctx,
        input.worker,
        input.topic,
        input.runId,
        input.inputText,
        controller.signal,
        !input.isDirectFollowUp,
        input.isDirectFollowUp
          ? () => {
              if (!ctx.isClosed()) {
                ctx.store.transaction(() => touchTaskHeartbeat(ctx.db, threadId));
              }
            }
          : undefined,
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
      if (input.isDirectFollowUp) {
        let finalReceipt = out.receipt;
        if (out.receipt.status === "done") {
          const cpResult = recordTaskCompletionCheckpoint(ctx, {
            worker: out.updatedWorker,
            topic: input.topic,
            baselineManifest,
            receipt: out.receipt,
            task: input.inputText,
            replyText: out.replyText,
          });
          finalReceipt = cpResult.enrichedReceipt;
        }
        recordWorkerReceipt(ctx.store, threadId, finalReceipt, {
          emitAttention: finalReceipt.status === "waiting_user",
          extraPayload: { originalTask: input.inputText },
        });
      }
      ctx.emitStreamEvent("desk.run_finished", {
        threadId,
        runId: input.runId,
        role: "worker",
        topicId: input.topic.id,
        status: out.receipt.status === "waiting_user" ? "waiting_user" : "completed",
        blockedToolAttempts: out.blockedToolAttempts,
      });
      ctx.emitUpdate("worker_updated", {
        topicId: input.topic.id,
        threadId: input.worker.id,
        workerSessionId: input.worker.id,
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
    const nextQueued = !ctx.isClosed()
      ? ctx.store.transaction(() => shiftPendingUserMessage(ctx.db, threadId))
      : null;
    if (nextQueued) {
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
        return { sessionKind: kind, runId: started.runId };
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
      if (threadId === "secretary" || ctx.store.getThreadKind(threadId) === "standalone") {
        ctx.scheduleCallbackDrain();
      }
    }
  }
}
