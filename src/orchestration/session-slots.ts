import type { DatabaseSync } from "node:sqlite";
import {
  CHAIN_TIMEOUT_MS,
  type MemoryItem,
  type MemorySummaryItem,
  RUN_TIMEOUT_MS,
  type SessionKind,
  type Topic,
  type WorkerSession,
} from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import {
  bindMemoriesToCheckpoint,
  listActiveExperienceIndexForPrompt,
  listActiveRulesForPrompt,
  listMemoryItems,
} from "../state/memory.js";
import { isThreadEpochCurrent, runFencedCommit } from "../state/runtime-state.js";
import {
  archiveStandaloneSessionRow,
  createStandaloneSessionRow,
  getStandaloneSessionRow,
  setThreadHandoffBoundary,
} from "../state/standalone-sessions.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
} from "./desk-types.js";
import type { IdleCause, RunWatchdogLimits } from "./run-watchdog.js";
import { evaluateSessionCompaction, resolveSessionRollThreshold } from "./session-handoff.js";

export interface CompactorEvaluateInput {
  db: DatabaseSync;
  store: CommandDeskStore;
  threadId: string;
  thresholdTokens: number;
  force?: boolean;
  reason?: string;
}

export interface CompactorEvaluateDecision {
  shouldRoll: boolean;
  summary: string;
  keepFromMessageId: string | null;
  estimatedTokens: number;
}

export interface CompactorSlot {
  evaluate(input: CompactorEvaluateInput): CompactorEvaluateDecision;
}

export class DefaultCompactorSlot implements CompactorSlot {
  evaluate(input: CompactorEvaluateInput): CompactorEvaluateDecision {
    const res = evaluateSessionCompaction(input.db, input.store, input.threadId, {
      thresholdTokens: input.thresholdTokens,
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    if (!res) {
      return { shouldRoll: false, summary: "", keepFromMessageId: null, estimatedTokens: 0 };
    }
    return {
      shouldRoll: res.shouldRoll,
      summary: res.summary,
      keepFromMessageId: res.keepFromMessageId,
      estimatedTokens: res.estimatedTokens,
    };
  }
}

export interface MemoryRecallInput {
  db: DatabaseSync;
  store: CommandDeskStore;
  topicId?: string | null;
}

export interface MemoryRecallResult {
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  memoryIndex: readonly MemorySummaryItem[];
}

export interface MemoryConsolidateInput {
  db: DatabaseSync;
  threadId: string;
  expectedEpoch: number;
  topicId?: string | null;
  checkpointId?: string | null;
  createdMemoryIds: readonly string[];
}

export interface MemoryConsolidateResult {
  committed: boolean;
  boundCount: number;
  needsMirrorSync: boolean;
}

export interface MemoryStrategySlot {
  recall(input: MemoryRecallInput): MemoryRecallResult;
  consolidate(input: MemoryConsolidateInput): MemoryConsolidateResult;
}

export class DefaultMemoryStrategySlot implements MemoryStrategySlot {
  recall(input: MemoryRecallInput): MemoryRecallResult {
    const scopedTopicId = input.topicId ?? null;
    const rules = listActiveRulesForPrompt(input.db, scopedTopicId);
    if (scopedTopicId) {
      return {
        hardRules: { global: rules.globalRules, topic: rules.topicRules },
        memoryIndex: listActiveExperienceIndexForPrompt(input.db, scopedTopicId, 12),
      };
    }
    const activeTopicIds = new Set(
      input.store
        .listTopics()
        .filter((topic) => !topic.archivedAt)
        .map((topic) => topic.id),
    );
    const topicRules = listMemoryItems(input.db, {
      scope: "topic",
      kind: "rule",
      status: "active",
      limit: 20,
    }).filter((item) => item.topicId !== null && activeTopicIds.has(item.topicId));
    return {
      hardRules: { global: rules.globalRules, topic: topicRules },
      memoryIndex: [],
    };
  }

  consolidate(input: MemoryConsolidateInput): MemoryConsolidateResult {
    if (input.createdMemoryIds.length === 0) {
      return { committed: true, boundCount: 0, needsMirrorSync: false };
    }
    if (!input.checkpointId) {
      return { committed: true, boundCount: 0, needsMirrorSync: true };
    }
    const cpId = input.checkpointId;
    const fenced = runFencedCommit(input.db, input.threadId, input.expectedEpoch, () =>
      bindMemoriesToCheckpoint(input.db, input.createdMemoryIds, cpId),
    );
    if (!fenced.committed) {
      return { committed: false, boundCount: 0, needsMirrorSync: false };
    }
    return { committed: true, boundCount: fenced.value, needsMirrorSync: true };
  }
}

export type LivenessCause = "model" | "text" | "tool";
export type LivenessActivityKind =
  | "turn_start"
  | "turn_end"
  | "tool_execution_start"
  | "tool_execution_update"
  | "tool_execution_end"
  | "text_start"
  | "text_delta"
  | "toolcall_start"
  | "toolcall_delta"
  | "thinking_start"
  | "thinking_delta"
  | "tick";

export interface LivenessPolicyLimits {
  idleWindowMs: Record<IdleCause, number>;
  runTimeoutMs: number;
  chainTimeoutMs: number;
  maxLlmTurns?: number;
  maxToolCalls?: number;
}

export interface LivenessPolicyState {
  threadId: string;
  sessionKind: SessionKind;
  startedAtMs: number;
  chainStartedAtMs: number;
  lastActivityAtMs: number;
  idleCause: IdleCause;
  idleDeadlineMs: number;
  llmTurnCount: number;
  toolCallCount: number;
  warnedBudget: boolean;
  limits: LivenessPolicyLimits;
}

export interface LivenessPolicyEvent {
  type: LivenessActivityKind;
  cause?: LivenessCause;
  toolName?: string;
  nowMs?: number;
}

export type LivenessPolicyDecision =
  | "continue"
  | { action: "warn"; reason: string }
  | { action: "abort"; reason: string };

export interface LivenessPolicySlot {
  createState(input: {
    threadId: string;
    sessionKind: SessionKind;
    limits?: RunWatchdogLimits & { maxLlmTurns?: number; maxToolCalls?: number };
    nowMs?: number;
  }): LivenessPolicyState;
  onActivity(state: LivenessPolicyState, evt: LivenessPolicyEvent): LivenessPolicyDecision;
}

const DEFAULT_IDLE_MS: Record<IdleCause, number> = {
  idle_model: 45_000,
  idle_text: 30_000,
  idle_tool: 25_000,
};

export class DefaultLivenessPolicySlot implements LivenessPolicySlot {
  createState(input: {
    threadId: string;
    sessionKind: SessionKind;
    limits?: RunWatchdogLimits & { maxLlmTurns?: number; maxToolCalls?: number };
    nowMs?: number;
  }): LivenessPolicyState {
    const now = input.nowMs ?? performance.now();
    const idleWindowMs: Record<IdleCause, number> = {
      ...DEFAULT_IDLE_MS,
      ...input.limits?.idleWindowMs,
    };
    return {
      threadId: input.threadId,
      sessionKind: input.sessionKind,
      startedAtMs: now,
      chainStartedAtMs: now,
      lastActivityAtMs: now,
      idleCause: "idle_model",
      idleDeadlineMs: now + idleWindowMs.idle_model,
      llmTurnCount: 0,
      toolCallCount: 0,
      warnedBudget: false,
      limits: {
        idleWindowMs,
        runTimeoutMs: input.limits?.runTimeoutMs ?? RUN_TIMEOUT_MS,
        chainTimeoutMs: input.limits?.chainTimeoutMs ?? CHAIN_TIMEOUT_MS,
        ...(input.limits?.maxLlmTurns !== undefined
          ? { maxLlmTurns: input.limits.maxLlmTurns }
          : {}),
        ...(input.limits?.maxToolCalls !== undefined
          ? { maxToolCalls: input.limits.maxToolCalls }
          : {}),
      },
    };
  }

  onActivity(state: LivenessPolicyState, evt: LivenessPolicyEvent): LivenessPolicyDecision {
    const nowMs = evt.nowMs ?? performance.now();
    if (nowMs >= state.chainStartedAtMs + state.limits.chainTimeoutMs) {
      return { action: "abort", reason: "watchdog_chain_hard" };
    }
    if (nowMs >= state.startedAtMs + state.limits.runTimeoutMs) {
      return { action: "abort", reason: "watchdog_run_hard" };
    }
    if (evt.type === "tick") {
      if (nowMs >= state.idleDeadlineMs) {
        return { action: "abort", reason: `watchdog_${state.idleCause}` };
      }
      return "continue";
    }

    state.lastActivityAtMs = nowMs;
    const nextIdleCause: IdleCause =
      evt.cause === "text" ? "idle_text" : evt.cause === "tool" ? "idle_tool" : "idle_model";
    state.idleCause = nextIdleCause;
    state.idleDeadlineMs = nowMs + state.limits.idleWindowMs[nextIdleCause];

    if (evt.type === "turn_start") state.llmTurnCount += 1;
    if (evt.type === "tool_execution_start") state.toolCallCount += 1;

    if (
      state.limits.maxToolCalls !== undefined &&
      state.toolCallCount > state.limits.maxToolCalls
    ) {
      return { action: "abort", reason: "tool_call_budget_exceeded" };
    }
    if (state.limits.maxLlmTurns !== undefined && state.llmTurnCount > state.limits.maxLlmTurns) {
      return { action: "abort", reason: "llm_turn_budget_exceeded" };
    }

    if (!state.warnedBudget) {
      const toolNear =
        state.limits.maxToolCalls !== undefined &&
        state.toolCallCount >= Math.ceil(state.limits.maxToolCalls * 0.8);
      const turnNear =
        state.limits.maxLlmTurns !== undefined &&
        state.llmTurnCount >= Math.ceil(state.limits.maxLlmTurns * 0.8);
      if (toolNear || turnNear) {
        state.warnedBudget = true;
        return { action: "warn", reason: "budget_threshold_approaching" };
      }
    }
    return "continue";
  }
}

export interface ApprovalPolicyInput {
  topic: Topic;
  targetWorker: WorkerSession | null;
  topicWorkers: readonly WorkerSession[];
  requestedBy: "secretary" | "schedule";
  requiresApproval?: boolean;
  approvalConfirmed?: boolean;
  focusLeaseActive?: boolean;
  activeHumanTurnWorkerIds?: ReadonlySet<string>;
}

export type ApprovalPolicyDecision = "allow" | "require_approval" | "deny";

export interface ApprovalPolicySlot {
  evaluateDispatch(input: ApprovalPolicyInput): ApprovalPolicyDecision;
}

export class DefaultApprovalPolicySlot implements ApprovalPolicySlot {
  evaluateDispatch(input: ApprovalPolicyInput): ApprovalPolicyDecision {
    if (input.targetWorker?.workerState === "human_taken_over") return "deny";
    if (input.targetWorker && input.activeHumanTurnWorkerIds?.has(input.targetWorker.id)) {
      return "deny";
    }
    if (input.requestedBy === "schedule") {
      if (input.focusLeaseActive) return "deny";
      if (
        input.topicWorkers.some(
          (w) => w.workerState === "human_taken_over" || input.activeHumanTurnWorkerIds?.has(w.id),
        )
      ) {
        return "deny";
      }
    }
    if (input.approvalConfirmed) return "allow";
    const shouldRequireApproval = input.requiresApproval ?? !input.topic.autoDispatch;
    return shouldRequireApproval ? "require_approval" : "allow";
  }
}

export interface RoleProfile {
  kind: SessionKind;
  botId: string;
  supportsCheckpointing: boolean;
  supportsReceipt: boolean;
  triggersCallbackDrainAfterTurn: boolean;
  enqueuesWorkerCallback: boolean;
  emitsCompletionAttention: boolean;
}

export interface RoleProfileSlot {
  resolveProfile(
    kind: SessionKind,
    options?: { isHumanTurn?: boolean; isCallbackTurn?: boolean; escalated?: boolean },
  ): RoleProfile;
}

export class DefaultRoleProfileSlot implements RoleProfileSlot {
  resolveProfile(
    kind: SessionKind,
    options?: { isHumanTurn?: boolean; isCallbackTurn?: boolean; escalated?: boolean },
  ): RoleProfile {
    if (kind === "worker") {
      const isHumanTurn = Boolean(options?.isHumanTurn);
      return {
        kind: "worker",
        botId: DESK_WORKER_BOT_ID,
        supportsCheckpointing: true,
        supportsReceipt: true,
        triggersCallbackDrainAfterTurn: false,
        enqueuesWorkerCallback: !isHumanTurn,
        emitsCompletionAttention: !isHumanTurn && !options?.escalated,
      };
    }
    return {
      kind,
      botId: DESK_SECRETARY_BOT_ID,
      supportsCheckpointing: false,
      supportsReceipt: false,
      triggersCallbackDrainAfterTurn: !options?.isCallbackTurn,
      enqueuesWorkerCallback: false,
      emitsCompletionAttention: false,
    };
  }
}

export interface SessionSlots {
  compactor: CompactorSlot;
  memory: MemoryStrategySlot;
  liveness: LivenessPolicySlot;
  approvalPolicy: ApprovalPolicySlot;
  roleProfile: RoleProfileSlot;
}

export function applySessionCompactionRoll(
  ctx: DeskRuntimeContext,
  compactor: CompactorSlot,
  threadId: string,
  sessionKind: SessionKind,
  expectedEpoch?: number,
): void {
  const rolled = ctx.store.transaction(() => {
    if (expectedEpoch !== undefined && !isThreadEpochCurrent(ctx.db, threadId, expectedEpoch)) {
      return null;
    }
    const decision = compactor.evaluate({
      db: ctx.db,
      store: ctx.store,
      threadId,
      thresholdTokens: resolveSessionRollThreshold(ctx.env),
    });
    if (!decision.shouldRoll) return null;
    if (sessionKind === "secretary" || sessionKind === "worker") {
      setThreadHandoffBoundary(ctx.db, threadId, decision.summary, decision.keepFromMessageId);
      return threadId;
    }
    const oldSession = getStandaloneSessionRow(ctx.db, threadId);
    if (!oldSession) return null;
    archiveStandaloneSessionRow(ctx.db, threadId);
    const nextSession = createStandaloneSessionRow(ctx.db, {
      name: oldSession.name,
      topicId: oldSession.topicId,
      parentThreadId: oldSession.id,
      handoffSummary: decision.summary,
    });
    return nextSession.id;
  });
  if (rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled,
      ...(sessionKind === "worker" ? { workerSessionId: threadId } : {}),
    });
  }
}

export function createDefaultSessionSlots(overrides?: Partial<SessionSlots>): SessionSlots {
  return {
    compactor: overrides?.compactor ?? new DefaultCompactorSlot(),
    memory: overrides?.memory ?? new DefaultMemoryStrategySlot(),
    liveness: overrides?.liveness ?? new DefaultLivenessPolicySlot(),
    approvalPolicy: overrides?.approvalPolicy ?? new DefaultApprovalPolicySlot(),
    roleProfile: overrides?.roleProfile ?? new DefaultRoleProfileSlot(),
  };
}
