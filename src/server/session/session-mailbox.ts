import { randomUUID } from "node:crypto";
import type { DeskSendMessageResponse } from "../../shared/http.js";
import type {
  SessionKind,
  Topic,
  UserMessage,
  WorkerSession,
  WorkerState,
} from "../../shared/session-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import { type DeskRuntimeContext, type OpaqueRoleKind, sealRoleKind } from "./desk-types.js";
import { DispatchPolicy } from "./execution-policies.js";
import type { SessionStore } from "./session-store.js";
import { TurnKernel } from "./turn-kernel.js";
import {
  flushWorkerLifecyclePostCommit,
  preemptThreadForHumanTurnInTx,
} from "./worker-lifecycle.js";

export type SignalSource = "human" | "control_plane";

export interface AdmittedHumanTurn {
  threadId: string;
  roleKind: OpaqueRoleKind;
  runId: string;
  epoch: number;
  fence: EpochFenceToken;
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
        | "submission_conflict"
        | "thread_busy";
    };

type InternalAdmissionOutcome =
  | { kind: "replay"; data: DeskSendMessageResponse }
  | { kind: "steered"; userMessage: UserMessage; worker: WorkerSession | null }
  | { kind: "queued"; userMessage: UserMessage; worker: WorkerSession | null }
  | ({ kind: "admitted" } & AdmittedHumanTurn)
  | {
      kind: "error";
      ok: false;
      status: 404 | 409;
      code: "thread_not_found" | "submission_conflict" | "thread_busy";
    };

function deliverControlPlaneSteer(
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
    if (
      !activeRun ||
      worker.workerState !== "running" ||
      !ctx.liveHandles.trySteer(threadId, text)
    ) {
      return { ok: false, status: 409, code: "worker_not_running" };
    }
    return { ok: true, worker };
  });
  if (!check.ok) return check;

  const userMessage = ctx.store.transaction(() => {
    const dispatcherKind = ctx.store.ensureSecretarySession().sessionKind;
    const msgId = ctx.store.appendUserMessage(threadId, text, dispatcherKind);
    ctx.store.tasks.touchHeartbeat(threadId);
    ctx.store.touchRunHeartbeat(threadId);
    return {
      author: "user" as const,
      senderKind: dispatcherKind,
      id: msgId,
      text,
      createdAt: new Date().toISOString(),
    };
  });
  ctx.store.afterCommit(() => {
    ctx.emitUpdate("message_committed", {
      threadId,
      topicId: check.worker.topicId,
      workerSessionId: check.worker.id,
    });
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

function applySteerOrQueueInTx(
  ctx: DeskRuntimeContext,
  params: {
    threadId: string;
    submissionId: string;
    text: string;
    topicId?: string | undefined;
    trySteerFirst: boolean;
    workerBefore: WorkerSession | null;
  },
): InternalAdmissionOutcome {
  const { threadId, submissionId, text, topicId, workerBefore } = params;
  if (params.trySteerFirst && ctx.liveHandles.trySteer(threadId, text)) {
    const msgId = ctx.store.appendUserMessage(threadId, text, "user");
    const userMessage: UserMessage = {
      author: "user",
      senderKind: "user",
      id: msgId,
      text,
      createdAt: new Date().toISOString(),
    };
    if (workerBefore) ctx.store.tasks.touchHeartbeat(threadId);
    ctx.store.touchRunHeartbeat(threadId);
    ctx.store.mailbox.saveSteeredReceipt(threadId, submissionId, text, {
      userMessage,
      assistantMessage: null,
      workerSession: workerBefore,
      attentionItem: null,
      blockedToolAttempts: [],
    });
    return { kind: "steered", userMessage, worker: workerBefore };
  }
  const queuedMessage: UserMessage = {
    author: "user",
    senderKind: "user",
    id: `queued-${randomUUID()}`,
    text,
    createdAt: new Date().toISOString(),
  };
  ctx.store.mailbox.enqueueHumanTurn({
    threadId,
    submissionId,
    text,
    ...(topicId ? { topicId } : {}),
    message: queuedMessage,
  });
  ctx.store.mailbox.saveSteeredReceipt(threadId, submissionId, text, {
    userMessage: queuedMessage,
    assistantMessage: null,
    workerSession: workerBefore,
    attentionItem: null,
    blockedToolAttempts: [],
  });
  return { kind: "queued", userMessage: queuedMessage, worker: workerBefore };
}

function startAdmittedHumanTurnInTx(
  ctx: DeskRuntimeContext,
  threadId: string,
  kind: SessionKind,
  submissionId: string,
  text: string,
): InternalAdmissionOutcome {
  const caps = DispatchPolicy.resolveCapabilities(kind);
  const lifecycle = preemptThreadForHumanTurnInTx(
    ctx.store,
    threadId,
    caps.recordStructuredReceipt,
    ctx.snapshots,
  );
  flushWorkerLifecyclePostCommit(ctx, lifecycle);
  const worker = caps.recordStructuredReceipt ? ctx.store.getWorkerSession(threadId) : null;
  const topic = worker ? ctx.store.getTopic(worker.topicId) : null;
  if (caps.recordStructuredReceipt) {
    if (!worker || !topic)
      return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
    ctx.store.tasks.touchHeartbeat(threadId);
  }
  const started = ctx.store.startRun({
    threadId,
    submissionId,
    userText: text,
    ownerKind: "human",
  });
  return {
    kind: "admitted",
    threadId,
    roleKind: sealRoleKind(kind),
    runId: started.runId,
    epoch: lifecycle.fence.expectedEpoch,
    fence: lifecycle.fence,
    inputMessage: started.inputMessage,
    ...(worker && topic ? { worker, topic } : {}),
  };
}

function resolveAdmissibleThreadKind(store: SessionStore, threadId: string): SessionKind | null {
  if (threadId === "secretary") store.ensureSecretarySession();
  const kind = store.getThreadKind(threadId);
  if (!kind) return null;
  if (kind === "coworker") {
    const worker = store.getWorkerSession(threadId);
    if (!worker || worker.dismissedAt !== null) return null;
  }
  return kind;
}

function evaluateHumanAdmissionInTx(
  ctx: DeskRuntimeContext,
  threadId: string,
  submissionId: string,
  text: string,
  options: DeliverSignalOptions | undefined,
): InternalAdmissionOutcome {
  const kind = resolveAdmissibleThreadKind(ctx.store, threadId);
  if (!kind) return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
  const caps = DispatchPolicy.resolveCapabilities(kind);

  const existingRun = ctx.store.findRunBySubmission(threadId, submissionId);
  const steeredPrev = ctx.store.mailbox.getSteeredReceipt(threadId, submissionId);
  const existingText = existingRun?.inputMessage.text ?? steeredPrev?.text ?? null;
  const activeRun = ctx.store.getActiveRunInfo(threadId);
  const liveEntry = ctx.liveHandles.get(threadId);
  const liveActive = Boolean(liveEntry && !liveEntry.controller.signal.aborted);
  const workerBefore = caps.recordStructuredReceipt ? ctx.store.getWorkerSession(threadId) : null;

  const decision = TurnKernel.decideHumanAdmission(
    {
      threadExists: true,
      threadId,
      sessionKind: kind,
      topicId: workerBefore?.topicId ?? options?.topicId ?? null,
      currentEpoch: ctx.store.mailbox.getThreadEpoch(threadId),
      activeRun: activeRun ? { runId: activeRun.id, ownerKind: activeRun.ownerKind } : null,
      hasLiveHandle: liveActive,
      canSteerLive: Boolean(liveActive && liveEntry?.steerFn),
      existingSubmissionText: existingText,
    },
    {
      submissionId,
      text,
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.topicId ? { preferredTopicId: options.topicId } : {}),
    },
  );

  if (decision.kind === "not_found" || decision.kind === "conflict" || decision.kind === "busy") {
    return { kind: "error", ok: false, status: decision.status, code: decision.code };
  }
  if (decision.kind === "replay") {
    if (existingRun) {
      return {
        kind: "replay",
        data: {
          userMessage: existingRun.inputMessage,
          assistantMessage: existingRun.assistantMessage,
          workerSession: workerBefore,
          attentionItem: null,
          blockedToolAttempts: [],
        },
      };
    }
    if (steeredPrev) return { kind: "replay", data: steeredPrev.response };
    return { kind: "error", ok: false, status: 409, code: "submission_conflict" };
  }
  if (decision.kind === "steered_live" || decision.kind === "queued_turn") {
    return applySteerOrQueueInTx(ctx, {
      threadId,
      submissionId,
      text,
      topicId: options?.topicId,
      trySteerFirst: decision.kind === "steered_live",
      workerBefore,
    });
  }
  return startAdmittedHumanTurnInTx(ctx, threadId, kind, submissionId, text);
}

export function deliverSignal(
  ctx: DeskRuntimeContext,
  threadId: string,
  text: string,
  source: SignalSource,
  options?: DeliverSignalOptions,
): DeliverSignalResult {
  if (source === "control_plane") {
    return deliverControlPlaneSteer(ctx, threadId, text);
  }
  const submissionId = options?.submissionId ?? `sig-${randomUUID()}`;
  const admission = ctx.store.transaction(() =>
    evaluateHumanAdmissionInTx(ctx, threadId, submissionId, text, options),
  );
  if (admission.kind === "error") return admission;
  if (admission.kind === "replay") {
    return { ok: true, delivered: "replay", response: admission.data };
  }
  if (admission.kind === "steered" || admission.kind === "queued") {
    ctx.store.afterCommit(() => {
      if (admission.worker) ctx.touchTopicFocusLease(admission.worker.topicId);
      if (admission.kind === "steered") {
        ctx.emitUpdate("message_committed", {
          threadId,
          ...(admission.worker
            ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
            : {}),
        });
      }
    });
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
  ctx.store.afterCommit(() => {
    if (admission.topic) ctx.touchTopicFocusLease(admission.topic.id);
    options?.onAdmittedHumanTurn?.(admission);
  });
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
        | "submission_conflict"
        | "thread_busy";
    } {
  const res = deliverSignal(ctx, workerSessionId, instruction, "control_plane");
  if (!res.ok) return { ok: false, accepted: false, code: res.code };
  return {
    ok: true,
    accepted: true,
    delivered: "steered",
    workerSessionId: res.workerSessionId ?? workerSessionId,
    workerState: res.workerState ?? "running",
  };
}
