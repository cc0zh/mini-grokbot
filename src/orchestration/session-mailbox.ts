import { randomUUID } from "node:crypto";
import type {
  DeskSendMessageResponse,
  SessionKind,
  Topic,
  UserMessage,
  WorkerSession,
  WorkerState,
} from "../contracts/index.js";
import {
  bumpThreadEpoch,
  enqueuePendingUserMessage,
  getSteeredReceipt,
  resetAllAutoRetryCounts,
  saveSteeredReceipt,
  setAutoRetryCount,
} from "../state/runtime-state.js";
import { getStandaloneSessionRow } from "../state/standalone-sessions.js";
import { touchTaskHeartbeat } from "../state/task-meta.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
} from "./desk-types.js";

export type SignalSource = "human" | "secretary";

export interface AdmittedHumanTurn {
  threadId: string;
  sessionKind: SessionKind;
  runId: string;
  epoch: number;
  inputMessage: UserMessage;
  worker?: WorkerSession;
  topic?: Topic;
}

export interface DeliverSignalOptions {
  submissionId?: string;
  topicId?: string;
  mode?: "steer" | "takeover";
  onAdmittedHumanTurn?: (admitted: AdmittedHumanTurn) => void;
}

export type DeliverSignalResult =
  | {
      ok: true;
      delivered: "steered" | "queued" | "started" | "replay";
      response: DeskSendMessageResponse;
      workerSessionId?: string;
      workerState?: WorkerState;
    }
  | {
      ok: false;
      status: 404 | 409;
      code:
        | "thread_not_found"
        | "worker_not_found"
        | "worker_not_running"
        | "worker_human_taken_over"
        | "submission_conflict";
    };

export function deliverSignal(
  ctx: DeskRuntimeContext,
  threadId: string,
  text: string,
  source: SignalSource,
  options?: DeliverSignalOptions,
): DeliverSignalResult {
  if (source === "secretary") {
    const check = ctx.store.transaction<
      | { ok: true; worker: WorkerSession }
      | {
          ok: false;
          status: 404 | 409;
          code: "worker_not_found" | "worker_human_taken_over" | "worker_not_running";
        }
    >(() => {
      const worker = ctx.store.getWorkerSession(threadId);
      if (!worker) return { ok: false, status: 404, code: "worker_not_found" };
      if (ctx.activeHumanTurns?.has(threadId) || worker.workerState === "human_taken_over") {
        return { ok: false, status: 409, code: "worker_human_taken_over" };
      }
      const hasActiveRun =
        ctx.activeWorkers.has(threadId) ||
        ctx.activeForeground.has(threadId) ||
        Boolean(ctx.store.getActiveRunId(threadId));
      const handler = ctx.activeSteerHandlers.get(threadId);
      if (!hasActiveRun || !handler || worker.workerState !== "running") {
        return { ok: false, status: 409, code: "worker_not_running" };
      }
      return { ok: true, worker };
    });
    if (!check.ok) return check;

    const steered = ctx.activeSteerHandlers.get(threadId)?.(text) ?? false;
    if (!steered) {
      return { ok: false, status: 409, code: "worker_not_running" };
    }
    const userMessage = ctx.store.transaction(() => {
      const msgId = ctx.store.appendUserMessage(threadId, text);
      touchTaskHeartbeat(ctx.db, threadId);
      return {
        author: "user" as const,
        id: msgId,
        text,
        createdAt: new Date().toISOString(),
      };
    });
    ctx.emitUpdate("message_committed", {
      threadId,
      topicId: check.worker.topicId,
      workerSessionId: check.worker.id,
    });
    return {
      ok: true,
      delivered: "steered",
      workerSessionId: check.worker.id,
      workerState: check.worker.workerState,
      response: {
        userMessage,
        assistantMessage: null,
        workerSession: check.worker,
        attentionItem: null,
        blockedToolAttempts: [],
      },
    };
  }

  if (threadId === "secretary") {
    ctx.preemptCallbackDrain();
  }
  const submissionId = options?.submissionId ?? `sig-${randomUUID()}`;

  const admission = ctx.store.transaction<
    | { kind: "replay"; data: DeskSendMessageResponse }
    | {
        kind: "steered";
        sessionKind: SessionKind;
        userMessage: UserMessage;
        worker: WorkerSession | null;
      }
    | ({ kind: "admitted" } & AdmittedHumanTurn)
    | {
        kind: "error";
        ok: false;
        status: 404 | 409;
        code: "thread_not_found" | "submission_conflict";
      }
  >(() => {
    if (threadId === "secretary") {
      ctx.store.ensureSecretarySession();
    }
    const kind = ctx.store.getThreadKind(threadId);
    if (!kind) return { kind: "error", ok: false, status: 404, code: "thread_not_found" };

    const existing = ctx.store.findRunBySubmission(threadId, submissionId);
    if (existing) {
      if (existing.inputMessage.text !== text) {
        return { kind: "error", ok: false, status: 409, code: "submission_conflict" };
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

    const steeredPrev = getSteeredReceipt(ctx.db, threadId, submissionId);
    if (steeredPrev) {
      if (steeredPrev.text !== text) {
        return { kind: "error", ok: false, status: 409, code: "submission_conflict" };
      }
      return { kind: "replay", data: steeredPrev.response };
    }

    ctx.ensureSystemBots();

    const activeWorkerWithSteer =
      kind === "worker" && ctx.activeWorkers.has(threadId) && ctx.activeSteerHandlers.has(threadId);
    if (ctx.activeForeground.has(threadId) || activeWorkerWithSteer) {
      const msgId = ctx.store.appendUserMessage(threadId, text);
      const userMessage: UserMessage = {
        author: "user",
        id: msgId,
        text,
        createdAt: new Date().toISOString(),
      };
      const worker = kind === "worker" ? ctx.store.getWorkerSession(threadId) : null;
      if (worker) {
        touchTaskHeartbeat(ctx.db, threadId);
      }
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
        ctx.activeSteerHandlers.delete(threadId);
      }
      setAutoRetryCount(ctx.db, threadId, 0);
      const activeRunId = ctx.store.getActiveRunId(threadId);
      if (activeRunId) {
        ctx.store.failDeskRun(threadId, activeRunId, "interrupted");
      }
      const worker = ctx.store.updateWorkerState(threadId, "running");
      if (!worker) return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
      const topic = ctx.store.getTopic(worker.topicId);
      if (!topic) return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
      touchTaskHeartbeat(ctx.db, threadId);
      const epoch = bumpThreadEpoch(ctx.db, threadId);
      const started = ctx.store.startDeskRun({
        threadId,
        botId: DESK_WORKER_BOT_ID,
        submissionId,
        userText: text,
      });
      return {
        kind: "admitted",
        threadId,
        sessionKind: "worker",
        runId: started.runId,
        epoch,
        inputMessage: started.inputMessage,
        worker,
        topic,
      };
    }

    if (kind === "standalone") {
      const standalone = getStandaloneSessionRow(ctx.db, threadId);
      if (!standalone || standalone.archivedAt) {
        return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
      }
    }

    ctx.store.failAllRunningRuns(threadId, "interrupted");
    resetAllAutoRetryCounts(ctx.db);
    const epoch = bumpThreadEpoch(ctx.db, threadId);
    const started = ctx.store.startDeskRun({
      threadId,
      botId: DESK_SECRETARY_BOT_ID,
      submissionId,
      userText: text,
    });
    return {
      kind: "admitted",
      threadId,
      sessionKind: kind,
      runId: started.runId,
      epoch,
      inputMessage: started.inputMessage,
    };
  });

  if (admission.kind === "error") return admission;
  if (admission.kind === "replay") {
    return { ok: true, delivered: "replay", response: admission.data };
  }

  if (admission.kind === "steered") {
    if (admission.worker) {
      ctx.touchTopicFocusLease(admission.worker.topicId);
    }
    const response: DeskSendMessageResponse = {
      userMessage: admission.userMessage,
      assistantMessage: null,
      workerSession: admission.worker,
      attentionItem: null,
      blockedToolAttempts: [],
    };
    ctx.store.transaction(() => {
      saveSteeredReceipt(ctx.db, threadId, submissionId, text, response);
    });
    ctx.emitUpdate("message_committed", {
      threadId,
      ...(admission.worker
        ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
        : {}),
    });
    const delivered = ctx.activeSteerHandlers.get(threadId)?.(text) ?? false;
    if (!delivered) {
      ctx.store.transaction(() => {
        enqueuePendingUserMessage(ctx.db, {
          threadId,
          submissionId,
          text,
          ...(options?.topicId ? { topicId: options.topicId } : {}),
          message: admission.userMessage,
        });
      });
    }
    return {
      ok: true,
      delivered: delivered ? "steered" : "queued",
      response,
      ...(admission.worker
        ? { workerSessionId: admission.worker.id, workerState: admission.worker.workerState }
        : {}),
    };
  }

  if (admission.topic) {
    ctx.touchTopicFocusLease(admission.topic.id);
  }
  options?.onAdmittedHumanTurn?.(admission);
  return {
    ok: true,
    delivered: "started",
    response: {
      userMessage: admission.inputMessage,
      assistantMessage: null,
      workerSession: admission.worker ?? null,
      attentionItem: null,
      blockedToolAttempts: [],
    },
    ...(admission.worker
      ? { workerSessionId: admission.worker.id, workerState: admission.worker.workerState }
      : {}),
  };
}

export function steerWorkerOp(
  ctx: DeskRuntimeContext,
  workerSessionId: string,
  instruction: string,
):
  | {
      ok: true;
      accepted: true;
      delivered: "steered";
      workerSessionId: string;
      workerState: WorkerState;
    }
  | {
      ok: false;
      accepted: false;
      code:
        | "worker_not_found"
        | "worker_not_running"
        | "worker_human_taken_over"
        | "thread_not_found"
        | "submission_conflict";
    } {
  const res = deliverSignal(ctx, workerSessionId, instruction, "secretary");
  if (!res.ok) {
    return { ok: false, accepted: false, code: res.code };
  }
  return {
    ok: true,
    accepted: true,
    delivered: "steered",
    workerSessionId: res.workerSessionId ?? workerSessionId,
    workerState: res.workerState ?? "running",
  };
}
