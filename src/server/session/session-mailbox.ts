import { randomUUID } from "node:crypto";
import type { DeskSendMessageBody, DeskSendMessageResponse } from "../../shared/http.js";
import type {
  SessionKind,
  Topic,
  UserMessage,
  WorkerSession,
} from "../../shared/session-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { type DeskRuntimeContext, type OpaqueRoleKind, sealRoleKind } from "./desk-types.js";
import { DispatchPolicy } from "./execution-policies.js";
import type { SessionStore } from "./session-store.js";
import { TurnKernel } from "./turn-kernel.js";
import {
  flushWorkerLifecyclePostCommit,
  preemptThreadForHumanTurnInTx,
} from "./worker-lifecycle.js";

/** Persist with the turn that produced the notice. Recovery drains only after workspace repair. */
export function persistParentNoticeInTx(
  store: Pick<SessionStore, "mailbox" | "sessions">,
  notice: { targetThreadId?: string; dedupKey: string; update: DeskQueuedUpdate } | null,
): string | null {
  if (!notice) return null;
  const { dedupKey, update } = notice;
  const targetThreadId =
    notice.targetThreadId ?? store.sessions.resolveLiveTargetSessionId(update.targetSessionId);
  const existing = store.mailbox.getParentNoticeMeta(targetThreadId, dedupKey);
  const decision = TurnKernel.decideNoticeCoalescing(targetThreadId, existing, update);
  if (decision.action === "coalesce_noop") return null;
  store.mailbox.upsertParentNotice({
    targetThreadId,
    dedupKey,
    update,
    fingerprint: decision.fingerprint,
    wake: decision.wake,
  });
  return decision.wake ? targetThreadId : null;
}

export function enqueueParentNotice(
  ctx: Pick<DeskRuntimeContext, "store" | "isClosed" | "drainMailbox">,
  dedupKey: string,
  update: DeskQueuedUpdate,
): void {
  if (ctx.isClosed()) return;
  const target = ctx.store.transaction(() =>
    persistParentNoticeInTx(ctx.store, { dedupKey, update }),
  );
  if (target)
    ctx.store.afterCommit(() => {
      if (!ctx.isClosed()) ctx.drainMailbox(target);
    });
}

type AdmissionContext = Pick<
  DeskRuntimeContext,
  | "store"
  | "liveHandles"
  | "emitUpdate"
  | "touchTopicFocusLease"
  | "snapshots"
  | "workspace"
  | "skillSessions"
>;

interface AdmittedHumanTurn {
  threadId: string;
  roleKind: OpaqueRoleKind;
  runId: string;
  epoch: number;
  fence: EpochFenceToken;
  inputMessage: UserMessage;
  worker?: WorkerSession;
  topic?: Topic;
}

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

export function steerWorkerOp(
  ctx: Pick<DeskRuntimeContext, "store" | "liveHandles" | "emitUpdate">,
  threadId: string,
  text: string,
) {
  return ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(threadId);
    if (!worker) return { ok: false, accepted: false, code: "worker_not_found" } as const;
    const run = ctx.store.getActiveRunInfo(threadId);
    if (run?.ownerKind === "human") {
      return { ok: false, accepted: false, code: "worker_human_busy" } as const;
    }
    if (
      !run ||
      worker.workerState !== "running" ||
      !ctx.liveHandles.trySteer(threadId, run.id, text)
    ) {
      return { ok: false, accepted: false, code: "worker_not_running" } as const;
    }
    const dispatcher = ctx.store.ensureSecretarySession();
    ctx.store.appendUserMessage(threadId, text, dispatcher.sessionKind);
    ctx.store.tasks.touchHeartbeat(threadId);
    ctx.store.touchRunHeartbeat(threadId);
    ctx.store.afterCommit(() => {
      ctx.emitUpdate("message_committed", {
        threadId,
        topicId: worker.topicId,
        workerSessionId: worker.id,
      });
    });
    return {
      ok: true,
      accepted: true,
      delivered: "steered",
      workerSessionId: threadId,
      workerState: worker.workerState,
    } as const;
  });
}

function applySteerOrQueueInTx(
  ctx: AdmissionContext,
  params: {
    threadId: string;
    submissionId: string;
    text: string;
    topicId?: string | undefined;
    steerRunId: string | undefined;
    workerBefore: WorkerSession | null;
  },
): InternalAdmissionOutcome {
  const { threadId, submissionId, text, topicId, workerBefore } = params;
  if (params.steerRunId && ctx.liveHandles.trySteer(threadId, params.steerRunId, text)) {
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
  ctx: AdmissionContext,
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
  ctx: AdmissionContext,
  threadId: string,
  options: DeskSendMessageBody,
): InternalAdmissionOutcome {
  const { submissionId, text } = options;
  const kind = resolveAdmissibleThreadKind(ctx.store, threadId);
  if (!kind) return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
  const caps = DispatchPolicy.resolveCapabilities(kind);

  const existingRun = ctx.store.findRunBySubmission(threadId, submissionId);
  const steeredPrev = ctx.store.mailbox.getSteeredReceipt(threadId, submissionId);
  const existingText = existingRun?.inputMessage.text ?? steeredPrev?.text ?? null;
  const activeRun = ctx.store.getActiveRunInfo(threadId);
  const liveEntry = ctx.liveHandles.get(threadId);
  const liveActive = Boolean(
    liveEntry && liveEntry.runId === activeRun?.id && !liveEntry.signal.aborted,
  );
  const workerBefore = caps.recordStructuredReceipt ? ctx.store.getWorkerSession(threadId) : null;

  const decision = TurnKernel.decideHumanAdmission(
    {
      threadExists: true,
      threadId,
      sessionKind: kind,
      topicId: workerBefore?.topicId ?? options.topicId ?? null,
      currentEpoch: ctx.store.mailbox.getThreadEpoch(threadId),
      activeRun: activeRun ? { runId: activeRun.id, ownerKind: activeRun.ownerKind } : null,
      hasLiveHandle: liveActive,
      canSteerLive: Boolean(liveActive && liveEntry?.canSteer),
      existingSubmissionText: existingText,
    },
    {
      submissionId,
      text,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.topicId ? { preferredTopicId: options.topicId } : {}),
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
      topicId: options.topicId,
      steerRunId: decision.kind === "steered_live" ? activeRun?.id : undefined,
      workerBefore,
    });
  }
  return startAdmittedHumanTurnInTx(ctx, threadId, kind, submissionId, text);
}

export function admitHumanMessage(
  ctx: AdmissionContext,
  threadId: string,
  body: DeskSendMessageBody,
) {
  const admission = ctx.store.transaction(() => evaluateHumanAdmissionInTx(ctx, threadId, body));
  if (admission.kind === "error") return admission;
  if (admission.kind === "replay") {
    return { ok: true, delivered: "replay", response: admission.data } as const;
  }
  const { worker } = admission;
  ctx.store.afterCommit(() => {
    if (worker) ctx.touchTopicFocusLease(worker.topicId);
    if (admission.kind === "steered") {
      ctx.emitUpdate("message_committed", {
        threadId,
        ...(worker ? { topicId: worker.topicId, workerSessionId: worker.id } : {}),
      });
    }
  });
  const response: DeskSendMessageResponse = {
    userMessage: admission.kind === "admitted" ? admission.inputMessage : admission.userMessage,
    assistantMessage: null,
    workerSession: worker ?? null,
    attentionItem: null,
    blockedToolAttempts: [],
  };
  return admission.kind === "admitted"
    ? ({ ok: true, delivered: "started", response, admitted: admission } as const)
    : ({ ok: true, delivered: admission.kind, response } as const);
}
