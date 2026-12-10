import { randomUUID } from "node:crypto";
import type {
  DeskSendMessageResponse,
  SessionKind,
  Topic,
  UserMessage,
  WorkerSession,
  WorkerState,
} from "../contracts/index.js";
import { threadMutations } from "../state/command-desk.js";
import {
  bumpThreadEpoch,
  pendingUserQueue,
  setAutoRetryCount,
  steeredReceipts,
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
  mode?: "steer";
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
        | "worker_human_busy"
        | "submission_conflict";
    };

function deliverSecretarySteer(
  ctx: DeskRuntimeContext,
  threadId: string,
  text: string,
): DeliverSignalResult {
  const check = ctx.store.transaction<
    | { ok: true; worker: WorkerSession }
    | {
        ok: false;
        status: 404 | 409;
        code: "worker_not_found" | "worker_human_busy" | "worker_not_running";
      }
  >(() => {
    const worker = ctx.store.getWorkerSession(threadId);
    if (!worker) return { ok: false, status: 404, code: "worker_not_found" };
    const activeRun = ctx.store.getActiveRunInfo(threadId);
    if (activeRun?.ownerKind === "human") {
      return { ok: false, status: 409, code: "worker_human_busy" };
    }
    if (!activeRun || worker.workerState !== "running") {
      return { ok: false, status: 409, code: "worker_not_running" };
    }
    if (!ctx.liveHandles.trySteer(threadId, text)) {
      return { ok: false, status: 409, code: "worker_not_running" };
    }
    return { ok: true, worker };
  });
  if (!check.ok) return check;

  const userMessage = ctx.store.transaction(() => {
    const msgId = ctx.store.appendUserMessage(threadId, text);
    touchTaskHeartbeat(ctx.db, threadId);
    ctx.store.touchRunHeartbeat(threadId);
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

function steerOrQueueHumanMessage(
  ctx: DeskRuntimeContext,
  threadId: string,
  kind: "secretary" | "standalone" | "worker",
  submissionId: string,
  text: string,
  topicId?: string,
):
  | { kind: "steered"; userMessage: UserMessage; worker: WorkerSession | null }
  | { kind: "queued"; userMessage: UserMessage; worker: WorkerSession | null } {
  const worker = kind === "worker" ? ctx.store.getWorkerSession(threadId) : null;
  if (ctx.liveHandles.trySteer(threadId, text)) {
    const msgId = ctx.store.appendUserMessage(threadId, text);
    const userMessage: UserMessage = {
      author: "user",
      id: msgId,
      text,
      createdAt: new Date().toISOString(),
    };
    if (worker) touchTaskHeartbeat(ctx.db, threadId);
    ctx.store.touchRunHeartbeat(threadId);
    steeredReceipts.save(ctx.db, threadId, submissionId, text, {
      userMessage,
      assistantMessage: null,
      workerSession: worker,
      attentionItem: null,
      blockedToolAttempts: [],
    });
    return { kind: "steered", userMessage, worker };
  }
  const queuedMessage: UserMessage = {
    author: "user",
    id: `queued-${randomUUID()}`,
    text,
    createdAt: new Date().toISOString(),
  };
  pendingUserQueue.enqueue(ctx.db, {
    threadId,
    submissionId,
    text,
    ...(topicId ? { topicId } : {}),
    message: queuedMessage,
  });
  steeredReceipts.save(ctx.db, threadId, submissionId, text, {
    userMessage: queuedMessage,
    assistantMessage: null,
    workerSession: worker,
    attentionItem: null,
    blockedToolAttempts: [],
  });
  return { kind: "queued", userMessage: queuedMessage, worker };
}

export function deliverSignal(
  ctx: DeskRuntimeContext,
  threadId: string,
  text: string,
  source: SignalSource,
  options?: DeliverSignalOptions,
): DeliverSignalResult {
  if (source === "secretary") {
    return deliverSecretarySteer(ctx, threadId, text);
  }

  if (threadId === "secretary") {
    ctx.preemptCallbackDrain();
  }
  const submissionId = options?.submissionId ?? `sig-${randomUUID()}`;

  const admission = ctx.store.transaction<
    | { kind: "replay"; data: DeskSendMessageResponse }
    | {
        kind: "steered";
        userMessage: UserMessage;
        worker: WorkerSession | null;
      }
    | {
        kind: "queued";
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

    const steeredPrev = steeredReceipts.get(ctx.db, threadId, submissionId);
    if (steeredPrev) {
      if (steeredPrev.text !== text) {
        return { kind: "error", ok: false, status: 409, code: "submission_conflict" };
      }
      return { kind: "replay", data: steeredPrev.response };
    }

    ctx.ensureSystemBots();

    const activeRun = ctx.store.getActiveRunInfo(threadId);
    const shouldTrySteer =
      activeRun !== null &&
      (activeRun.ownerKind === "human" ||
        (kind === "worker" && ctx.liveHandles.has(threadId)) ||
        options?.mode === "steer");
    if (shouldTrySteer) {
      return steerOrQueueHumanMessage(ctx, threadId, kind, submissionId, text, options?.topicId);
    }

    if (kind === "worker") {
      ctx.liveHandles.abort(threadId, new Error("preempted_by_human"));
      setAutoRetryCount(ctx.db, threadId, 0);
      ctx.store.failAllRunningRuns(threadId, "interrupted");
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
        ownerKind: "human",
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

    ctx.liveHandles.abort(threadId, new Error("preempted_by_human"));
    ctx.store.failAllRunningRuns(threadId, "interrupted");
    threadMutations.resetAllAutoRetryCounts(ctx.db, new Date().toISOString());
    const epoch = bumpThreadEpoch(ctx.db, threadId);
    const started = ctx.store.startDeskRun({
      threadId,
      botId: DESK_SECRETARY_BOT_ID,
      submissionId,
      userText: text,
      ownerKind: "human",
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

  if (admission.kind === "steered" || admission.kind === "queued") {
    if (admission.worker) {
      ctx.touchTopicFocusLease(admission.worker.topicId);
    }
    if (admission.kind === "steered") {
      ctx.emitUpdate("message_committed", {
        threadId,
        ...(admission.worker
          ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
          : {}),
      });
    }
    return {
      ok: true,
      delivered: admission.kind,
      response: {
        userMessage: admission.userMessage,
        assistantMessage: null,
        workerSession: admission.worker,
        attentionItem: null,
        blockedToolAttempts: [],
      },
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
        | "worker_human_busy"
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
