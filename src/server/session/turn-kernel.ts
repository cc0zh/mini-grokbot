import { createHash } from "node:crypto";
import type {
  DeskBlockedToolAttempt,
  DeskRunFinishedStatus,
  DeskSseDataMap,
  DeskUpdateReason,
  RunFailure,
  RunOwnerKind,
  SessionKind,
  WorkerReceipt,
  WorkerReceiptStatus,
  WorkerState,
} from "../../shared/session-protocol.js";
import type { DeskQueuedUpdate, DeskQueuedUpdateKind } from "../infra/prompt-xml.js";
import {
  type AttentionMutationPlan,
  AttentionPolicy,
  FailurePolicy,
  type ReceiptAttentionPayload,
  type RoleCapabilities,
} from "./execution-policies.js";
import type { ObservedFileMutation, ObservedScriptRun } from "./receipt-schemas.js";
import { SettlementPolicy } from "./settlement-policy.js";

/* -------------------------------------------------------------------------- */
/* 1. Algebraic Effects as Data (Interpreted strictly post-transaction)       */
/* -------------------------------------------------------------------------- */

export type KernelEffect =
  | {
      readonly type: "spawn_turn";
      readonly threadId: string;
      readonly runId: string;
      readonly epoch: number;
      readonly ownerKind: RunOwnerKind;
      readonly inputText: string;
      readonly preferredTopicId?: string | undefined;
      readonly empiricalFollowUpAttempt?: number | undefined;
      readonly carriedChangedFiles?: readonly string[] | undefined;
      readonly carriedCheckpointId?: string | null | undefined;
    }
  | {
      readonly type: "drain_mailbox";
      readonly threadId: string;
    }
  | {
      readonly type: "emit_sse";
      readonly event: "desk.run_finished";
      readonly data: DeskSseDataMap["desk.run_finished"];
    }
  | {
      readonly type: "emit_desk_update";
      readonly reason: DeskUpdateReason;
      readonly refs: {
        readonly topicId?: string | null;
        readonly threadId?: string | null;
        readonly workerSessionId?: string | null;
        readonly attentionItemId?: string | null;
      };
    }
  | {
      readonly type: "sync_memory_mirror";
      readonly scope: "global" | "topic";
      readonly topicId?: string;
    }
  | {
      readonly type: "roll_compaction";
      readonly threadId: string;
      readonly epoch: number;
      readonly forceOverflow?: boolean;
    };

/* -------------------------------------------------------------------------- */
/* 2. Mailbox Signal Coalescing & Human Focus Preemption (Pure Reducer)       */
/* -------------------------------------------------------------------------- */

function computeSignalFingerprint(update: {
  readonly kind: string;
  readonly topicId: string;
  readonly workerSessionId?: string | null;
  readonly summary: string;
  readonly blocker?: string | null;
  readonly needsUserInput?: string | null;
  readonly checkpointId?: string | null;
  readonly verificationStatus?: string | null;
  readonly treeVerified?: boolean | null;
}): string {
  const canonical = JSON.stringify([
    update.kind,
    update.topicId,
    update.workerSessionId ?? "",
    update.summary.trim(),
    update.blocker ?? "",
    update.needsUserInput ?? "",
    update.checkpointId ?? "",
    update.verificationStatus,
    update.treeVerified,
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

export type NoticeCoalesceDecision =
  | { readonly action: "coalesce_noop"; readonly fingerprint: string }
  | {
      readonly action: "upsert";
      readonly fingerprint: string;
      readonly wake: boolean;
      readonly effects: readonly KernelEffect[];
    };

function decideNoticeCoalescing(
  targetThreadId: string,
  existing: { readonly fingerprint: string; readonly wake: boolean } | null,
  incoming: DeskQueuedUpdate,
): NoticeCoalesceDecision {
  const fingerprint = computeSignalFingerprint(incoming);
  if (
    existing &&
    existing.fingerprint === fingerprint &&
    (existing.wake || !incoming.wakeSecretary)
  ) {
    return { action: "coalesce_noop", fingerprint };
  }
  const wake = incoming.wakeSecretary;
  const effects: KernelEffect[] = wake ? [{ type: "drain_mailbox", threadId: targetThreadId }] : [];
  return { action: "upsert", fingerprint, wake, effects };
}

export interface SessionAdmissionSnapshot {
  readonly threadExists: boolean;
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly topicId: string | null;
  readonly currentEpoch: number;
  readonly activeRun: {
    readonly runId: string;
    readonly ownerKind: RunOwnerKind;
  } | null;
  readonly hasLiveHandle?: boolean;
  readonly canSteerLive: boolean;
  readonly existingSubmissionText: string | null;
}

export interface HumanSubmissionCommand {
  readonly submissionId: string;
  readonly text: string;
  readonly mode?: "steer" | undefined;
  readonly preferredTopicId?: string | undefined;
}

export type HumanAdmissionDecision =
  | {
      readonly kind: "not_found";
      readonly status: 404;
      readonly code: "thread_not_found";
    }
  | {
      readonly kind: "conflict";
      readonly status: 409;
      readonly code: "submission_conflict";
    }
  | {
      readonly kind: "busy";
      readonly status: 409;
      readonly code: "thread_busy";
    }
  | { readonly kind: "replay" }
  | { readonly kind: "steered_live" }
  | { readonly kind: "queued_turn" }
  | {
      readonly kind: "admit_turn";
      readonly preemptActiveRunId: string | null;
      readonly nextEpoch: number;
    };

function decideHumanAdmission(
  snapshot: SessionAdmissionSnapshot,
  command: HumanSubmissionCommand,
): HumanAdmissionDecision {
  if (!snapshot.threadExists) {
    return { kind: "not_found", status: 404, code: "thread_not_found" };
  }
  if (snapshot.existingSubmissionText !== null) {
    return snapshot.existingSubmissionText === command.text
      ? { kind: "replay" }
      : { kind: "conflict", status: 409, code: "submission_conflict" };
  }
  if (!snapshot.activeRun) {
    return {
      kind: "admit_turn",
      preemptActiveRunId: null,
      nextEpoch: snapshot.currentEpoch + 1,
    };
  }
  const prefersSteerOrQueue =
    command.mode === "steer" ||
    snapshot.activeRun.ownerKind === "human" ||
    (snapshot.sessionKind !== "secretary" && Boolean(snapshot.hasLiveHandle));
  if (prefersSteerOrQueue) {
    return snapshot.canSteerLive ? { kind: "steered_live" } : { kind: "queued_turn" };
  }
  return {
    kind: "admit_turn",
    preemptActiveRunId: snapshot.activeRun.runId,
    nextEpoch: snapshot.currentEpoch + 1,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Turn Outcome & Failure State Machine Reducer (Role-Colorblind)          */
/* -------------------------------------------------------------------------- */

export interface ReceiptOutcomeMapping {
  readonly workerState: WorkerState;
  readonly noticeKind: DeskQueuedUpdateKind;
  readonly sseFinishStatus: DeskRunFinishedStatus;
}

export const RECEIPT_OUTCOME_TABLE: Readonly<Record<WorkerReceiptStatus, ReceiptOutcomeMapping>> =
  Object.freeze({
    done: Object.freeze({
      workerState: "done",
      noticeKind: "worker_done",
      sseFinishStatus: "completed",
    }),
    waiting_user: Object.freeze({
      workerState: "waiting_user",
      noticeKind: "worker_waiting_user",
      sseFinishStatus: "waiting_user",
    }),
    stalled: Object.freeze({
      workerState: "stalled",
      noticeKind: "worker_stalled",
      sseFinishStatus: "stalled",
    }),
    error: Object.freeze({
      workerState: "stalled",
      noticeKind: "worker_error",
      sseFinishStatus: "error",
    }),
    interrupted: Object.freeze({
      workerState: "stalled",
      noticeKind: "worker_interrupted",
      sseFinishStatus: "interrupted",
    }),
  });

function mapReceiptToWorkerState(status: WorkerReceiptStatus): WorkerState {
  return RECEIPT_OUTCOME_TABLE[status].workerState;
}

function mapReceiptToNoticeKind(status: WorkerReceiptStatus): DeskQueuedUpdateKind {
  return RECEIPT_OUTCOME_TABLE[status].noticeKind;
}

function mapReceiptToSseFinishStatus(
  status: WorkerReceiptStatus | undefined,
  aborted: boolean,
): DeskRunFinishedStatus {
  if (aborted) return "interrupted";
  return status ? RECEIPT_OUTCOME_TABLE[status].sseFinishStatus : "completed";
}

export interface TurnCompletionReductionInput {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly runId: string;
  readonly currentEpoch: number;
  readonly ownerKind: RunOwnerKind;
  readonly capabilities: RoleCapabilities;
  readonly topicId: string | null;
  readonly topicTitle: string | null;
  readonly workerName: string | null;
  readonly parentThreadId: string | null;
  readonly originalTask: string;
  readonly receipt: WorkerReceipt | null;
  readonly checkpointId: string | null;
  readonly needsMirrorSync: boolean;
  readonly escalated: boolean;
  readonly decisionOptions?: readonly string[] | undefined;
  readonly blockedToolAttempts: readonly DeskBlockedToolAttempt[];
  readonly childDispatches: ReadonlyArray<{
    readonly workerSessionId: string;
    readonly prompt: string;
  }>;
  readonly createdAttentionId: string | null;
  readonly humanAskEscalation?:
    | {
        readonly askId: string;
        readonly question: string;
        readonly options: readonly string[];
        readonly recommendedIndex?: number | null | undefined;
      }
    | null
    | undefined;
  readonly retryBudget?: number | undefined;
  readonly inSessionFollowUp?:
    | {
        readonly prompt: string;
        readonly nextAttempt: number;
        readonly carriedChangedFiles: readonly string[];
      }
    | null
    | undefined;
}

export interface TurnCompletionReduction {
  readonly nextEpoch: number;
  readonly nextWorkerState: WorkerState | null;
  readonly resetAutoRetryCount: boolean;
  readonly attentionPlan: AttentionMutationPlan | null;
  readonly parentNotice: {
    readonly targetThreadId: string;
    readonly dedupKey: string;
    readonly update: DeskQueuedUpdate;
  } | null;
  readonly effects: readonly KernelEffect[];
}

function omitEmptyFields<T extends Record<string, unknown>>(raw: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && !(Array.isArray(v) && v.length === 0)) {
      out[k] = v;
    }
  }
  return out as T;
}

function resolveSuggestedActionFromIndex(
  options: readonly string[],
  recommendedIndex?: number | null,
): string | undefined {
  if (
    typeof recommendedIndex !== "number" ||
    !Number.isInteger(recommendedIndex) ||
    recommendedIndex < 0 ||
    recommendedIndex >= options.length
  ) {
    return undefined;
  }
  return options[recommendedIndex];
}

function buildHumanEscalationPayload(
  escalation: NonNullable<TurnCompletionReductionInput["humanAskEscalation"]>,
) {
  const suggestedAction = resolveSuggestedActionFromIndex(
    escalation.options,
    escalation.recommendedIndex,
  );
  return omitEmptyFields({
    kind: "user_decision" as const,
    summary: `[${escalation.askId}] ${escalation.question}`,
    needs_user_input: escalation.question,
    options: escalation.options.length > 0 ? [...escalation.options] : undefined,
    ...(suggestedAction !== undefined ? { suggestedAction } : {}),
  });
}

function buildReceiptAttentionPayload(
  receipt: WorkerReceipt,
  input: Pick<TurnCompletionReductionInput, "checkpointId" | "decisionOptions" | "originalTask">,
): ReceiptAttentionPayload {
  return omitEmptyFields({
    status: receipt.status,
    summary: receipt.summary,
    originalTask: input.originalTask,
    needs_user_input: receipt.needs_user_input,
    blocker: receipt.blocker,
    changedFiles: receipt.changedFiles ? [...receipt.changedFiles] : undefined,
    verification: receipt.verification,
    verificationStatus: receipt.verificationStatus,
    treeVerified: receipt.treeVerified,
    verifiedTreeSha256: receipt.verifiedTreeSha256,
    unverified: receipt.unverified,
    checkpointId: input.checkpointId ?? undefined,
    options: input.decisionOptions ? [...input.decisionOptions] : undefined,
  }) as ReceiptAttentionPayload;
}

function buildParentNoticeFromCompletion(
  input: TurnCompletionReductionInput,
  receipt: WorkerReceipt,
  nowIso: string,
): TurnCompletionReduction["parentNotice"] {
  if (!input.capabilities.emitParentNoticeOnDelegatedEnd || input.ownerKind === "human") {
    return null;
  }
  const targetThreadId = input.parentThreadId ?? "secretary";
  return {
    targetThreadId,
    dedupKey: `worker:${input.threadId}`,
    update: omitEmptyFields({
      kind: mapReceiptToNoticeKind(receipt.status),
      wakeSecretary: true,
      targetSessionId: targetThreadId,
      topicId: input.topicId ?? "",
      topicTitle: input.topicTitle ?? "",
      workerSessionId: input.threadId,
      workerName: input.workerName,
      summary: receipt.summary,
      blocker: receipt.blocker ?? null,
      needsUserInput: receipt.needs_user_input,
      decisionOptions: input.decisionOptions,
      changedFiles: receipt.changedFiles,
      verification: receipt.verification,
      verificationStatus: receipt.verificationStatus,
      treeVerified: receipt.treeVerified,
      verifiedTreeSha256: receipt.verifiedTreeSha256,
      unverified: receipt.unverified,
      checkpointId: input.checkpointId ?? undefined,
      retryBudget: input.retryBudget ?? 0,
      originalTask: input.originalTask,
      timestamp: nowIso,
    }) as DeskQueuedUpdate,
  };
}

function buildCompletionPostEffects(params: {
  input: TurnCompletionReductionInput;
  nextEpoch: number;
  receipt: WorkerReceipt | null;
  hasCreatedAttention: boolean;
  parentNotice: TurnCompletionReduction["parentNotice"];
}): KernelEffect[] {
  const { input, nextEpoch, receipt, parentNotice } = params;
  const effects: KernelEffect[] = [];
  if (input.needsMirrorSync && input.topicId) {
    effects.push({
      type: "sync_memory_mirror",
      scope: "topic",
      topicId: input.topicId,
    });
    effects.push({
      type: "emit_desk_update",
      reason: "memory_updated",
      refs: {
        topicId: input.topicId,
        threadId: input.threadId,
        workerSessionId: input.threadId,
      },
    });
  }
  if (input.checkpointId && input.topicId) {
    effects.push({
      type: "emit_desk_update",
      reason: "checkpoint_updated",
      refs: {
        topicId: input.topicId,
        threadId: input.threadId,
        workerSessionId: input.threadId,
      },
    });
  }
  const shouldCheckCompaction =
    input.capabilities.compactionStrategy === "in_place" || input.ownerKind === "human";
  if (shouldCheckCompaction) {
    effects.push({
      type: "roll_compaction",
      threadId: input.threadId,
      epoch: nextEpoch,
    });
  }
  if (parentNotice?.update.wakeSecretary) {
    effects.push({
      type: "drain_mailbox",
      threadId: parentNotice.targetThreadId,
    });
  }
  if (input.inSessionFollowUp) {
    effects.push({
      type: "spawn_turn",
      threadId: input.threadId,
      runId: "",
      epoch: 0,
      ownerKind: input.ownerKind,
      inputText: input.inSessionFollowUp.prompt,
      preferredTopicId: input.topicId ?? undefined,
      empiricalFollowUpAttempt: input.inSessionFollowUp.nextAttempt,
      carriedChangedFiles: [...input.inSessionFollowUp.carriedChangedFiles],
      carriedCheckpointId: input.checkpointId,
    });
  }
  for (const child of input.childDispatches) {
    effects.push({
      type: "spawn_turn",
      threadId: child.workerSessionId,
      runId: "",
      epoch: 0,
      ownerKind: "secretary",
      inputText: child.prompt,
    });
  }
  effects.push({
    type: "emit_sse",
    event: "desk.run_finished",
    data: {
      threadId: input.threadId,
      runId: input.runId,
      role: input.sessionKind,
      topicId: input.topicId,
      status: mapReceiptToSseFinishStatus(receipt?.status, false),
      blockedToolAttempts: [...input.blockedToolAttempts],
    },
  });
  const reason: DeskUpdateReason = receipt
    ? "worker_updated"
    : input.createdAttentionId
      ? "attention_updated"
      : "message_committed";
  effects.push({
    type: "emit_desk_update",
    reason,
    refs: {
      topicId: input.topicId,
      threadId: input.threadId,
      workerSessionId: receipt ? input.threadId : null,
      attentionItemId: input.createdAttentionId,
    },
  });
  if (receipt && params.hasCreatedAttention) {
    effects.push({
      type: "emit_desk_update",
      reason: "attention_updated",
      refs: {
        topicId: input.topicId,
        threadId: input.threadId,
        workerSessionId: input.threadId,
        attentionItemId: input.createdAttentionId,
      },
    });
  }
  if (input.capabilities.drainOwnMailboxAfterTurn && !input.inSessionFollowUp) {
    effects.push({ type: "drain_mailbox", threadId: input.threadId });
  }
  return effects;
}

function reduceTurnCompletion(
  input: TurnCompletionReductionInput,
  nowIso: string,
): TurnCompletionReduction {
  const nextEpoch = input.currentEpoch + 1;
  const receipt = input.capabilities.recordStructuredReceipt ? input.receipt : null;
  const followUpActive = Boolean(input.inSessionFollowUp);
  const nextWorkerState = receipt
    ? followUpActive
      ? "running"
      : mapReceiptToWorkerState(receipt.status)
    : null;
  const resetAutoRetryCount =
    !followUpActive &&
    (input.retryBudget ?? 0) === 0 &&
    Boolean(receipt && (receipt.status === "done" || receipt.status === "waiting_user"));
  const attentionPlan =
    !followUpActive && receipt && input.capabilities.emitDirectAttention
      ? input.humanAskEscalation
        ? AttentionPolicy.decideMutations({
            kind: "worker_escalation",
            payload: buildHumanEscalationPayload(input.humanAskEscalation),
          })
        : AttentionPolicy.decideMutations({
            kind: "worker_receipt",
            receiptStatus: receipt.status,
            isHumanTurn: input.ownerKind === "human",
            escalated: input.escalated,
            payload: buildReceiptAttentionPayload(receipt, input),
          })
      : null;
  const parentNotice =
    !followUpActive && receipt ? buildParentNoticeFromCompletion(input, receipt, nowIso) : null;
  const effects = buildCompletionPostEffects({
    input,
    nextEpoch,
    receipt,
    hasCreatedAttention: Boolean(attentionPlan?.create),
    parentNotice,
  });

  return {
    nextEpoch,
    nextWorkerState,
    resetAutoRetryCount,
    attentionPlan,
    parentNotice,
    effects,
  };
}

export interface TurnFailureEvidenceSnapshot {
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly verification?: string | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
}

export interface TurnFailureReductionInput {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly runId: string;
  readonly currentEpoch: number;
  readonly ownerKind: RunOwnerKind;
  readonly capabilities: RoleCapabilities;
  readonly topicId: string | null;
  readonly topicTitle: string | null;
  readonly workerName: string | null;
  readonly parentThreadId: string | null;
  readonly originalTask: string;
  readonly rawError: string | null;
  readonly stopReason: string | null;
  readonly livenessReason: string | null;
  readonly aborted: boolean;
  readonly usedRetries: number;
  readonly maxRetries: number;
  readonly hasBudgetProgress?: boolean | undefined;
  readonly summaryOverride?: string | undefined;
  readonly evidence?: TurnFailureEvidenceSnapshot | undefined;
  readonly blockedToolAttempts: readonly DeskBlockedToolAttempt[];
}

export interface TurnFailureReduction {
  readonly nextEpoch: number;
  readonly failReason: RunFailure;
  readonly failureDetail: string;
  readonly receipt: WorkerReceipt | null;
  readonly nextWorkerState: WorkerState | null;
  readonly retryBudget: number;
  readonly shouldTriggerCompaction: boolean;
  readonly attentionPlan: AttentionMutationPlan | null;
  readonly parentNotice: TurnCompletionReduction["parentNotice"];
  readonly effects: readonly KernelEffect[];
}

function defaultFailureSummary(
  failReason: RunFailure,
  isRetryable: boolean,
  rawError: string | null,
  ownerKind: RunOwnerKind,
): string {
  if (failReason === "context_overflow") {
    return isRetryable
      ? "任务上下文达到窗口上限，已自动压缩会话并保留进度锚点，可继续执行剩余步骤。"
      : "任务上下文超出模型长度上限，已触发会话压缩，请重试或补充指示。";
  }
  if (failReason === "timeout") {
    return ownerKind === "human"
      ? "前台交互任务超时已自动中止。"
      : "后台任务因超时已自动中止，建议重新派发或直接接管。";
  }
  if (failReason === "interrupted") {
    return "任务已被中止。";
  }
  if (isRetryable) {
    const snippet = (rawError ?? "upstream_timeout").replace(/\s+/g, " ").trim().slice(0, 96);
    return `后台任务遇到临时异常（${snippet}），可收窄范围重试。`;
  }
  return "执行异常中断，请检查模型配置或直接发消息继续。";
}

function synthesizeFailureReceipt(
  enabled: boolean,
  failReason: RunFailure,
  summary: string,
  blocker: string,
  evidence?: TurnFailureEvidenceSnapshot,
): { receipt: WorkerReceipt | null; nextWorkerState: WorkerState | null } {
  if (!enabled) return { receipt: null, nextWorkerState: null };
  const status: WorkerReceipt["status"] =
    failReason === "timeout" ? "stalled" : failReason === "interrupted" ? "interrupted" : "error";
  const nextWorkerState: WorkerState = failReason === "interrupted" ? "paused" : "stalled";
  const verifFields = SettlementPolicy.resolveFailureVerificationFields(evidence);
  return {
    receipt: omitEmptyFields({
      status,
      summary,
      blocker,
      ...verifFields,
    }) as WorkerReceipt,
    nextWorkerState,
  };
}

function buildFailureParentNotice(params: {
  input: TurnFailureReductionInput;
  receipt: WorkerReceipt | null;
  failReason: RunFailure;
  failureDetail: string;
  blocker: string;
  retryBudget: number;
  nowIso: string;
}): TurnCompletionReduction["parentNotice"] {
  const { input, receipt, failReason, failureDetail, blocker, retryBudget, nowIso } = params;
  if (
    !receipt ||
    !input.capabilities.emitParentNoticeOnDelegatedEnd ||
    input.ownerKind === "human" ||
    failReason === "interrupted"
  ) {
    return null;
  }
  const targetThreadId = input.parentThreadId ?? "secretary";
  const reason = failureDetail ? failureDetail.slice(0, 180) : undefined;
  return {
    targetThreadId,
    dedupKey: `worker:${input.threadId}`,
    update: omitEmptyFields({
      kind: failReason === "timeout" ? "worker_stalled" : "worker_error",
      wakeSecretary: true,
      targetSessionId: targetThreadId,
      topicId: input.topicId ?? "",
      topicTitle: input.topicTitle ?? "",
      workerSessionId: input.threadId,
      workerName: input.workerName,
      summary: receipt.summary,
      blocker,
      reason,
      changedFiles: receipt.changedFiles,
      verification: receipt.verification,
      verificationStatus: receipt.verificationStatus,
      treeVerified: receipt.treeVerified,
      verifiedTreeSha256: receipt.verifiedTreeSha256,
      unverified: receipt.unverified,
      retryBudget,
      originalTask: input.originalTask,
      timestamp: nowIso,
    }) as DeskQueuedUpdate,
  };
}

function buildFailurePostEffects(params: {
  input: TurnFailureReductionInput;
  nextEpoch: number;
  failReason: RunFailure;
  failureDetail: string;
  receipt: WorkerReceipt | null;
  shouldTriggerCompaction: boolean;
  hasCreatedAttention: boolean;
  parentNotice: TurnCompletionReduction["parentNotice"];
}): KernelEffect[] {
  const { input, nextEpoch, failReason, failureDetail, receipt } = params;
  const effects: KernelEffect[] = [];
  if (params.shouldTriggerCompaction) {
    effects.push({
      type: "roll_compaction",
      threadId: input.threadId,
      epoch: nextEpoch,
      forceOverflow: true,
    });
  }
  if (params.parentNotice) {
    effects.push({
      type: "drain_mailbox",
      threadId: params.parentNotice.targetThreadId,
    });
  }
  const sseStatus =
    failReason === "interrupted"
      ? "interrupted"
      : failReason === "timeout" && receipt
        ? "stalled"
        : "error";
  effects.push({
    type: "emit_sse",
    event: "desk.run_finished",
    data: {
      threadId: input.threadId,
      runId: input.runId,
      role: input.sessionKind,
      topicId: input.topicId,
      status: sseStatus,
      failureReason: failReason,
      ...(failureDetail ? { failureDetail } : {}),
      blockedToolAttempts: [...input.blockedToolAttempts],
    },
  });
  const reason: DeskUpdateReason = params.hasCreatedAttention
    ? "attention_updated"
    : receipt
      ? "worker_updated"
      : "message_committed";
  effects.push({
    type: "emit_desk_update",
    reason,
    refs: {
      topicId: input.topicId,
      threadId: input.threadId,
      workerSessionId: receipt ? input.threadId : null,
    },
  });
  if (input.capabilities.drainOwnMailboxAfterTurn) {
    effects.push({ type: "drain_mailbox", threadId: input.threadId });
  }
  return effects;
}

function reduceTurnFailure(input: TurnFailureReductionInput, nowIso: string): TurnFailureReduction {
  const nextEpoch = input.currentEpoch + 1;
  const classified = FailurePolicy.classify(
    input.rawError,
    input.stopReason,
    input.livenessReason,
    input.usedRetries,
    input.maxRetries,
  );
  const failReason: RunFailure =
    input.aborted && !input.livenessReason ? "interrupted" : classified.failReason;
  const failureDetail = FailurePolicy.sanitizeFailureDetail(input.rawError ?? input.livenessReason);
  const progressRecoverableRetry =
    (failReason === "timeout" || failReason === "model_error") &&
    input.hasBudgetProgress === true &&
    input.usedRetries < input.maxRetries
      ? 1
      : 0;
  const summary =
    input.summaryOverride ??
    defaultFailureSummary(
      failReason,
      classified.isRetryable || progressRecoverableRetry > 0,
      input.rawError,
      input.ownerKind,
    );
  const { receipt, nextWorkerState } = synthesizeFailureReceipt(
    input.capabilities.recordStructuredReceipt,
    failReason,
    summary,
    classified.blocker,
    input.evidence,
  );
  const effectiveRetryBudget =
    !input.capabilities.emitParentNoticeOnDelegatedEnd ||
    (failReason === "model_output_truncated" && input.hasBudgetProgress === false)
      ? 0
      : Math.max(classified.retryBudget, progressRecoverableRetry);
  const isHumanTurn = input.ownerKind === "human";
  const attentionPlan =
    receipt && input.capabilities.emitDirectAttention
      ? AttentionPolicy.decideMutations({
          kind: "worker_receipt",
          receiptStatus: receipt.status,
          emitAttention: !isHumanTurn && failReason !== "interrupted",
          isHumanTurn,
          payload: omitEmptyFields({
            ...buildReceiptAttentionPayload(receipt, {
              checkpointId: null,
              originalTask: input.originalTask,
            }),
            blocker: classified.blocker,
          }) as ReceiptAttentionPayload,
        })
      : null;
  const parentNotice = buildFailureParentNotice({
    input,
    receipt,
    failReason,
    failureDetail,
    blocker: classified.blocker,
    retryBudget: effectiveRetryBudget,
    nowIso,
  });
  const effects = buildFailurePostEffects({
    input,
    nextEpoch,
    failReason,
    failureDetail,
    receipt,
    shouldTriggerCompaction: classified.shouldTriggerCompaction,
    hasCreatedAttention: Boolean(attentionPlan?.create),
    parentNotice,
  });

  return {
    nextEpoch,
    failReason,
    failureDetail,
    receipt,
    nextWorkerState,
    retryBudget: effectiveRetryBudget,
    shouldTriggerCompaction: classified.shouldTriggerCompaction,
    attentionPlan,
    parentNotice,
    effects,
  };
}

export const TurnKernel = Object.freeze({
  computeSignalFingerprint,
  decideNoticeCoalescing,
  decideHumanAdmission,
  mapReceiptToWorkerState,
  mapReceiptToNoticeKind,
  mapReceiptToSseFinishStatus,
  reduceTurnCompletion,
  reduceTurnFailure,
});
