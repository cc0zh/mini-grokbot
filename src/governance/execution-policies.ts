import {
  type ApprovalDispatchPayload,
  type AttentionItemType,
  type AttentionPayloadMap,
  CHAIN_TIMEOUT_MS,
  type NeedDecisionPayload,
  type ReadyForReviewPayload,
  RUN_MAX_TIMEOUT_MS,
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
  /(?:TRANSIENT_|\b(?:408|429|502|503|504|52[0-9])\b|\b(?:http[\s/]*500|status(?:\s*code)?\s*[:=]?\s*500|500\s+(?:status\s+code|internal\s+server\s+error))\b|internal server error|origin is unreachable|web server is down|connection timed out|rate[_\s-]*limit|too many requests|econnreset|etimedout|econnrefused|enotfound|epipe|socket hang up|fetch failed|network error|timeout|timed out|temporarily unavailable|overloaded|service unavailable|bad gateway|gateway timeout)/i;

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

export const FailurePolicy = Object.freeze({
  classify: classifyExecutionFailure,
  hasProgressForBudgetRetry,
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
  maxRunTimeoutMs: RUN_MAX_TIMEOUT_MS,
  chainTimeoutMs: CHAIN_TIMEOUT_MS,
  stallThresholdMs: 120_000,
  roleBudgets: Object.freeze({
    coworker: Object.freeze({ maxLlmTurns: 48, maxToolCalls: 96 }),
    subagent: Object.freeze({ maxLlmTurns: 48, maxToolCalls: 96 }),
    secretary: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
  }),
});

interface LivenessLimits {
  readonly idleWindowMs: {
    readonly idle_model: number;
    readonly idle_text: number;
    readonly idle_tool: number;
  };
  readonly runTimeoutMs: number;
  readonly maxRunTimeoutMs: number;
  readonly chainTimeoutMs: number;
  readonly stallThresholdMs: number;
  readonly maxLlmTurns?: number;
  readonly maxToolCalls?: number;
}

interface LivenessState {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly startedAtMs: number;
  readonly chainStartedAtMs: number;
  readonly lastActivityAtMs: number;
  readonly idleCause: keyof LivenessLimits["idleWindowMs"];
  readonly idleDeadlineMs: number;
  readonly runLeaseDeadlineMs: number;
  readonly hardRunDeadlineMs: number;
  readonly leaseRenewalCount: number;
  readonly failureStreak: number;
  readonly maxFailureStreak: number;
  readonly recentTargets: readonly string[];
  readonly llmTurnCount: number;
  readonly toolCallCount: number;
  readonly warnedBudget: boolean;
  readonly limits: LivenessLimits;
}

export interface LivenessEvent {
  type: SessionActivityKind | "tick";
  cause?: "model" | "text" | "tool" | undefined;
  toolName?: string | undefined;
  toolOk?: boolean | undefined;
  targetKey?: string | undefined;
  anomalyBlocked?: boolean | undefined;
  nowMs: number;
}

type LivenessDecision =
  | "continue"
  | { action: "warn"; reason: string }
  | { action: "abort"; reason: string };

function resolveLivenessLimits(
  sessionKind: SessionKind,
  overrides?: Partial<{
    idleWindowMs: Partial<Record<keyof LivenessLimits["idleWindowMs"], number>>;
    runTimeoutMs: number;
    maxRunTimeoutMs: number;
    chainTimeoutMs: number;
    stallThresholdMs: number;
    maxLlmTurns: number;
    maxToolCalls: number;
  }>,
): LivenessLimits {
  const roleDefaults = DEFAULT_LIVENESS_TABLE.roleBudgets[sessionKind];
  const runTimeoutMs = overrides?.runTimeoutMs ?? DEFAULT_LIVENESS_TABLE.runTimeoutMs;
  const maxRunTimeoutMs =
    overrides?.maxRunTimeoutMs ?? Math.max(runTimeoutMs, DEFAULT_LIVENESS_TABLE.maxRunTimeoutMs);
  return {
    idleWindowMs: {
      ...DEFAULT_LIVENESS_TABLE.idleWindowMs,
      ...overrides?.idleWindowMs,
    },
    runTimeoutMs,
    maxRunTimeoutMs,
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
  const initialLeaseMs = Math.min(limits.runTimeoutMs, limits.maxRunTimeoutMs);
  return {
    threadId: input.threadId,
    sessionKind: input.sessionKind,
    startedAtMs: input.nowMs,
    chainStartedAtMs: input.nowMs,
    lastActivityAtMs: input.nowMs,
    idleCause: "idle_model",
    idleDeadlineMs: input.nowMs + limits.idleWindowMs.idle_model,
    runLeaseDeadlineMs: input.nowMs + initialLeaseMs,
    hardRunDeadlineMs: input.nowMs + limits.maxRunTimeoutMs,
    leaseRenewalCount: 0,
    failureStreak: 0,
    maxFailureStreak: 0,
    recentTargets: [],
    llmTurnCount: 0,
    toolCallCount: 0,
    warnedBudget: false,
    limits,
  };
}

function hasSameTargetLoopInWindow(targets: readonly string[]): boolean {
  const counts = new Map<string, number>();
  for (const key of targets) {
    const next = (counts.get(key) ?? 0) + 1;
    if (next >= 4) return true;
    counts.set(key, next);
  }
  return false;
}

function updateProgressLeaseOnToolEnd(
  state: LivenessState,
  event: LivenessEvent,
): Pick<
  LivenessState,
  | "runLeaseDeadlineMs"
  | "leaseRenewalCount"
  | "failureStreak"
  | "maxFailureStreak"
  | "recentTargets"
> {
  if (event.type !== "tool_execution_end") {
    return {
      runLeaseDeadlineMs: state.runLeaseDeadlineMs,
      leaseRenewalCount: state.leaseRenewalCount,
      failureStreak: state.failureStreak,
      maxFailureStreak: state.maxFailureStreak,
      recentTargets: state.recentTargets,
    };
  }
  const targetKey = event.targetKey ?? event.toolName ?? "tool";
  const recentTargets = [...state.recentTargets.slice(-7), targetKey];
  const toolOk = event.toolOk !== false;
  const failureStreak = Number(!toolOk) * (state.failureStreak + 1);
  const maxFailureStreak = Math.max(state.maxFailureStreak, failureStreak);
  const canExtend =
    toolOk &&
    !event.anomalyBlocked &&
    maxFailureStreak < 3 &&
    !hasSameTargetLoopInWindow(recentTargets);
  const extended = canExtend
    ? Math.min(
        state.hardRunDeadlineMs,
        Math.max(state.runLeaseDeadlineMs, event.nowMs + state.limits.runTimeoutMs),
      )
    : state.runLeaseDeadlineMs;
  return {
    runLeaseDeadlineMs: extended,
    leaseRenewalCount: state.leaseRenewalCount + Number(extended > state.runLeaseDeadlineMs),
    failureStreak,
    maxFailureStreak,
    recentTargets,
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

const IDLE_CAUSE_BY_PROGRESS = Object.freeze({
  text: "idle_text",
  tool: "idle_tool",
  model: "idle_model",
} as const);

function resolveIdleCause(cause?: "model" | "text" | "tool"): keyof LivenessLimits["idleWindowMs"] {
  return IDLE_CAUSE_BY_PROGRESS[cause ?? "model"];
}

function reduceLiveness(
  state: LivenessState,
  event: LivenessEvent,
): { state: LivenessState; decision: LivenessDecision } {
  const { nowMs } = event;
  if (nowMs >= state.chainStartedAtMs + state.limits.chainTimeoutMs) {
    return {
      state,
      decision: { action: "abort", reason: "watchdog_chain_hard" },
    };
  }
  if (nowMs >= Math.min(state.runLeaseDeadlineMs, state.hardRunDeadlineMs)) {
    return {
      state,
      decision: { action: "abort", reason: "watchdog_run_hard" },
    };
  }
  if (event.type === "tick") {
    return nowMs >= state.idleDeadlineMs
      ? {
          state,
          decision: { action: "abort", reason: `watchdog_${state.idleCause}` },
        }
      : { state, decision: "continue" };
  }

  const nextIdleCause = resolveIdleCause(event.cause);
  const leasePatch = updateProgressLeaseOnToolEnd(state, event);
  const nextState: LivenessState = {
    ...state,
    ...leasePatch,
    lastActivityAtMs: nowMs,
    idleCause: nextIdleCause,
    idleDeadlineMs: nowMs + state.limits.idleWindowMs[nextIdleCause],
    llmTurnCount: state.llmTurnCount + Number(event.type === "turn_start"),
    toolCallCount: state.toolCallCount + Number(event.type === "tool_execution_start"),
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
  | {
      action: "noop";
      digestHash: string;
      markCompleted: boolean;
      nextRunAt: string | null;
    }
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
  return {
    dispatchMode: "require_approval",
    attentionType: "APPROVAL_DISPATCH",
  };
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
    return {
      action: "noop",
      digestHash: input.digestHash,
      markCompleted,
      nextRunAt,
    };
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
  readonly supportsAskRelay: boolean;
  readonly captureWorkspaceCheckpoint: boolean;
  readonly recordStructuredReceipt: boolean;
  readonly enforceEmpiricalVerification: boolean;
  readonly emitDirectAttention: boolean;
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly drainOwnMailboxAfterTurn: boolean;
  readonly maxMemoryUpsertsPerTurn: number;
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
  maxMemoryUpsertsPerTurn: 4,
});

const COWORKER_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 48, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  supportsAskRelay: true,
  captureWorkspaceCheckpoint: true,
  recordStructuredReceipt: true,
  enforceEmpiricalVerification: true,
  emitDirectAttention: true,
  emitParentNoticeOnDelegatedEnd: true,
  drainOwnMailboxAfterTurn: true,
  maxMemoryUpsertsPerTurn: 2,
});

const SUBAGENT_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 48, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  supportsAskRelay: false,
  captureWorkspaceCheckpoint: false,
  recordStructuredReceipt: true,
  enforceEmpiricalVerification: false,
  emitDirectAttention: false,
  emitParentNoticeOnDelegatedEnd: false,
  drainOwnMailboxAfterTurn: true,
  maxMemoryUpsertsPerTurn: 2,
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
