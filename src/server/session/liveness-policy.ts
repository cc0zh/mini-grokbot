import type { SessionKind } from "../../shared/session-protocol.js";
import type { SessionActivityKind } from "./session-types.js";

export const DEFAULT_IDLE_MODEL_MS = 120_000;
export const RUN_TIMEOUT_MS = 240_000;
export const RUN_MAX_TIMEOUT_MS = 900_000;
export const CHAIN_TIMEOUT_MS = 1_200_000;

const DEFAULT_LIVENESS_TABLE = Object.freeze({
  idleWindowMs: Object.freeze({
    idle_model: DEFAULT_IDLE_MODEL_MS,
    idle_text: 30_000,
    idle_tool: 25_000,
  }),
  runTimeoutMs: RUN_TIMEOUT_MS,
  maxRunTimeoutMs: RUN_MAX_TIMEOUT_MS,
  chainTimeoutMs: CHAIN_TIMEOUT_MS,
  stallThresholdMs: 120_000,
  warnConsecutiveFailures: 3,
  maxConsecutiveFailures: 4,
  maxNoProgressStreak: 4,
  maxTotalToolErrors: 10,
  roleBudgets: Object.freeze({
    coworker: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
    subagent: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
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
  readonly warnConsecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly maxNoProgressStreak: number;
  readonly maxTotalToolErrors: number;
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
  readonly inLlmTurn: boolean;
  readonly turnErrorCounted: boolean;
  readonly turnHadError: boolean;
  readonly turnHadOk: boolean;
  readonly warnedFailureStreak: boolean;
  readonly totalToolErrors: number;
  readonly lastActionObsKey: string | null;
  readonly sameActionObsStreak: number;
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
  observationHash?: string | undefined;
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
    warnConsecutiveFailures: number;
    maxConsecutiveFailures: number;
    maxNoProgressStreak: number;
    maxTotalToolErrors: number;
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
    warnConsecutiveFailures:
      overrides?.warnConsecutiveFailures ?? DEFAULT_LIVENESS_TABLE.warnConsecutiveFailures,
    maxConsecutiveFailures:
      overrides?.maxConsecutiveFailures ?? DEFAULT_LIVENESS_TABLE.maxConsecutiveFailures,
    maxNoProgressStreak:
      overrides?.maxNoProgressStreak ?? DEFAULT_LIVENESS_TABLE.maxNoProgressStreak,
    maxTotalToolErrors: overrides?.maxTotalToolErrors ?? DEFAULT_LIVENESS_TABLE.maxTotalToolErrors,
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
    inLlmTurn: false,
    turnErrorCounted: false,
    turnHadError: false,
    turnHadOk: false,
    warnedFailureStreak: false,
    totalToolErrors: 0,
    lastActionObsKey: null,
    sameActionObsStreak: 0,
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

type LivenessProgressPatch = Pick<
  LivenessState,
  | "runLeaseDeadlineMs"
  | "leaseRenewalCount"
  | "failureStreak"
  | "maxFailureStreak"
  | "inLlmTurn"
  | "turnErrorCounted"
  | "turnHadError"
  | "turnHadOk"
  | "warnedFailureStreak"
  | "totalToolErrors"
  | "lastActionObsKey"
  | "sameActionObsStreak"
  | "recentTargets"
>;

function buildBaseProgressPatch(state: LivenessState): LivenessProgressPatch {
  return {
    runLeaseDeadlineMs: state.runLeaseDeadlineMs,
    leaseRenewalCount: state.leaseRenewalCount,
    failureStreak: state.failureStreak,
    maxFailureStreak: state.maxFailureStreak,
    inLlmTurn: state.inLlmTurn,
    turnErrorCounted: state.turnErrorCounted,
    turnHadError: state.turnHadError,
    turnHadOk: state.turnHadOk,
    warnedFailureStreak: state.warnedFailureStreak,
    totalToolErrors: state.totalToolErrors,
    lastActionObsKey: state.lastActionObsKey,
    sameActionObsStreak: state.sameActionObsStreak,
    recentTargets: state.recentTargets,
  };
}

function computeNextTurnFailureCounts(
  state: LivenessState,
  toolOk: boolean,
): Pick<
  LivenessState,
  | "failureStreak"
  | "warnedFailureStreak"
  | "turnErrorCounted"
  | "turnHadError"
  | "turnHadOk"
  | "totalToolErrors"
> {
  if (!toolOk) {
    const shouldBumpStreak = !state.inLlmTurn || !state.turnErrorCounted;
    return {
      failureStreak: state.failureStreak + Number(shouldBumpStreak),
      warnedFailureStreak: state.warnedFailureStreak,
      turnErrorCounted: true,
      turnHadError: true,
      turnHadOk: state.turnHadOk,
      totalToolErrors: state.totalToolErrors + 1,
    };
  }
  if (state.inLlmTurn) {
    return {
      failureStreak: state.failureStreak,
      warnedFailureStreak: state.warnedFailureStreak,
      turnErrorCounted: state.turnErrorCounted,
      turnHadError: state.turnHadError,
      turnHadOk: true,
      totalToolErrors: state.totalToolErrors,
    };
  }
  return {
    failureStreak: 0,
    warnedFailureStreak: false,
    turnErrorCounted: false,
    turnHadError: false,
    turnHadOk: false,
    totalToolErrors: state.totalToolErrors,
  };
}

function updateProgressLeaseOnToolEnd(
  state: LivenessState,
  event: LivenessEvent,
): LivenessProgressPatch {
  const base = buildBaseProgressPatch(state);
  if (event.type === "turn_start") {
    return {
      ...base,
      inLlmTurn: true,
      turnErrorCounted: false,
      turnHadError: false,
      turnHadOk: false,
    };
  }
  if (event.type === "turn_end") {
    const resetStreak = state.turnHadOk && !state.turnHadError;
    return {
      ...base,
      failureStreak: resetStreak ? 0 : state.failureStreak,
      warnedFailureStreak: resetStreak ? false : state.warnedFailureStreak,
      inLlmTurn: false,
      turnErrorCounted: false,
      turnHadError: false,
      turnHadOk: false,
    };
  }
  if (event.type !== "tool_execution_end") return base;

  const targetKey = event.targetKey ?? event.toolName ?? "tool";
  const recentTargets = [...state.recentTargets.slice(-7), targetKey];
  const toolOk = event.toolOk !== false;
  const counts = computeNextTurnFailureCounts(state, toolOk);
  const maxFailureStreak = Math.max(state.maxFailureStreak, counts.failureStreak);
  const obsKey = event.observationHash ?? null;
  const sameActionObsStreak = obsKey
    ? obsKey === state.lastActionObsKey
      ? state.sameActionObsStreak + 1
      : 1
    : state.sameActionObsStreak;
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
    ...base,
    ...counts,
    runLeaseDeadlineMs: extended,
    leaseRenewalCount: state.leaseRenewalCount + Number(extended > state.runLeaseDeadlineMs),
    maxFailureStreak,
    lastActionObsKey: obsKey ?? state.lastActionObsKey,
    sameActionObsStreak,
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
  if (state.totalToolErrors >= state.limits.maxTotalToolErrors) {
    return { action: "abort", reason: "tool_error_budget_exceeded" };
  }
  if (state.sameActionObsStreak >= state.limits.maxNoProgressStreak) {
    return { action: "abort", reason: "no_progress_loop" };
  }
  if (state.failureStreak >= state.limits.maxConsecutiveFailures) {
    return { action: "abort", reason: "repeated_failure_streak" };
  }
  if (state.limits.maxToolCalls !== undefined && state.toolCallCount > state.limits.maxToolCalls) {
    return { action: "abort", reason: "tool_call_budget_exceeded" };
  }
  if (state.limits.maxLlmTurns !== undefined && state.llmTurnCount > state.limits.maxLlmTurns) {
    return { action: "abort", reason: "llm_turn_budget_exceeded" };
  }
  return null;
}

function checkFailureWarningDecision(
  prevState: LivenessState,
  nextState: LivenessState,
  event: LivenessEvent,
): LivenessDecision | null {
  if (event.type !== "tool_execution_end" || event.toolOk !== false) return null;
  if (
    nextState.failureStreak >= nextState.limits.warnConsecutiveFailures &&
    !prevState.warnedFailureStreak
  ) {
    return { action: "warn", reason: "repeated_failure_streak_warning" };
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
  const failWarn = checkFailureWarningDecision(state, nextState, event);
  if (failWarn) {
    return {
      state: { ...nextState, warnedFailureStreak: true },
      decision: failWarn,
    };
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
