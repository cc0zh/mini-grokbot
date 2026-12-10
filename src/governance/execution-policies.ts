import {
  type ApprovalDispatchPayload,
  type AttentionItemType,
  type AttentionPayloadMap,
  CHAIN_TIMEOUT_MS,
  type ContextPolicy,
  DEFAULT_CONTEXT_POLICY,
  type NeedDecisionPayload,
  type ReadyForReviewPayload,
  RUN_TIMEOUT_MS,
  type RunFailure,
  type ScheduleKind,
  type ScheduleStatus,
  type SessionActivityKind,
  type SessionKind,
  type StalledOrErrorPayload,
  type WorkerReceiptStatus,
  type WorkerState,
} from "../contracts/index.js";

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
  /\b(?:401|403|unauthorized|forbidden|invalid[_\s-]*api[_\s-]*key|authentication|model[_\s-]*not[_\s-]*found|missing[_\s-]*(?:api[_\s-]*key|base[_\s-]*url))\b/i;

const INTERRUPTED_RE = /\b(?:aborted|interrupted|worker_aborted|cancelled|canceled)\b/i;

const TRANSIENT_ERROR_RE =
  /(?:TRANSIENT_|\b429\b|\b502\b|\b503\b|\b504\b|rate[_\s-]*limit|too many requests|econnreset|etimedout|econnrefused|enotfound|epipe|socket hang up|timeout|timed out|temporarily unavailable|overloaded|service unavailable|bad gateway|gateway timeout)/i;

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

function classifyLivenessAbort(livenessReason: string): FailureClassification {
  const cleanLiveness = livenessReason.trim();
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
    return classifyLivenessAbort(livenessReason);
  }

  const { hasModelPrefix, body } = stripModelErrorPrefix(rawError);

  if (CONTEXT_OVERFLOW_RE.test(body)) {
    return {
      failReason: "context_overflow",
      isRetryable: false,
      retryBudget: 0,
      blocker: "context_overflow",
      shouldTriggerCompaction: true,
    };
  }
  if (stopReason === "length" || MODEL_TRUNCATED_RE.test(body)) {
    return {
      failReason: "model_output_truncated",
      isRetryable: false,
      retryBudget: 0,
      blocker: "model_output_truncated",
      shouldTriggerCompaction: false,
    };
  }
  if (stopReason === "aborted" || INTERRUPTED_RE.test(body)) {
    return {
      failReason: "interrupted",
      isRetryable: false,
      retryBudget: 0,
      blocker: "interrupted",
      shouldTriggerCompaction: false,
    };
  }
  if (MODEL_CONFIG_RE.test(body)) {
    return {
      failReason: "model_config",
      isRetryable: false,
      retryBudget: 0,
      blocker: "model_config",
      shouldTriggerCompaction: false,
    };
  }
  if (TRANSIENT_ERROR_RE.test(body)) {
    return {
      failReason: TIMEOUT_REASON_RE.test(body) ? "timeout" : "model_error",
      isRetryable: true,
      retryBudget: usedRetries < maxRetries ? 1 : 0,
      blocker: "TRANSIENT_UPSTREAM_TIMEOUT",
      shouldTriggerCompaction: false,
    };
  }

  return {
    failReason: hasModelPrefix || stopReason === "error" ? "model_error" : "internal_error",
    isRetryable: false,
    retryBudget: 0,
    blocker: "background_worker_error",
    shouldTriggerCompaction: false,
  };
}

export const FailurePolicy = Object.freeze({
  classify: classifyExecutionFailure,
});

/* -------------------------------------------------------------------------- */
/* 2. LivenessPolicy                                                          */
/* -------------------------------------------------------------------------- */

const DEFAULT_LIVENESS_TABLE = Object.freeze({
  idleWindowMs: Object.freeze({
    idle_model: 45_000,
    idle_text: 30_000,
    idle_tool: 25_000,
  }),
  runTimeoutMs: RUN_TIMEOUT_MS,
  chainTimeoutMs: CHAIN_TIMEOUT_MS,
  stallThresholdMs: 120_000,
  roleBudgets: Object.freeze({
    worker: Object.freeze({ maxLlmTurns: 48, maxToolCalls: 96 }),
    secretary: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
    standalone: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
  }),
});

export interface LivenessLimits {
  readonly idleWindowMs: {
    readonly idle_model: number;
    readonly idle_text: number;
    readonly idle_tool: number;
  };
  readonly runTimeoutMs: number;
  readonly chainTimeoutMs: number;
  readonly stallThresholdMs: number;
  readonly maxLlmTurns?: number;
  readonly maxToolCalls?: number;
}

export interface LivenessState {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly startedAtMs: number;
  readonly chainStartedAtMs: number;
  readonly lastActivityAtMs: number;
  readonly idleCause: keyof LivenessLimits["idleWindowMs"];
  readonly idleDeadlineMs: number;
  readonly llmTurnCount: number;
  readonly toolCallCount: number;
  readonly warnedBudget: boolean;
  readonly limits: LivenessLimits;
}

export interface LivenessEvent {
  type: SessionActivityKind | "tick";
  cause?: "model" | "text" | "tool";
  toolName?: string;
  nowMs: number;
}

export type LivenessDecision =
  | "continue"
  | { action: "warn"; reason: string }
  | { action: "abort"; reason: string };

function resolveLivenessLimits(
  sessionKind: SessionKind,
  overrides?: Partial<{
    idleWindowMs: Partial<Record<keyof LivenessLimits["idleWindowMs"], number>>;
    runTimeoutMs: number;
    chainTimeoutMs: number;
    stallThresholdMs: number;
    maxLlmTurns: number;
    maxToolCalls: number;
  }>,
): LivenessLimits {
  const roleDefaults = DEFAULT_LIVENESS_TABLE.roleBudgets[sessionKind];
  return {
    idleWindowMs: {
      ...DEFAULT_LIVENESS_TABLE.idleWindowMs,
      ...overrides?.idleWindowMs,
    },
    runTimeoutMs: overrides?.runTimeoutMs ?? DEFAULT_LIVENESS_TABLE.runTimeoutMs,
    chainTimeoutMs: overrides?.chainTimeoutMs ?? DEFAULT_LIVENESS_TABLE.chainTimeoutMs,
    stallThresholdMs: overrides?.stallThresholdMs ?? DEFAULT_LIVENESS_TABLE.stallThresholdMs,
    maxLlmTurns: overrides?.maxLlmTurns ?? roleDefaults.maxLlmTurns,
    maxToolCalls: overrides?.maxToolCalls ?? roleDefaults.maxToolCalls,
  };
}

function createLivenessState(input: {
  threadId: string;
  sessionKind: SessionKind;
  nowMs: number;
  limits?: Parameters<typeof resolveLivenessLimits>[1];
}): LivenessState {
  const limits = resolveLivenessLimits(input.sessionKind, input.limits);
  return {
    threadId: input.threadId,
    sessionKind: input.sessionKind,
    startedAtMs: input.nowMs,
    chainStartedAtMs: input.nowMs,
    lastActivityAtMs: input.nowMs,
    idleCause: "idle_model",
    idleDeadlineMs: input.nowMs + limits.idleWindowMs.idle_model,
    llmTurnCount: 0,
    toolCallCount: 0,
    warnedBudget: false,
    limits,
  };
}

function isBudgetThresholdApproaching(state: LivenessState): boolean {
  if (state.warnedBudget) return false;
  const toolNear =
    state.limits.maxToolCalls !== undefined &&
    state.toolCallCount >= Math.ceil(state.limits.maxToolCalls * 0.8);
  const turnNear =
    state.limits.maxLlmTurns !== undefined &&
    state.llmTurnCount >= Math.ceil(state.limits.maxLlmTurns * 0.8);
  return toolNear || turnNear;
}

function checkLivenessBudgetAbort(state: LivenessState): LivenessDecision | null {
  if (state.limits.maxToolCalls !== undefined && state.toolCallCount > state.limits.maxToolCalls) {
    return { action: "abort", reason: "tool_call_budget_exceeded" };
  }
  if (state.limits.maxLlmTurns !== undefined && state.llmTurnCount > state.limits.maxLlmTurns) {
    return { action: "abort", reason: "llm_turn_budget_exceeded" };
  }
  return null;
}

function resolveIdleCause(cause?: "model" | "text" | "tool"): keyof LivenessLimits["idleWindowMs"] {
  if (cause === "text") return "idle_text";
  if (cause === "tool") return "idle_tool";
  return "idle_model";
}

function reduceLiveness(
  state: LivenessState,
  event: LivenessEvent,
): { state: LivenessState; decision: LivenessDecision } {
  const { nowMs } = event;
  if (nowMs >= state.chainStartedAtMs + state.limits.chainTimeoutMs) {
    return { state, decision: { action: "abort", reason: "watchdog_chain_hard" } };
  }
  if (nowMs >= state.startedAtMs + state.limits.runTimeoutMs) {
    return { state, decision: { action: "abort", reason: "watchdog_run_hard" } };
  }
  if (event.type === "tick") {
    return nowMs >= state.idleDeadlineMs
      ? { state, decision: { action: "abort", reason: `watchdog_${state.idleCause}` } }
      : { state, decision: "continue" };
  }

  const nextIdleCause = resolveIdleCause(event.cause);
  const nextState: LivenessState = {
    ...state,
    lastActivityAtMs: nowMs,
    idleCause: nextIdleCause,
    idleDeadlineMs: nowMs + state.limits.idleWindowMs[nextIdleCause],
    llmTurnCount: state.llmTurnCount + (event.type === "turn_start" ? 1 : 0),
    toolCallCount: state.toolCallCount + (event.type === "tool_execution_start" ? 1 : 0),
  };

  const budgetAbort = checkLivenessBudgetAbort(nextState);
  if (budgetAbort) {
    return { state: nextState, decision: budgetAbort };
  }
  if (isBudgetThresholdApproaching(nextState)) {
    return {
      state: { ...nextState, warnedBudget: true },
      decision: { action: "warn", reason: "budget_threshold_approaching" },
    };
  }
  return { state: nextState, decision: "continue" };
}

function isHeartbeatStalled(
  lastHeartbeatAtMs: number,
  nowMs: number,
  stallThresholdMs = DEFAULT_LIVENESS_TABLE.stallThresholdMs,
): boolean {
  return nowMs - lastHeartbeatAtMs >= Math.max(1_000, stallThresholdMs);
}

export const LivenessPolicy = Object.freeze({
  table: DEFAULT_LIVENESS_TABLE,
  resolveLimits: resolveLivenessLimits,
  createState: createLivenessState,
  reduce: reduceLiveness,
  isHeartbeatStalled,
});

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

function decideWorkerReceiptAttention(
  event: Extract<AttentionMutationEvent, { kind: "worker_receipt" }>,
): AttentionMutationPlan {
  if (event.emitAttention === false) {
    return { dismissTypes: [], create: null };
  }
  if (event.escalated) {
    return { dismissTypes: [], create: null };
  }
  const shouldEmit =
    event.emitAttention ?? (event.isHumanTurn ? event.receiptStatus === "waiting_user" : true);

  if (event.receiptStatus === "done") {
    return {
      dismissTypes: ["READY_FOR_REVIEW", "STALLED_OR_ERROR", "NEED_DECISION"],
      create: shouldEmit ? { type: "READY_FOR_REVIEW", payload: event.payload } : null,
    };
  }
  if (!shouldEmit) {
    return { dismissTypes: [], create: null };
  }
  if (event.receiptStatus === "waiting_user") {
    return {
      dismissTypes: ["READY_FOR_REVIEW"],
      create: { type: "NEED_DECISION", payload: event.payload },
    };
  }
  return {
    dismissTypes: ["READY_FOR_REVIEW"],
    create: { type: "STALLED_OR_ERROR", payload: event.payload },
  };
}

function decideAttentionMutations(event: AttentionMutationEvent): AttentionMutationPlan {
  switch (event.kind) {
    case "worker_receipt":
      return decideWorkerReceiptAttention(event);
    case "schedule_digest_changed": {
      if (event.wakeupType === "NEED_DECISION") {
        return { dismissTypes: [], create: { type: "NEED_DECISION", payload: event.payload } };
      }
      if (event.wakeupType === "STALLED_OR_ERROR") {
        return { dismissTypes: [], create: { type: "STALLED_OR_ERROR", payload: event.payload } };
      }
      if (event.wakeupType === "APPROVAL_DISPATCH") {
        return { dismissTypes: [], create: { type: "APPROVAL_DISPATCH", payload: event.payload } };
      }
      if (event.autoDispatch) {
        return { dismissTypes: [], create: null };
      }
      return { dismissTypes: [], create: { type: "APPROVAL_DISPATCH", payload: event.payload } };
    }
    case "dispatch_requires_approval":
      return { dismissTypes: [], create: { type: "APPROVAL_DISPATCH", payload: event.payload } };
    case "worker_escalation":
      return { dismissTypes: [], create: { type: "NEED_DECISION", payload: event.payload } };
    case "rewind":
      return {
        dismissTypes: event.dismissReview ? ["READY_FOR_REVIEW"] : [],
        create: null,
      };
  }
}

export const AttentionPolicy = Object.freeze({
  decideMutations: decideAttentionMutations,
});

/* -------------------------------------------------------------------------- */
/* 4. SchedulePolicy                                                          */
/* -------------------------------------------------------------------------- */

const EVERY_PATTERN = /^every:(\d+)(s|m|h)$/i;
const DAILY_PATTERN = /^daily:(\d{1,2}):(\d{2})$/i;
const CRON_DAILY_PATTERN = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;
const DEFAULT_FOCUS_LEASE_BACKOFF_MS = 30_000;

type ScheduleCadence =
  | { type: "interval"; intervalMs: number }
  | { type: "daily"; hour: number; minute: number };

const INTERVAL_UNIT_LIMITS: Readonly<Record<string, { ms: number; max: number }>> = {
  s: { ms: 1_000, max: 86_400 },
  m: { ms: 60_000, max: 1_440 },
  h: { ms: 3_600_000, max: 168 },
};

function parseIntervalCadence(trimmed: string): ScheduleCadence | null {
  const match = EVERY_PATTERN.exec(trimmed);
  if (!match) return null;
  const count = Number.parseInt(match[1] ?? "0", 10);
  const spec = INTERVAL_UNIT_LIMITS[(match[2] ?? "").toLowerCase()];
  if (!spec || !Number.isFinite(count) || count < 1 || count > spec.max) return null;
  return { type: "interval", intervalMs: count * spec.ms };
}

function parseDailyHourMinute(
  hourRaw: string | undefined,
  minRaw: string | undefined,
): ScheduleCadence | null {
  const hour = Number.parseInt(hourRaw ?? "-1", 10);
  const minute = Number.parseInt(minRaw ?? "-1", 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { type: "daily", hour, minute };
}

function parseCadence(cronExpr: string): ScheduleCadence | null {
  const trimmed = cronExpr.trim();
  const interval = parseIntervalCadence(trimmed);
  if (interval) return interval;
  const dailyMatch = DAILY_PATTERN.exec(trimmed);
  if (dailyMatch) return parseDailyHourMinute(dailyMatch[1], dailyMatch[2]);
  const cronMatch = CRON_DAILY_PATTERN.exec(trimmed);
  return cronMatch ? parseDailyHourMinute(cronMatch[2], cronMatch[1]) : null;
}

function computeNextRunAt(
  input: {
    kind: ScheduleKind;
    cronExpr?: string | null | undefined;
    runAt?: string | null | undefined;
  },
  fromMs = Date.now(),
): string | null {
  if (input.kind === "once") {
    if (!input.runAt) return null;
    const ms = Date.parse(input.runAt);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  if (!input.cronExpr) return null;
  const parsed = parseCadence(input.cronExpr);
  if (!parsed) return null;
  if (parsed.type === "interval") {
    return new Date(fromMs + parsed.intervalMs).toISOString();
  }
  const candidate = new Date(fromMs);
  candidate.setSeconds(0, 0);
  candidate.setHours(parsed.hour, parsed.minute, 0, 0);
  if (candidate.getTime() <= fromMs) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

function isFocusLeaseActive(
  focusLeaseExpiresAtMs: number | null | undefined,
  nowMs = Date.now(),
): boolean {
  return (
    focusLeaseExpiresAtMs !== null &&
    focusLeaseExpiresAtMs !== undefined &&
    nowMs < focusLeaseExpiresAtMs
  );
}

type ScheduleDecision =
  | { action: "skip"; reason: "schedule_not_active" | "worker_human_busy" }
  | { action: "backoff"; reason: "focus_lease_active"; nextRunAt: string }
  | { action: "noop"; digestHash: string; markCompleted: boolean; nextRunAt: string | null }
  | {
      action: "fire";
      digestHash: string;
      markCompleted: boolean;
      nextRunAt: string | null;
      dispatchMode: "auto_dispatch" | "require_approval" | "attention_only";
      attentionType: AttentionItemType | null;
      targetWorkerBusy: boolean;
    };

function isWorkerHumanPreempted(
  worker: { id: string; workerState: WorkerState },
  activeHumanTurnWorkerIds?: ReadonlySet<string>,
): boolean {
  return Boolean(activeHumanTurnWorkerIds?.has(worker.id));
}

function resolveScheduleDispatchMode(
  autoDispatch: boolean,
  wakeupType?: AttentionItemType,
): {
  dispatchMode: "auto_dispatch" | "require_approval" | "attention_only";
  attentionType: AttentionItemType | null;
} {
  if (wakeupType && wakeupType !== "READY_FOR_REVIEW") {
    return { dispatchMode: "attention_only", attentionType: wakeupType };
  }
  if (autoDispatch) {
    return { dispatchMode: "auto_dispatch", attentionType: null };
  }
  return { dispatchMode: "require_approval", attentionType: "APPROVAL_DISPATCH" };
}

function evaluateScheduleTick(input: {
  schedule: {
    id: string;
    topicId: string;
    workerSessionId: string | null;
    kind: ScheduleKind;
    cronExpr?: string | null | undefined;
    runAt?: string | null | undefined;
    status: ScheduleStatus;
    lastDigestHash: string | null;
  };
  topic: { id: string; autoDispatch: boolean } | null;
  topicWorkers: readonly { id: string; workerState: WorkerState }[];
  digestHash: string;
  nowMs?: number;
  focusLeaseExpiresAtMs?: number | null | undefined;
  focusLeaseBackoffMs?: number;
  activeHumanTurnWorkerIds?: ReadonlySet<string> | undefined;
  activeRunThreadIds?: ReadonlySet<string> | undefined;
  wakeupType?: AttentionItemType | undefined;
}): ScheduleDecision {
  const nowMs = input.nowMs ?? Date.now();
  const { schedule } = input;
  if (schedule.status !== "active") {
    return { action: "skip", reason: "schedule_not_active" };
  }
  if (isFocusLeaseActive(input.focusLeaseExpiresAtMs, nowMs)) {
    const leaseFloor = input.focusLeaseExpiresAtMs ?? nowMs;
    const backoffAt = Math.max(
      leaseFloor,
      nowMs + (input.focusLeaseBackoffMs ?? DEFAULT_FOCUS_LEASE_BACKOFF_MS),
    );
    return {
      action: "backoff",
      reason: "focus_lease_active",
      nextRunAt: new Date(backoffAt).toISOString(),
    };
  }
  const relevantWorkers = schedule.workerSessionId
    ? input.topicWorkers.filter((w) => w.id === schedule.workerSessionId)
    : input.topicWorkers;
  if (relevantWorkers.some((w) => isWorkerHumanPreempted(w, input.activeHumanTurnWorkerIds))) {
    return { action: "skip", reason: "worker_human_busy" };
  }

  const nextRunAt = computeNextRunAt(schedule, nowMs);
  const markCompleted = schedule.kind === "once";
  if (schedule.lastDigestHash === input.digestHash) {
    return { action: "noop", digestHash: input.digestHash, markCompleted, nextRunAt };
  }

  const { dispatchMode, attentionType } = resolveScheduleDispatchMode(
    Boolean(input.topic?.autoDispatch),
    input.wakeupType,
  );
  const targetWorkerBusy = schedule.workerSessionId
    ? Boolean(input.activeRunThreadIds?.has(schedule.workerSessionId)) ||
      relevantWorkers.some((w) => w.workerState === "running")
    : false;

  return {
    action: "fire",
    digestHash: input.digestHash,
    markCompleted,
    nextRunAt,
    dispatchMode,
    attentionType,
    targetWorkerBusy,
  };
}

export const SchedulePolicy = Object.freeze({
  parseCadence,
  computeNextRunAt,
  isFocusLeaseActive,
  resolveDispatchMode: resolveScheduleDispatchMode,
  evaluateTick: evaluateScheduleTick,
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
  readonly defaultContextPolicy: ContextPolicy;
  readonly supportsAskRelay: boolean;
  readonly captureWorkspaceCheckpoint: boolean;
  readonly recordStructuredReceipt: boolean;
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly drainOwnMailboxAfterTurn: boolean;
  readonly maxMemoryUpsertsPerTurn: number;
}

const SECRETARY_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
  compactionStrategy: "in_place",
  defaultContextPolicy: "drop",
  supportsAskRelay: false,
  captureWorkspaceCheckpoint: false,
  recordStructuredReceipt: false,
  emitParentNoticeOnDelegatedEnd: false,
  drainOwnMailboxAfterTurn: true,
  maxMemoryUpsertsPerTurn: 4,
});

const STANDALONE_CAPABILITIES: RoleCapabilities = Object.freeze({
  ...SECRETARY_CAPABILITIES,
  compactionStrategy: "fork_child",
});

const DATA_PLANE_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 48, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  defaultContextPolicy: DEFAULT_CONTEXT_POLICY,
  supportsAskRelay: true,
  captureWorkspaceCheckpoint: true,
  recordStructuredReceipt: true,
  emitParentNoticeOnDelegatedEnd: true,
  drainOwnMailboxAfterTurn: true,
  maxMemoryUpsertsPerTurn: 2,
});

function resolveRoleCapabilities(kind: SessionKind): RoleCapabilities {
  if (kind === "worker") return DATA_PLANE_CAPABILITIES;
  if (kind === "standalone") return STANDALONE_CAPABILITIES;
  return SECRETARY_CAPABILITIES;
}

export const DispatchPolicy = Object.freeze({
  evaluateApproval: evaluateDispatchApproval,
  resolveCapabilities: resolveRoleCapabilities,
});
