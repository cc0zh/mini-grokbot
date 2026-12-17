import type { AttentionItemType } from "../../shared/attention-protocol.js";
import type {
  RunFailure,
  SessionKind,
  WorkerReceiptStatus,
} from "../../shared/session-protocol.js";
import type {
  ApprovalDispatchPayload,
  AttentionPayloadMap,
  NeedDecisionPayload,
  ReadyForReviewPayload,
  StalledOrErrorPayload,
} from "./session-types.js";

/* -------------------------------------------------------------------------- */
/* 1. FailurePolicy                                                           */
/* -------------------------------------------------------------------------- */

interface FailureClassification {
  failReason: RunFailure;
  isRetryable: boolean;
  retryBudget: number;
  blocker: string;
  shouldTriggerCompaction: boolean;
}

const CONTEXT_OVERFLOW_RE =
  /context[_\s-]*(?:length|window|limit)|maximum context|max[_\s-]*tokens.*exceed|token limit|prompt is too long|too many tokens|request too large|context_overflow|context_length_exceeded|input.*too long|\b(?:http\s*400|status(?:\s*code)?\s*[:=]?\s*400|400\s+bad\s+request)\b/i;

const MODEL_TRUNCATED_RE =
  /model_output_truncated|output_truncated|max_output_tokens|finish_reason[=:\s"']*length/i;

const MODEL_CONFIG_RE =
  /\b(?:401|403|404|422|circuit[_\s-]*breaker|unauthorized|forbidden|invalid[_\s-]*api[_\s-]*key|authentication|model[_\s-]*not[_\s-]*found|endpoint[_\s-]*not[_\s-]*found|missing[_\s-]*(?:api[_\s-]*key|base[_\s-]*url)|OPENAI_(?:API_KEY|BASE_URL|MODEL|CONTEXT_WINDOW)|AI_MODE)\b/i;

const INTERRUPTED_RE = /\b(?:aborted|interrupted|worker_aborted|cancelled|canceled)\b/i;

const TRANSIENT_ERROR_RE =
  /(?:TRANSIENT_|\b(?:408|429|502|503|504|52[0-9])\b|\b(?:http[\s/]*500|status(?:\s*code)?\s*[:=]?\s*500|500\s+(?:status\s+code|internal\s+server\s+error))\b|internal server error|origin is unreachable|web server is down|connection timed out|connection (?:closed|reset|terminated)|unexpected[_\s-]*eof|premature close|stream ended without|stream (?:disconnected|was interrupted)|other side closed|\bterminated\b|you can retry your request|try your request again|please retry your request|rate[_\s-]*limit|too many requests|econnreset|etimedout|econnrefused|enotfound|epipe|socket hang up|fetch failed|network error|timeout|timed out|temporarily unavailable|overloaded|service unavailable|bad gateway|gateway timeout)/i;

const TIMEOUT_REASON_RE = /\b(?:timeout|timed out|etimedout|504)\b/i;

function stripModelErrorPrefix(rawError: string | null | undefined): {
  hasModelPrefix: boolean;
  body: string;
} {
  const trimmed = (rawError ?? "").trim();
  const hasModelPrefix = /^model_error\s*:/i.test(trimmed);
  const body = hasModelPrefix ? trimmed.replace(/^model_error\s*:\s*/i, "").trim() : trimmed;
  return { hasModelPrefix, body };
}

const BUDGET_EXCEEDED_LIVENESS_RE = /^(?:llm_turn_budget_exceeded|tool_call_budget_exceeded)$/i;
const LOOP_GUARD_LIVENESS_RE =
  /^(?:repeated_failure_streak|no_progress_loop|tool_error_budget_exceeded)$/i;

function classifyLivenessAbort(
  livenessReason: string,
  usedRetries: number,
  maxRetries: number,
): FailureClassification {
  const cleanLiveness = livenessReason.trim();
  if (BUDGET_EXCEEDED_LIVENESS_RE.test(cleanLiveness)) {
    return {
      failReason: "model_output_truncated",
      isRetryable: true,
      retryBudget: usedRetries < maxRetries ? 1 : 0,
      blocker: cleanLiveness,
      shouldTriggerCompaction: false,
    };
  }
  if (LOOP_GUARD_LIVENESS_RE.test(cleanLiveness)) {
    return {
      failReason: "internal_error",
      isRetryable: false,
      retryBudget: 0,
      blocker: cleanLiveness,
      shouldTriggerCompaction: false,
    };
  }
  const isInterrupt =
    INTERRUPTED_RE.test(cleanLiveness) && !/liveness_aborted/i.test(cleanLiveness);
  return {
    failReason: isInterrupt ? "interrupted" : "timeout",
    isRetryable: false,
    retryBudget: 0,
    blocker: cleanLiveness,
    shouldTriggerCompaction: false,
  };
}

function classifyExecutionFailure(
  rawError: string | null | undefined,
  stopReason: string | null = null,
  livenessReason: string | null = null,
  usedRetries = 0,
  maxRetries = 1,
): FailureClassification {
  if (livenessReason?.trim()) {
    return classifyLivenessAbort(livenessReason, usedRetries, maxRetries);
  }

  const { hasModelPrefix, body } = stripModelErrorPrefix(rawError);

  const retrySlot = Number(usedRetries < maxRetries);
  const rules: ReadonlyArray<{
    readonly match: boolean;
    readonly failReason: RunFailure;
    readonly isRetryable: boolean;
    readonly retryBudget: number;
    readonly blocker: string;
    readonly shouldTriggerCompaction: boolean;
  }> = [
    {
      match: CONTEXT_OVERFLOW_RE.test(body),
      failReason: "context_overflow",
      isRetryable: true,
      retryBudget: retrySlot,
      blocker: "context_overflow",
      shouldTriggerCompaction: true,
    },
    {
      match: stopReason === "length" || MODEL_TRUNCATED_RE.test(body),
      failReason: "model_output_truncated",
      isRetryable: false,
      retryBudget: 0,
      blocker: "model_output_truncated",
      shouldTriggerCompaction: false,
    },
    {
      match: stopReason === "aborted" || INTERRUPTED_RE.test(body),
      failReason: "interrupted",
      isRetryable: false,
      retryBudget: 0,
      blocker: "interrupted",
      shouldTriggerCompaction: false,
    },
    {
      match: MODEL_CONFIG_RE.test(body),
      failReason: "model_config",
      isRetryable: false,
      retryBudget: 0,
      blocker: "model_config",
      shouldTriggerCompaction: false,
    },
    {
      match: TRANSIENT_ERROR_RE.test(body),
      failReason: TIMEOUT_REASON_RE.test(body) ? "timeout" : "model_error",
      isRetryable: true,
      retryBudget: retrySlot,
      blocker: "TRANSIENT_UPSTREAM_TIMEOUT",
      shouldTriggerCompaction: false,
    },
  ];
  const matched = rules.find((r) => r.match);
  if (matched) {
    const { match: _m, ...classification } = matched;
    return classification;
  }
  return {
    failReason: hasModelPrefix || stopReason === "error" ? "model_error" : "internal_error",
    isRetryable: false,
    retryBudget: 0,
    blocker: "background_worker_error",
    shouldTriggerCompaction: false,
  };
}

function hasProgressForBudgetRetry(input: {
  readonly changedFilesCount: number;
  readonly okToolCount: number;
  readonly anomalies?: readonly string[] | undefined;
}): boolean {
  if (input.changedFilesCount > 0) return true;
  if (input.okToolCount <= 0) return false;
  const anomalies = input.anomalies ?? [];
  return !anomalies.includes("repeated_failure_streak") && !anomalies.includes("high_reread_churn");
}

function sanitizeFailureDetail(rawError: string | null | undefined): string {
  const { body } = stripModelErrorPrefix(rawError);
  if (!body) return "";
  const redacted = body
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[REDACTED_KEY]")
    .replace(/\bgithub_pat_\S+/g, "[REDACTED_TOKEN]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, "[REDACTED_TOKEN]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+@)/g, "$1[REDACTED]@")
    .replace(
      /([?&](?:api[_-]?key|key|token|secret|password|access_token|auth|signature|sig)=)[^&\s#]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b((?:OPENAI_API_KEY|API_KEY|SECRET|TOKEN|PASSWORD|AUTHORIZATION)\s*[:=]\s*["']?)[^\s"',;]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > 280 ? `${redacted.slice(0, 279)}…` : redacted;
}

export const FailurePolicy = Object.freeze({
  classify: classifyExecutionFailure,
  hasProgressForBudgetRetry,
  sanitizeFailureDetail,
});

/* -------------------------------------------------------------------------- */
/* 2. LivenessPolicy (re-exported for kernel import compatibility)            */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 3. AttentionPolicy                                                         */
/* -------------------------------------------------------------------------- */

export type ReceiptAttentionPayload = ReadyForReviewPayload &
  NeedDecisionPayload &
  StalledOrErrorPayload;

export type ScheduleAttentionPayload = ApprovalDispatchPayload &
  NeedDecisionPayload &
  StalledOrErrorPayload;

type AttentionPlanCreate = {
  [K in AttentionItemType]: {
    readonly type: K;
    readonly payload: AttentionPayloadMap[K];
  };
}[AttentionItemType];

export type AttentionMutationEvent =
  | {
      kind: "worker_receipt";
      receiptStatus: WorkerReceiptStatus;
      emitAttention?: boolean | undefined;
      isHumanTurn?: boolean | undefined;
      escalated?: boolean | undefined;
      payload: ReceiptAttentionPayload;
    }
  | {
      kind: "schedule_digest_changed";
      autoDispatch: boolean;
      wakeupType?: AttentionItemType | undefined;
      payload: ScheduleAttentionPayload;
    }
  | {
      kind: "dispatch_requires_approval";
      payload: ApprovalDispatchPayload;
    }
  | {
      kind: "worker_escalation";
      payload: NeedDecisionPayload;
    }
  | {
      kind: "rewind";
      dismissReview: boolean;
    };

export interface AttentionMutationPlan {
  readonly dismissTypes: readonly AttentionItemType[];
  readonly create: AttentionPlanCreate | null;
}

const RECEIPT_ATTENTION_TYPE_BY_STATUS = Object.freeze({
  done: "READY_FOR_REVIEW",
  waiting_user: "NEED_DECISION",
  stalled: "STALLED_OR_ERROR",
  error: "STALLED_OR_ERROR",
  interrupted: "STALLED_OR_ERROR",
} as const);

function decideWorkerReceiptAttention(
  event: Extract<AttentionMutationEvent, { kind: "worker_receipt" }>,
): AttentionMutationPlan {
  if (event.emitAttention === false || event.escalated) {
    return { dismissTypes: [], create: null };
  }
  const shouldEmit =
    event.emitAttention ?? (!event.isHumanTurn || event.receiptStatus === "waiting_user");
  const isDone = event.receiptStatus === "done";
  if (!isDone && !shouldEmit) {
    return { dismissTypes: [], create: null };
  }
  const targetType = RECEIPT_ATTENTION_TYPE_BY_STATUS[event.receiptStatus];
  return {
    dismissTypes: isDone
      ? ["READY_FOR_REVIEW", "STALLED_OR_ERROR", "NEED_DECISION"]
      : ["READY_FOR_REVIEW"],
    create: shouldEmit ? { type: targetType, payload: event.payload } : null,
  };
}

function decideAttentionMutations(event: AttentionMutationEvent): AttentionMutationPlan {
  switch (event.kind) {
    case "worker_receipt":
      return decideWorkerReceiptAttention(event);
    case "schedule_digest_changed": {
      const explicitType =
        event.wakeupType && event.wakeupType !== "READY_FOR_REVIEW" ? event.wakeupType : null;
      const targetType = explicitType ?? (event.autoDispatch ? null : "APPROVAL_DISPATCH");
      return {
        dismissTypes: [],
        create: targetType ? { type: targetType, payload: event.payload } : null,
      };
    }
    case "dispatch_requires_approval":
      return {
        dismissTypes: [],
        create: { type: "APPROVAL_DISPATCH", payload: event.payload },
      };
    case "worker_escalation":
      return {
        dismissTypes: [],
        create: { type: "NEED_DECISION", payload: event.payload },
      };
    case "rewind":
      return {
        dismissTypes: event.dismissReview ? ["READY_FOR_REVIEW"] : [],
        create: null,
      };
  }
}

function hasWorkflowRunPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const wfId = (payload as { workflowRunId?: unknown }).workflowRunId;
  return typeof wfId === "string" && wfId.trim().length > 0;
}

function isBlockingAttentionItem(item: {
  readonly status: string;
  readonly type: AttentionItemType;
  readonly payload: unknown;
}): boolean {
  if (item.status !== "open") return false;
  if (item.type !== "READY_FOR_REVIEW") return true;
  return hasWorkflowRunPayload(item.payload);
}

export const AttentionPolicy = Object.freeze({
  decideMutations: decideAttentionMutations,
  isBlocking: isBlockingAttentionItem,
});

interface DispatchApprovalInput {
  topic: { autoDispatch: boolean };
  targetWorker: { id: string } | null;
  topicWorkers: readonly { id: string }[];
  requestedBy: "secretary" | "schedule";
  requiresApproval?: boolean;
  approvalConfirmed?: boolean;
  focusLeaseActive?: boolean;
  activeHumanTurnWorkerIds?: ReadonlySet<string>;
}

type DispatchApprovalDecision = "allow" | "require_approval" | "deny";

function evaluateDispatchApproval(input: DispatchApprovalInput): DispatchApprovalDecision {
  if (input.targetWorker && input.activeHumanTurnWorkerIds?.has(input.targetWorker.id)) {
    return "deny";
  }
  if (input.requestedBy === "schedule") {
    if (input.focusLeaseActive) return "deny";
    if (input.topicWorkers.some((w) => Boolean(input.activeHumanTurnWorkerIds?.has(w.id)))) {
      return "deny";
    }
  }
  if (input.approvalConfirmed) return "allow";
  const shouldRequireApproval = input.requiresApproval ?? !input.topic.autoDispatch;
  return shouldRequireApproval ? "require_approval" : "allow";
}

type CompactionStrategy = "in_place" | "fork_child";

export interface RoleCapabilities {
  readonly livenessDefaults: {
    readonly maxLlmTurns: number;
    readonly maxToolCalls: number;
  };
  readonly compactionStrategy: CompactionStrategy;
  readonly supportsAskRelay: boolean;
  readonly captureWorkspaceCheckpoint: boolean;
  readonly recordStructuredReceipt: boolean;
  readonly enforceEmpiricalVerification: boolean;
  readonly emitDirectAttention: boolean;
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly drainOwnMailboxAfterTurn: boolean;
}

const SECRETARY_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
  compactionStrategy: "in_place",
  supportsAskRelay: false,
  captureWorkspaceCheckpoint: false,
  recordStructuredReceipt: false,
  enforceEmpiricalVerification: false,
  emitDirectAttention: false,
  emitParentNoticeOnDelegatedEnd: false,
  drainOwnMailboxAfterTurn: true,
});

const COWORKER_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  supportsAskRelay: true,
  captureWorkspaceCheckpoint: true,
  recordStructuredReceipt: true,
  enforceEmpiricalVerification: true,
  emitDirectAttention: true,
  emitParentNoticeOnDelegatedEnd: true,
  drainOwnMailboxAfterTurn: true,
});

const SUBAGENT_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  supportsAskRelay: false,
  captureWorkspaceCheckpoint: false,
  recordStructuredReceipt: true,
  enforceEmpiricalVerification: false,
  emitDirectAttention: false,
  emitParentNoticeOnDelegatedEnd: false,
  drainOwnMailboxAfterTurn: true,
});

const ROLE_CAPABILITIES_BY_KIND: Readonly<Record<SessionKind, RoleCapabilities>> = Object.freeze({
  secretary: SECRETARY_CAPABILITIES,
  coworker: COWORKER_CAPABILITIES,
  subagent: SUBAGENT_CAPABILITIES,
});

function resolveRoleCapabilities(kind: SessionKind): RoleCapabilities {
  return ROLE_CAPABILITIES_BY_KIND[kind];
}

export const DispatchPolicy = Object.freeze({
  evaluateApproval: evaluateDispatchApproval,
  resolveCapabilities: resolveRoleCapabilities,
});
