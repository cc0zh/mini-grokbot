import { randomUUID } from "node:crypto";
import type { DeskSendMessageBody, DeskSendMessageResponse } from "../../shared/http.js";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import type {
  DeskBlockedToolAttempt,
  DeskSseDataMap,
  DeskSseEventName,
  Message,
  RawLlmUsage,
  RunFailure,
  RunOwnerKind,
  SessionKind,
  Topic,
  WorkerReceipt,
  WorkerSession,
} from "../../shared/session-protocol.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { LiveHandleRegistry, type ScopedLiveHandles } from "../infra/live-handles.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type {
  TraceExternalTape,
  TraceLlmFrame,
  TraceOutcomeStatus,
  TraceRecordedOutcome,
  TraceSeedState,
  TraceStore,
  TurnTraceBundle,
  TurnTraceCollector,
} from "../infra/trace-store.js";
import type { WorkspaceManifest } from "../infra/workspace-manifest.js";

import {
  type AttentionMutationPlan,
  FailurePolicy,
  type LivenessEvent,
  LivenessPolicy,
  type RoleCapabilities,
  RunWatchdog,
  type RunWatchdogLimits,
  sealRoleKind,
  sessionEnvironment,
  unsealRoleKind,
} from "./session-policies.js";
import { applySessionCompactionRoll, formatDeskUpdatesEnvelope } from "./session-prompts.js";
import { type KernelEffect, TurnKernel } from "./session-settlement.js";
import type { SessionStore, StoredParentNoticeItem } from "./session-store.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionResult,
  DeskToolActivityEvent,
  DispatchedWorkerRecord,
  EmpiricalTurnEvidence,
  OpaqueRoleKind,
  SessionActivityEvent,
  SessionEnvironment,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
  TurnPromptContextSpec,
  TurnToolBindingSpec,
} from "./session-types.js";
import { admitHumanMessage, enqueueParentNotice } from "./worker-lifecycle.js";

type RoleBoundSseEventName =
  | "desk.run_started"
  | "desk.text_delta"
  | "desk.thinking_delta"
  | "desk.tool_activity";

type DelegatedTurnSpawnOptions = {
  readonly empiricalFollowUpAttempt?: number | undefined;
  readonly carriedChangedFiles?: readonly string[] | undefined;
  readonly carriedCheckpointId?: string | null | undefined;
};

export interface EngineTurnDescriptor {
  readonly threadId: string;
  readonly roleKind: OpaqueRoleKind;
  readonly runId: string;
  readonly epoch: number;
  readonly fence?: EpochFenceToken | undefined;
  readonly ownerKind: RunOwnerKind;
  readonly inputText: string;
  readonly inputMessageId: string | null;
  readonly preferredTopicId?: string | undefined;
  readonly isUpdatesTurn?: boolean | undefined;
  readonly allowNoticeRetryDispatch?: boolean | undefined;
  readonly claimedNotices?: readonly StoredParentNoticeItem[] | undefined;
  readonly empiricalFollowUpAttempt?: number | undefined;
  readonly carriedChangedFiles?: readonly string[] | undefined;
  readonly carriedCheckpointId?: string | null | undefined;
}

type TurnParentNoticeSpec = {
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly update: DeskQueuedUpdate;
};

export interface PreparedRoleTurn {
  readonly topicId: string | null;
  readonly topicTitle: string | null;
  readonly workerName: string | null;
  readonly parentThreadId: string | null;
  readonly history: readonly Message[];
  readonly replayReceipts: readonly ToolReceiptReplayRow[];
  readonly handoffSummary: string | null;
  readonly hardRules: {
    global: readonly MemoryItem[];
    topic: readonly MemoryItem[];
  };
  readonly promptSpec: TurnPromptContextSpec;
  readonly toolSpec: TurnToolBindingSpec;
  onToolActivityHook?(evt: DeskToolActivityEvent): void;
  onToolExecutionHook?(capture: ToolExecutionCapture): void;
  prepareFailureEvidence(input: {
    readonly toolExecutions?: readonly ToolExecutionCapture[] | undefined;
    readonly evidence?: EmpiricalTurnEvidence | undefined;
  }): EmpiricalTurnEvidence | undefined;
  onBeforeSettleInTx(input: {
    readonly outcome: "completed" | "failed";
    readonly toolExecutions: readonly ToolExecutionCapture[] | undefined;
    readonly evidence?: EmpiricalTurnEvidence | undefined;
  }): boolean;
  resolveParentNoticeInTx(input: {
    readonly settledEpoch: number;
    readonly attentionItemId: string | null;
    readonly translated: TranslatedRoleTurn;
    readonly defaultNotice: TurnParentNoticeSpec | null;
    readonly nowIso: string;
  }): TurnParentNoticeSpec | null;
  commitArtifactsInTx(translated: TranslatedRoleTurn): {
    checkpointId: string | null;
    needsMirrorSync: boolean;
    clearedSupersededCards: boolean;
  };
  readonly internalState: {
    readonly topic: Topic | null;
    readonly worker: WorkerSession | null;
    readonly baselineManifest: WorkspaceManifest | null;
    readonly observedScripts: string[];
    readonly dispatchedWorkers: DispatchedWorkerRecord[];
    readonly workflowRunId: string | null;
    askRequest: EmpiricalTurnEvidence["askRequest"];
  };
}

export interface TranslatedRoleTurn {
  readonly replyText: string;
  readonly receipt: WorkerReceipt | null;
  readonly decisionOptions?: readonly string[] | undefined;
  readonly askRelay?: {
    readonly askId: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly receiptIds: readonly string[];
    readonly recommendedIndex?: number | null;
  } | null;
  readonly humanAskEscalation?: {
    readonly askId: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly recommendedIndex?: number | null;
  } | null;
  readonly escalated: boolean;
  readonly childDispatches: ReadonlyArray<{
    readonly workerSessionId: string;
    readonly prompt: string;
  }>;
  readonly createdAttentionId: string | null;
  readonly retryBudget: number;
  readonly effectiveTopicId: string | null;
  readonly staleOrGuardedAbort?: "stale_epoch" | "guarded_running" | undefined;
  readonly inSessionFollowUp?:
    | {
        readonly prompt: string;
        readonly nextAttempt: number;
        readonly carriedChangedFiles: readonly string[];
      }
    | null
    | undefined;
}

export interface RoleSpecCore {
  readonly capabilities: RoleCapabilities;
  prepareTurnInput(turn: EngineTurnDescriptor): PreparedRoleTurn;
  translateTurnResult(
    turn: EngineTurnDescriptor,
    prepared: PreparedRoleTurn,
    execResult: AgentTurnExecutionResult,
  ): TranslatedRoleTurn;
}

export interface RoleSpec extends RoleSpecCore {
  createLivenessState(
    params: Omit<Parameters<typeof LivenessPolicy.createState>[0], "sessionKind">,
  ): ReturnType<typeof LivenessPolicy.createState>;
  reduceTurnFailure(
    input: Omit<Parameters<typeof TurnKernel.reduceTurnFailure>[0], "sessionKind">,
    nowStr: string,
  ): ReturnType<typeof TurnKernel.reduceTurnFailure>;
  reduceTurnCompletion(
    input: Omit<Parameters<typeof TurnKernel.reduceTurnCompletion>[0], "sessionKind">,
    nowStr: string,
  ): ReturnType<typeof TurnKernel.reduceTurnCompletion>;
  emitStreamEvent<Name extends RoleBoundSseEventName>(
    event: Name,
    data: Omit<DeskSseDataMap[Name], "role">,
  ): void;
}

export interface SessionTurnEngineHooks {
  isClosed(): boolean;
  isTurnLive(fence: EpochFenceToken, signal?: AbortSignal): boolean;
  drainMailbox(targetThreadId?: string): void;
  spawnDelegatedTurn(
    threadId: string,
    task: string,
    ownerKind?: RunOwnerKind,
    options?: DelegatedTurnSpawnOptions,
  ): Promise<void>;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  emitStreamEvent<Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]): void;
}

type SessionTurnEngineDeps = {
  readonly store: SessionStore;
  readonly driver: AgentTurnDriver;
  readonly createRoles: (hooks: SessionTurnEngineHooks) => Readonly<Record<SessionKind, RoleSpec>>;
  readonly env?: SessionEnvironment | NodeJS.ProcessEnv | undefined;
  readonly events?: DeskEventBus | undefined;
  readonly liveHandles?: LiveHandleRegistry | undefined;
  readonly traces?: Pick<TraceStore, "buildSeedState" | "saveBundle"> | undefined;
  readonly hasAttachment?: ((sha256: string) => boolean) | undefined;
  readonly admitHuman?:
    | ((
        threadId: string,
        effectiveBody: DeskSendMessageBody,
      ) => ReturnType<typeof admitHumanMessage>)
    | undefined;
  readonly readTraceMemories?: (() => readonly MemoryItem[]) | undefined;
  readonly onSyncMemoryMirror?:
    | ((scope: "global" | "topic", topicId: string | null) => void)
    | undefined;
  readonly onRollCompaction?:
    | ((threadId: string, epoch: number, forceOverflow?: boolean) => void)
    | undefined;
  readonly isClosed?: (() => boolean) | undefined;
  readonly runGuarded?: ((label: string, fn: () => Promise<unknown>) => void) | undefined;
  readonly onTurnSettled?: ((threadId: string, status: string) => Promise<void> | void) | undefined;
};

export function bindRoleSpec(
  sessionKind: SessionKind,
  emitRawStreamEvent: <Name extends DeskSseEventName>(
    event: Name,
    data: DeskSseDataMap[Name],
  ) => void,
  core: RoleSpecCore,
): RoleSpec {
  return {
    ...core,
    createLivenessState: (params) => LivenessPolicy.createState({ ...params, sessionKind }),
    reduceTurnFailure: (input, nowStr) =>
      TurnKernel.reduceTurnFailure({ ...input, sessionKind }, nowStr),
    reduceTurnCompletion: (input, nowStr) =>
      TurnKernel.reduceTurnCompletion({ ...input, sessionKind }, nowStr),
    emitStreamEvent(event, data) {
      emitRawStreamEvent(event, { ...data, role: sessionKind } as DeskSseDataMap[typeof event]);
    },
  };
}

function formatLivenessAbortSummary(reason: string): string {
  if (reason === "llm_turn_budget_exceeded") {
    return "任务超过最大对话轮次上限，已安全中止，可收窄范围重试。";
  }
  if (reason === "tool_call_budget_exceeded") {
    return "任务超过最大工具调用次数上限，已安全中止，可收窄范围重试。";
  }
  if (reason === "repeated_failure_streak") {
    return "连续 4 轮工具执行报错无修复进展，已自动中止防空转，请调整思路后重试或直接接管。";
  }
  if (reason === "no_progress_loop") {
    return "检测到连续 4 次完全相同的动作与观测无实质进展，已自动中止防空转。";
  }
  if (reason === "tool_error_budget_exceeded") {
    return "单轮任务累计工具执行错误达 10 次上限，已自动中止，建议排查根因后重试。";
  }
  return `任务因活性保护（${reason}）自动中止，建议重新派发或直接接管。`;
}

function isNoticeTargetClaimable(store: SessionStore, threadId: string): boolean {
  if (store.getActiveRunId(threadId)) return false;
  if (threadId === "secretary") {
    store.ensureSecretarySession();
    return true;
  }
  const kind = store.getThreadKind(threadId);
  if (!kind) return false;
  if (kind === "secretary") return true;
  const worker = store.getWorkerSession(threadId);
  if (!worker || worker.workerState === "paused" || worker.dismissedAt !== null) return false;
  return store.mailbox.listWorkerAskRelays(threadId, true).length === 0;
}

interface TurnTraceSession {
  readonly collector: TurnTraceCollector | undefined;
  finalizeSuccess(params: {
    execResult: AgentTurnExecutionResult;
    translated: TranslatedRoleTurn;
    checkpointId: string | null;
  }): void;
  finalizeFailure(params: {
    execResult?: AgentTurnExecutionResult | null;
    failureCode: RunFailure | null;
    stopReason: string | null;
    livenessReason: string | null;
    errorMessage: string | null;
    aborted: boolean;
    blockedToolAttempts: readonly DeskBlockedToolAttempt[];
    receipt: WorkerReceipt | null;
  }): void;
}

interface TurnLivenessMonitor {
  readonly watchdog: RunWatchdog;
  readonly maxLlmTurns: number;
  readonly maxToolCalls: number;
  getLivenessReason(): string | null;
  onActivity(evt: SessionActivityEvent): void;
  onFallbackText(): void;
  onFallbackTool(evt: DeskToolActivityEvent): void;
}

function isTurnLive(
  store: SessionStore,
  isClosed: () => boolean,
  fence: EpochFenceToken,
  signal?: AbortSignal,
): boolean {
  if (isClosed() || signal?.aborted) return false;
  return store.transaction(() => store.mailbox.isFenceCurrent(fence), "BEGIN");
}

function noticeSenderKind(updates: readonly DeskQueuedUpdate[]) {
  return updates.some(({ kind }) => kind.startsWith("workflow_")) ? "workflow" : "coworker";
}

function resolveTurnFence(
  turn: Pick<EngineTurnDescriptor, "threadId" | "epoch" | "fence">,
): EpochFenceToken {
  return turn.fence ?? mintEpochFenceToken(turn.threadId, turn.epoch);
}

function resolveOpaqueThreadRole(
  store: Pick<SessionStore, "getThreadKind">,
  threadId: string,
): OpaqueRoleKind | null {
  const kind = store.getThreadKind(threadId);
  return kind ? sealRoleKind(kind) : null;
}

function resolveOutcomeStatusFromSuccess(
  execResult: AgentTurnExecutionResult,
  translated: TranslatedRoleTurn,
): TraceOutcomeStatus {
  if (execResult.status === "truncated") return "truncated";
  if (translated.receipt?.status === "waiting_user") return "waiting_user";
  if (translated.receipt?.status === "error") return "error";
  if (translated.receipt?.status === "stalled") return "stalled";
  return "done";
}

function resolveOutcomeStatusFromFailure(params: {
  livenessReason: string | null;
  aborted: boolean;
  failureCode: RunFailure | null;
}): TraceOutcomeStatus {
  if (params.livenessReason?.startsWith("watchdog_") || params.failureCode === "timeout") {
    return "stalled";
  }
  if (params.failureCode === "model_output_truncated") return "truncated";
  if (params.failureCode === "interrupted" || params.aborted) return "aborted";
  return "error";
}

function captureSilentUpdates(prepared: PreparedRoleTurn) {
  if (prepared.promptSpec.plane === "control") {
    return prepared.promptSpec.silentUpdates;
  }
  return [];
}

function createTurnTraceSession(
  store: SessionStore,
  traces: Pick<TraceStore, "buildSeedState" | "saveBundle"> | undefined,
  readActiveMemories: (() => readonly MemoryItem[]) | undefined,
  turn: EngineTurnDescriptor,
  prepared: PreparedRoleTurn,
): TurnTraceSession {
  if (!traces) {
    return {
      collector: undefined,
      finalizeSuccess: () => {},
      finalizeFailure: () => {},
    };
  }

  const startedAtMs = performance.now();
  const recordedAt = new Date().toISOString();
  const llmFrames: TraceLlmFrame[] = [];
  const externalTape: TraceExternalTape = {
    webSearches: [],
    webFetches: [],
    projectScripts: [],
    signals: [],
  };

  let seedState: TraceSeedState | null = null;
  try {
    seedState = traces.buildSeedState({
      thread: store.sessions.getTraceSeedThread(turn.threadId),
      activeMemories: readActiveMemories?.() ?? [],
      topic: prepared.internalState.topic,
      history: prepared.history,
      handoffSummary: prepared.handoffSummary,
      hardRules: prepared.hardRules,
      claimedNotices: (turn.claimedNotices ?? []).map((item) => item.update),
      silentUpdates: captureSilentUpdates(prepared),
      baselineManifest: prepared.internalState.baselineManifest,
    });
  } catch {
    seedState = null;
  }

  const collector: TurnTraceCollector = {
    recordLlmFrame(frame) {
      llmFrames.push(frame);
    },
    recordWebSearch(entry) {
      externalTape.webSearches.push(entry);
    },
    recordWebFetch(entry) {
      externalTape.webFetches.push(entry);
    },
    recordProjectScript(entry) {
      externalTape.projectScripts.push(entry);
    },
    recordSignal(signal) {
      externalTape.signals.push(signal);
    },
  };

  let persisted = false;
  const persist = (recordedOutcome: TraceRecordedOutcome) => {
    if (persisted || !seedState) return;
    persisted = true;
    const bundle: TurnTraceBundle = {
      meta: {
        traceVersion: 1,
        runId: turn.runId,
        threadId: turn.threadId,
        sessionKind: unsealRoleKind(turn.roleKind),
        topicId: prepared.topicId ?? turn.preferredTopicId ?? null,
        epoch: turn.epoch,
        ownerKind: turn.ownerKind,
        recordedAt,
        inputText: turn.inputText,
        durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
      },
      recordedOutcome,
      seedState,
      llmFrames,
      externalTape,
    };
    try {
      traces.saveBundle(bundle);
    } catch {
      // Trace persistence is best-effort and must never fail the turn
    }
  };

  return {
    collector,
    finalizeSuccess({ execResult, translated, checkpointId }) {
      persist({
        status: resolveOutcomeStatusFromSuccess(execResult, translated),
        failureCode: null,
        stopReason: execResult.stopReason,
        livenessReason: null,
        errorMessage: execResult.errorMessage,
        blockedToolAttempts: [...execResult.blockedToolAttempts],
        receipt: translated.receipt,
        checkpointId,
        replyText: translated.replyText,
        changedFiles: [...execResult.evidence.changedFiles],
        llmTurnCount: execResult.llmTurnCount,
        toolCallCount: execResult.toolCallCount,
      });
    },
    finalizeFailure({
      execResult,
      failureCode,
      stopReason,
      livenessReason,
      errorMessage,
      aborted,
      blockedToolAttempts,
      receipt,
    }) {
      persist({
        status: resolveOutcomeStatusFromFailure({ livenessReason, aborted, failureCode }),
        failureCode,
        stopReason,
        livenessReason,
        errorMessage,
        blockedToolAttempts: [...blockedToolAttempts],
        receipt,
        checkpointId: null,
        replyText: null,
        changedFiles: execResult ? [...execResult.evidence.changedFiles] : [],
        llmTurnCount: execResult?.llmTurnCount ?? llmFrames.length,
        toolCallCount: execResult?.toolCallCount ?? 0,
      });
    },
  };
}

function dispatchSpawnTurnEffect(
  runGuarded: (label: string, fn: () => Promise<unknown>) => void,
  spawnDelegatedTurn: (
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
    options?: DelegatedTurnSpawnOptions,
  ) => Promise<void>,
  effect: Extract<KernelEffect, { type: "spawn_turn" }>,
): void {
  const followUpOpts: DelegatedTurnSpawnOptions = {
    empiricalFollowUpAttempt: effect.empiricalFollowUpAttempt,
    carriedChangedFiles: effect.carriedChangedFiles,
    carriedCheckpointId: effect.carriedCheckpointId,
  };
  setImmediate(() =>
    runGuarded("spawn_delegated_turn", () =>
      spawnDelegatedTurn(effect.threadId, effect.inputText, effect.ownerKind, followUpOpts),
    ),
  );
}

function dispatchEmitSseEffect(
  emitStreamEvent: <Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]) => void,
  runGuarded: (label: string, fn: () => Promise<unknown>) => void,
  onTurnSettled: ((threadId: string, status: string) => Promise<void> | void) | undefined,
  effect: Extract<KernelEffect, { type: "emit_sse" }>,
): void {
  const { threadId, role, status } = effect.data;
  emitStreamEvent(effect.event, effect.data);
  if ((role === "coworker" || role === "subagent") && onTurnSettled) {
    setImmediate(() =>
      runGuarded("workflow_turn_settled", () => Promise.resolve(onTurnSettled(threadId, status))),
    );
  }
}

function persistAttentionPlanInTx(
  store: SessionStore,
  threadId: string,
  topicId: string | null,
  plan: AttentionMutationPlan | null,
): string | null {
  if (!plan) return null;
  for (const dismissType of plan.dismissTypes) {
    store.resolveOpenAttentionForWorker(threadId, dismissType, "dismissed");
  }
  if (!plan.create || !topicId) return null;
  const created = store.createAttentionItem({
    ...plan.create,
    topicId,
    workerSessionId: threadId,
  });
  return created.id;
}

function createUniversalTurnMonitor(
  store: SessionStore,
  liveHandles: ScopedLiveHandles,
  turn: EngineTurnDescriptor,
  roleSpec: RoleSpec,
  controller: AbortController,
  runtimeLimits: {
    readonly env: SessionEnvironment;
    readonly watchdogLimits: RunWatchdogLimits | undefined;
    isClosed(): boolean;
  },
): TurnLivenessMonitor {
  const defaults = roleSpec.capabilities.livenessDefaults;
  const maxLlmTurns =
    parsePositiveIntEnv(runtimeLimits.env.DESK_MAX_LLM_TURNS) ?? defaults.maxLlmTurns;
  const maxToolCalls =
    parsePositiveIntEnv(runtimeLimits.env.DESK_MAX_TOOL_CALLS) ?? defaults.maxToolCalls;

  let livenessState = roleSpec.createLivenessState({
    threadId: turn.threadId,
    nowMs: performance.now(),
    limits: { ...runtimeLimits.watchdogLimits, maxLlmTurns, maxToolCalls },
  });
  let livenessReason: string | null = null;
  let sawActivity = false;

  const touchHeartbeat = () => {
    if (runtimeLimits.isClosed()) return;
    store.fencedTransaction(resolveTurnFence(turn), () => {
      if (roleSpec.capabilities.recordStructuredReceipt) {
        store.tasks.touchHeartbeat(turn.threadId);
      }
      store.touchRunHeartbeat(turn.threadId, turn.runId);
    });
  };

  const watchdog = new RunWatchdog(
    livenessState.startedAtMs,
    livenessState.chainStartedAtMs,
    (cause) => {
      if (runtimeLimits.isClosed() || controller.signal.aborted) return;
      const activeInfo = store.transaction(() => store.getActiveRunInfo(turn.threadId), "BEGIN");
      if ((activeInfo?.activeExecCount ?? 0) > 0 && cause === "idle_tool") {
        watchdog.setIdle("idle_tool");
        touchHeartbeat();
        return;
      }
      livenessReason = `watchdog_${cause}`;
      controller.abort(new Error(livenessReason));
    },
    runtimeLimits.watchdogLimits,
  );

  const applyEvent = (evt: Omit<LivenessEvent, "nowMs">) => {
    const idleMap = {
      text: "idle_text",
      tool: "idle_tool",
      model: "idle_model",
    } as const;
    watchdog.setIdle(idleMap[evt.cause ?? "model"]);
    const nowMs = performance.now();
    const prevLeaseDeadline = livenessState.runLeaseDeadlineMs;
    const reduced = LivenessPolicy.reduce(livenessState, {
      ...evt,
      nowMs,
    });
    livenessState = reduced.state;
    if (livenessState.runLeaseDeadlineMs > prevLeaseDeadline) {
      watchdog.extendLease(nowMs);
    }
    if (reduced.decision !== "continue") {
      if (
        reduced.decision.action === "warn" &&
        reduced.decision.reason === "repeated_failure_streak_warning"
      ) {
        liveHandles.trySteer(
          turn.threadId,
          turn.runId,
          "[系统防空转纠偏] 你已连续 3 轮工具执行报错。请停止重复相同尝试，先核对错误信息、检查参数或路径，换一种根因修复方案；若再次连续报错将被自动中止。",
        );
      } else if (reduced.decision.action === "abort" && !controller.signal.aborted) {
        livenessReason = reduced.decision.reason;
        controller.abort(new Error(livenessReason));
      }
    }
    touchHeartbeat();
  };

  return {
    watchdog,
    maxLlmTurns,
    maxToolCalls,
    getLivenessReason: () => livenessReason,
    onActivity: (evt) => {
      sawActivity = true;
      applyEvent({
        type: evt.kind,
        cause: evt.cause,
        toolName: evt.toolName,
        toolOk: !evt.isError,
        targetKey: evt.targetKey,
        observationHash: evt.observationHash,
      });
    },
    onFallbackText: () => {
      if (!sawActivity) applyEvent({ type: "text_delta", cause: "text" });
    },
    onFallbackTool: (evt) => {
      if (sawActivity) return;
      const isStart = evt.phase === "started";
      applyEvent({
        type: isStart ? "tool_execution_start" : "tool_execution_end",
        cause: isStart ? "tool" : "model",
        toolName: evt.toolName,
        toolOk: !evt.isError,
        targetKey: `${evt.toolName}:${evt.detail ?? ""}`,
      });
    },
  };
}

function commitFencedTurnFailure(
  store: SessionStore,
  maxAutoRetries: number,
  isClosed: () => boolean,
  interpretEffects: (effects: readonly KernelEffect[]) => void,
  params: {
    turn: EngineTurnDescriptor;
    roleSpec: RoleSpec;
    prepared: PreparedRoleTurn | null;
    rawError: string | null;
    stopReason: string | null;
    livenessReason: string | null;
    aborted: boolean;
    blockedToolAttempts: readonly DeskBlockedToolAttempt[];
    toolExecutions?: readonly ToolExecutionCapture[] | undefined;
    evidence?: EmpiricalTurnEvidence | undefined;
    usage?: RawLlmUsage | undefined;
  },
): { failureCode: RunFailure | null; receipt: WorkerReceipt | null } {
  const { turn, roleSpec, prepared } = params;
  if (isClosed()) return { failureCode: null, receipt: null };
  const nowStr = new Date().toISOString();
  const summaryOverride =
    params.livenessReason && !params.livenessReason.startsWith("watchdog_")
      ? formatLivenessAbortSummary(params.livenessReason)
      : undefined;

  const resolvedEvidence = prepared?.prepareFailureEvidence({
    toolExecutions: params.toolExecutions,
    evidence: params.evidence,
  });
  const turnFence = resolveTurnFence(turn);
  const fenced = store.fencedTransaction(turnFence, () => {
    const hasBudgetProgress = prepared?.onBeforeSettleInTx({
      outcome: "failed",
      toolExecutions: params.toolExecutions,
      evidence: resolvedEvidence,
    });
    const usedRetries = store.mailbox.getAutoRetryCount(turn.threadId);
    const reduced = roleSpec.reduceTurnFailure(
      {
        threadId: turn.threadId,
        runId: turn.runId,
        currentEpoch: turn.epoch,
        ownerKind: turn.ownerKind,
        capabilities: roleSpec.capabilities,
        topicId: prepared?.topicId ?? turn.preferredTopicId ?? null,
        topicTitle: prepared?.topicTitle ?? null,
        workerName: prepared?.workerName ?? null,
        parentThreadId: prepared?.parentThreadId ?? null,
        originalTask: turn.inputText,
        rawError: params.rawError,
        stopReason: params.stopReason,
        livenessReason: params.livenessReason,
        aborted: params.aborted,
        usedRetries,
        maxRetries: maxAutoRetries,
        hasBudgetProgress,
        summaryOverride,
        evidence: resolvedEvidence,
        blockedToolAttempts: params.blockedToolAttempts,
      },
      nowStr,
    );
    store.failRun(
      turn.threadId,
      turn.runId,
      reduced.failReason,
      params.usage,
      reduced.failureDetail,
    );
    let createdAttentionId: string | null = null;
    if (reduced.receipt && reduced.nextWorkerState) {
      store.saveWorkerReceipt(turn.threadId, reduced.receipt, reduced.nextWorkerState);
      createdAttentionId = persistAttentionPlanInTx(
        store,
        turn.threadId,
        prepared?.topicId ?? null,
        reduced.attentionPlan,
      );
    }
    if (reduced.retryBudget > 0) {
      store.mailbox.setAutoRetryCount(turn.threadId, usedRetries + 1);
    }
    if (reduced.parentNotice) {
      enqueueParentNotice(
        { store },
        reduced.parentNotice.dedupKey,
        reduced.parentNotice.update,
        reduced.parentNotice.targetThreadId,
      );
    }
    store.mailbox.bumpThreadEpoch(turn.threadId);
    return {
      failureCode: reduced.failReason,
      receipt: reduced.receipt,
      effects: reduced.effects.map((eff) =>
        eff.type === "emit_desk_update" && createdAttentionId
          ? {
              ...eff,
              refs: { ...eff.refs, attentionItemId: createdAttentionId },
            }
          : eff,
      ),
    };
  });

  if (fenced.committed) {
    interpretEffects(fenced.value.effects);
    return {
      failureCode: fenced.value.failureCode,
      receipt: fenced.value.receipt,
    };
  }
  return { failureCode: null, receipt: null };
}

function commitFencedTurnCompletion(
  store: SessionStore,
  interpretEffects: (effects: readonly KernelEffect[]) => void,
  params: {
    turn: EngineTurnDescriptor;
    roleSpec: RoleSpec;
    prepared: PreparedRoleTurn;
    translated: TranslatedRoleTurn;
    thinkingText: string | null;
    blockedToolAttempts: readonly DeskBlockedToolAttempt[];
    toolExecutions?: readonly ToolExecutionCapture[] | undefined;
    usage?: RawLlmUsage | undefined;
  },
): { committed: boolean; checkpointId: string | null } {
  const { turn, roleSpec, prepared, translated } = params;
  const nowStr = new Date().toISOString();
  const turnFence = resolveTurnFence(turn);
  const fenced = store.fencedTransaction(turnFence, () => {
    prepared.onBeforeSettleInTx({
      outcome: "completed",
      toolExecutions: params.toolExecutions,
    });
    const artifacts = prepared.commitArtifactsInTx(translated);
    const reduction = roleSpec.reduceTurnCompletion(
      {
        threadId: turn.threadId,
        runId: turn.runId,
        currentEpoch: turn.epoch,
        ownerKind: turn.ownerKind,
        capabilities: roleSpec.capabilities,
        topicId: translated.effectiveTopicId ?? prepared.topicId,
        topicTitle: prepared.topicTitle,
        workerName: prepared.workerName,
        parentThreadId: prepared.parentThreadId,
        originalTask: turn.inputText,
        receipt: translated.receipt,
        checkpointId: artifacts.checkpointId,
        needsMirrorSync: artifacts.needsMirrorSync,
        escalated: translated.escalated,
        decisionOptions: translated.decisionOptions,
        blockedToolAttempts: params.blockedToolAttempts,
        childDispatches: translated.childDispatches,
        createdAttentionId: translated.createdAttentionId,
        humanAskEscalation: translated.humanAskEscalation,
        retryBudget: translated.retryBudget,
        inSessionFollowUp: translated.inSessionFollowUp,
      },
      nowStr,
    );

    store.completeRun({
      threadId: turn.threadId,
      runId: turn.runId,
      replyText: translated.replyText,
      thinkingText: params.thinkingText,
      usage: params.usage,
    });

    let attentionItemId: string | null = translated.createdAttentionId;
    if (translated.receipt && reduction.nextWorkerState) {
      store.saveWorkerReceipt(turn.threadId, translated.receipt, reduction.nextWorkerState);
      const fromReceipt = persistAttentionPlanInTx(
        store,
        turn.threadId,
        prepared.topicId,
        reduction.attentionPlan,
      );
      if (fromReceipt) attentionItemId = fromReceipt;
    }

    if (reduction.resetAutoRetryCount) {
      store.mailbox.setAutoRetryCount(turn.threadId, 0);
      if (
        roleSpec.capabilities.emitParentNoticeOnDelegatedEnd &&
        turn.ownerKind !== "human" &&
        translated.receipt?.status === "done"
      ) {
        store.tasks.setUndeliveredCompletion(turn.threadId, true);
      }
    }

    const settledEpoch = store.mailbox.bumpThreadEpoch(turn.threadId);
    const finalParentNotice = prepared.resolveParentNoticeInTx({
      settledEpoch,
      attentionItemId,
      translated,
      defaultNotice: reduction.parentNotice,
      nowIso: nowStr,
    });
    if (finalParentNotice) {
      enqueueParentNotice(
        { store },
        finalParentNotice.dedupKey,
        finalParentNotice.update,
        finalParentNotice.targetThreadId,
      );
    }

    return {
      checkpointId: artifacts.checkpointId,
      effects: reduction.effects.map((eff): KernelEffect => {
        if (eff.type !== "emit_desk_update") return eff;
        const promote = artifacts.clearedSupersededCards && eff.reason === "message_committed";
        return {
          ...eff,
          reason: promote ? "attention_updated" : eff.reason,
          refs: {
            ...eff.refs,
            ...(attentionItemId ? { attentionItemId } : {}),
          },
        };
      }),
    };
  });

  if (fenced.committed) {
    interpretEffects(fenced.value.effects);
    return { committed: true, checkpointId: fenced.value.checkpointId };
  }
  return { committed: false, checkpointId: null };
}

function defaultRunGuarded(label: string, fn: () => Promise<unknown>): void {
  fn().catch((error: unknown) => {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
    console.error(JSON.stringify({ type: "desk_background_error", label, message }));
  });
}

export function createSessionTurnEngine(deps: SessionTurnEngineDeps) {
  const { store, driver } = deps;
  const rawEnv = deps.env ?? {};
  const cleanEnv = sessionEnvironment(rawEnv as NodeJS.ProcessEnv);
  const events = deps.events ?? new DeskEventBus();
  const liveHandles = deps.liveHandles ?? new LiveHandleRegistry();
  let internalClosed = false;
  let drainScheduled = false;

  const isClosed = () => internalClosed || (deps.isClosed?.() ?? false);
  const emitUpdate = events.emitUpdate;
  const emitStreamEvent = <Name extends DeskSseEventName>(
    event: Name,
    data: DeskSseDataMap[Name],
  ): void => {
    if (!isClosed()) events.publish(event, data);
  };
  const runGuarded = deps.runGuarded ?? defaultRunGuarded;

  function interpretEffects(effects: readonly KernelEffect[]): void {
    if (isClosed()) return;
    for (const effect of effects) {
      if (isClosed()) return;
      switch (effect.type) {
        case "spawn_turn": {
          dispatchSpawnTurnEffect(runGuarded, spawnDelegatedTurn, effect);
          break;
        }
        case "drain_mailbox": {
          drainMailbox(effect.threadId);
          break;
        }
        case "emit_sse": {
          dispatchEmitSseEffect(emitStreamEvent, runGuarded, deps.onTurnSettled, effect);
          break;
        }
        case "emit_desk_update": {
          emitUpdate(effect.reason, effect.refs);
          break;
        }
        case "sync_memory_mirror": {
          deps.onSyncMemoryMirror?.(effect.scope, effect.topicId ?? null);
          break;
        }
        case "roll_compaction": {
          if (deps.onRollCompaction) {
            deps.onRollCompaction(effect.threadId, effect.epoch, effect.forceOverflow);
          } else {
            applySessionCompactionRoll(
              { store, env: cleanEnv, emitUpdate },
              effect.threadId,
              effect.epoch,
              effect.forceOverflow,
            );
          }
          break;
        }
      }
    }
  }

  const roleSpecs = deps.createRoles({
    isClosed,
    isTurnLive: (fence, signal) => isTurnLive(store, isClosed, fence, signal),
    drainMailbox,
    spawnDelegatedTurn,
    runGuarded,
    emitUpdate,
    emitStreamEvent,
  });

  const resolveRole = (kind: OpaqueRoleKind): RoleSpec => roleSpecs[unsealRoleKind(kind)];

  async function executeTurn(turn: EngineTurnDescriptor): Promise<void> {
    if (isClosed()) return;
    const roleSpec = resolveRole(turn.roleKind);
    const controller = new AbortController();
    const monitor = createUniversalTurnMonitor(store, liveHandles, turn, roleSpec, controller, {
      env: cleanEnv,
      watchdogLimits: LivenessPolicy.resolveWatchdogLimitsFromEnv(rawEnv),
      isClosed,
    });
    liveHandles.register({
      threadId: turn.threadId,
      runId: turn.runId,
      epoch: turn.epoch,
      controller,
      disposeTimer: () => monitor.watchdog.dispose(),
    });

    let prepared: PreparedRoleTurn | null = null;
    let traceSession: TurnTraceSession | null = null;
    let settled = false;
    const maxAutoRetries = FailurePolicy.resolveMaxCallbackAutoRetries(cleanEnv);
    try {
      prepared = roleSpec.prepareTurnInput(turn);
      traceSession = createTurnTraceSession(
        store,
        deps.traces,
        deps.readTraceMemories,
        turn,
        prepared,
      );
      monitor.watchdog.setIdle("idle_model");

      const execResult = await driver.executeTurn({
        runId: turn.runId,
        threadId: turn.threadId,
        trustLevel: turn.ownerKind === "human" ? "human" : "delegated",
        history: prepared.history,
        replayReceipts: prepared.replayReceipts,
        handoffSummary: prepared.handoffSummary,
        hardRules: prepared.hardRules,
        promptSpec: prepared.promptSpec,
        toolSpec: prepared.toolSpec,
        signal: controller.signal,
        livenessCheck: () => isTurnLive(store, isClosed, resolveTurnFence(turn), controller.signal),
        maxLlmTurns: monitor.maxLlmTurns,
        maxToolCalls: monitor.maxToolCalls,
        onActivity: monitor.onActivity,
        onTextDelta: (delta, meta) => {
          monitor.onFallbackText();
          roleSpec.emitStreamEvent("desk.text_delta", {
            threadId: turn.threadId,
            runId: turn.runId,
            delta,
            reset: meta?.reset,
          });
        },
        onThinkingDelta: (delta, meta) => {
          roleSpec.emitStreamEvent("desk.thinking_delta", {
            threadId: turn.threadId,
            runId: turn.runId,
            delta,
            reset: meta?.reset,
          });
        },
        onToolActivity: (evt) => {
          monitor.onFallbackTool(evt);
          prepared?.onToolActivityHook?.(evt);
          roleSpec.emitStreamEvent("desk.tool_activity", {
            threadId: turn.threadId,
            runId: turn.runId,
            topicId: prepared?.topicId ?? turn.preferredTopicId ?? null,
            ...evt,
          });
        },
        onToolExecution: prepared.onToolExecutionHook,
        setSteerHandler: (handler) =>
          liveHandles.setSteerHandler(turn.threadId, turn.runId, handler),
        traceCollector: traceSession.collector,
      });
      monitor.watchdog.dispose();

      const livenessReason = monitor.getLivenessReason();
      const failedOrAborted =
        isClosed() ||
        livenessReason !== null ||
        controller.signal.aborted ||
        execResult.status === "aborted" ||
        execResult.status === "error";
      if (failedOrAborted) {
        const failed = commitFencedTurnFailure(store, maxAutoRetries, isClosed, interpretEffects, {
          turn,
          roleSpec,
          prepared,
          rawError: execResult.errorMessage,
          stopReason: execResult.stopReason,
          livenessReason,
          aborted: controller.signal.aborted || execResult.status === "aborted",
          blockedToolAttempts: execResult.blockedToolAttempts,
          toolExecutions: execResult.toolExecutions,
          evidence: execResult.evidence,
          usage: execResult.usage,
        });
        settled = failed.failureCode !== null;
        traceSession.finalizeFailure({
          execResult,
          failureCode: failed.failureCode,
          stopReason: execResult.stopReason,
          livenessReason,
          errorMessage: execResult.errorMessage,
          aborted: controller.signal.aborted || execResult.status === "aborted",
          blockedToolAttempts: execResult.blockedToolAttempts,
          receipt: failed.receipt,
        });
        return;
      }

      const translated = roleSpec.translateTurnResult(turn, prepared, execResult);
      if (translated.staleOrGuardedAbort === "stale_epoch") return;
      if (translated.staleOrGuardedAbort === "guarded_running") {
        store.fencedTransaction(resolveTurnFence(turn), () => {
          if (roleSpec.capabilities.recordStructuredReceipt) {
            store.updateWorkerState(turn.threadId, "running");
          }
        });
        return;
      }

      const committed = commitFencedTurnCompletion(store, interpretEffects, {
        turn,
        roleSpec,
        prepared,
        translated,
        thinkingText: execResult.thinkingText ?? null,
        blockedToolAttempts: execResult.blockedToolAttempts,
        toolExecutions: execResult.toolExecutions,
        usage: execResult.usage,
      });
      settled = committed.committed;
      traceSession.finalizeSuccess({
        execResult,
        translated,
        checkpointId: committed.checkpointId,
      });
    } catch (error) {
      monitor.watchdog.dispose();
      const rawMessage = error instanceof Error ? error.message.trim() : String(error);
      const livenessReason = monitor.getLivenessReason();
      const failed = commitFencedTurnFailure(store, maxAutoRetries, isClosed, interpretEffects, {
        turn,
        roleSpec,
        prepared,
        rawError: rawMessage,
        stopReason: null,
        livenessReason,
        aborted: controller.signal.aborted,
        blockedToolAttempts: [],
      });
      settled ||= failed.failureCode !== null;
      traceSession?.finalizeFailure({
        failureCode: failed.failureCode,
        stopReason: null,
        livenessReason,
        errorMessage: rawMessage,
        aborted: controller.signal.aborted,
        blockedToolAttempts: [],
        receipt: failed.receipt,
      });
    } finally {
      monitor.watchdog.dispose();
      liveHandles.release(turn.threadId, turn.runId);
      if (!settled && !isClosed() && roleSpec.capabilities.drainOwnMailboxAfterTurn) {
        drainMailbox(turn.threadId);
      }
    }
  }

  function tryClaimQueuedHumanTurn(targetThreadId: string): EngineTurnDescriptor | null {
    return store.transaction(() => {
      if (isClosed() || store.getActiveRunId(targetThreadId)) return null;
      const nextHuman = store.mailbox.shiftHumanTurn(targetThreadId);
      const roleKind = nextHuman ? resolveOpaqueThreadRole(store, targetThreadId) : null;
      if (!nextHuman || !roleKind) return null;
      if (resolveRole(roleKind).capabilities.recordStructuredReceipt) {
        store.updateWorkerState(targetThreadId, "running");
        store.tasks.touchHeartbeat(targetThreadId);
      }
      const fence = store.mailbox.bumpAndMintFence(targetThreadId);
      const started = store.startRun({
        threadId: targetThreadId,
        submissionId: nextHuman.submissionId,
        userText: nextHuman.text,
        ownerKind: "human",
      });
      return {
        threadId: targetThreadId,
        roleKind,
        runId: started.runId,
        epoch: fence.expectedEpoch,
        fence,
        ownerKind: "human",
        inputText: nextHuman.text,
        inputMessageId: started.inputMessage.id,
        ...(nextHuman.topicId ? { preferredTopicId: nextHuman.topicId } : {}),
      } satisfies EngineTurnDescriptor;
    });
  }

  function tryClaimParentNoticeTurn(preferredTargetId?: string): EngineTurnDescriptor | null {
    return store.transaction(() => {
      if (isClosed() || !store.mailbox.hasWakeParentNotices()) return null;
      const allNotices = store.mailbox.listParentNotices().map((item) => ({
        item,
        resolvedTarget: store.sessions.resolveLiveTargetSessionId(item.update.targetSessionId),
      }));
      const isEligible = (n: (typeof allNotices)[number]) =>
        n.item.wake && isNoticeTargetClaimable(store, n.resolvedTarget);
      const wakeCandidate =
        (preferredTargetId
          ? allNotices.find((n) => n.resolvedTarget === preferredTargetId && isEligible(n))
          : undefined) ?? allNotices.find(isEligible);
      if (!wakeCandidate) return null;

      const claimTarget = wakeCandidate.resolvedTarget;
      const roleKind = resolveOpaqueThreadRole(store, claimTarget);
      if (!roleKind) return null;
      if (resolveRole(roleKind).capabilities.recordStructuredReceipt) {
        store.updateWorkerState(claimTarget, "running");
        store.tasks.touchHeartbeat(claimTarget);
      }

      const claimed = allNotices.filter((n) => n.resolvedTarget === claimTarget).map((n) => n.item);
      for (const notice of claimed) {
        store.mailbox.markParentNoticeClaimed(notice.id);
        if (notice.update.workerSessionId) {
          store.tasks.setUndeliveredCompletion(notice.update.workerSessionId, false);
        }
      }
      const updates = claimed.map((n) => n.update);
      const fence = store.mailbox.bumpAndMintFence(claimTarget);
      const started = store.startRun({
        threadId: claimTarget,
        submissionId: `notice-${randomUUID()}`,
        userText: formatDeskUpdatesEnvelope(updates),
        ownerKind: "system",
        senderKind: noticeSenderKind(updates),
      });
      return {
        threadId: claimTarget,
        roleKind,
        runId: started.runId,
        epoch: fence.expectedEpoch,
        fence,
        ownerKind: "system",
        inputText: started.inputMessage.text,
        inputMessageId: started.inputMessage.id,
        ...(claimed[0]?.update.topicId ? { preferredTopicId: claimed[0].update.topicId } : {}),
        isUpdatesTurn: true,
        allowNoticeRetryDispatch: claimed.some((n) => (n.update.retryBudget ?? 0) > 0),
        claimedNotices: claimed,
      } satisfies EngineTurnDescriptor;
    });
  }

  function launchTurnWithEvents(turn: EngineTurnDescriptor): void {
    emitUpdate("message_committed", {
      threadId: turn.threadId,
      topicId: turn.preferredTopicId ?? null,
    });
    resolveRole(turn.roleKind).emitStreamEvent("desk.run_started", {
      threadId: turn.threadId,
      runId: turn.runId,
      topicId: turn.preferredTopicId ?? null,
    });
    setImmediate(() => runGuarded("engine_turn", () => executeTurn(turn)));
  }

  function drainMailbox(targetThreadId?: string): void {
    if (isClosed()) return;
    if (targetThreadId) {
      const humanTurn = tryClaimQueuedHumanTurn(targetThreadId);
      if (humanTurn) {
        launchTurnWithEvents(humanTurn);
        return;
      }
    }
    if (drainScheduled) return;
    drainScheduled = true;
    setImmediate(() => {
      drainScheduled = false;
      if (isClosed()) return;
      const noticeTurn = tryClaimParentNoticeTurn(targetThreadId);
      if (noticeTurn) launchTurnWithEvents(noticeTurn);
    });
  }

  async function spawnDelegatedTurn(
    threadId: string,
    task: string,
    ownerKind: RunOwnerKind = "system",
    options?: DelegatedTurnSpawnOptions,
  ): Promise<void> {
    if (isClosed()) return;
    const claimed = store.transaction(() => {
      const roleKind = resolveOpaqueThreadRole(store, threadId);
      if (!roleKind || store.getActiveRunId(threadId)) return null;
      let topicId: string | null = null;
      if (resolveRole(roleKind).capabilities.recordStructuredReceipt) {
        const current = store.getWorkerSession(threadId);
        if (current?.workerState !== "running") return null;
        topicId = current.topicId;
      }
      const fence = store.mailbox.bumpAndMintFence(threadId);
      const started = store.startRun({
        threadId,
        submissionId: `delegated-${randomUUID()}`,
        userText: task,
        ownerKind,
        reuseLatestUserMessage: true,
      });
      return {
        threadId,
        roleKind,
        runId: started.runId,
        epoch: fence.expectedEpoch,
        fence,
        ownerKind,
        inputText: task,
        inputMessageId: started.inputMessage.id,
        preferredTopicId: topicId ?? undefined,
        empiricalFollowUpAttempt: options?.empiricalFollowUpAttempt,
        carriedChangedFiles: options?.carriedChangedFiles,
        carriedCheckpointId: options?.carriedCheckpointId,
      } satisfies EngineTurnDescriptor;
    });
    if (!claimed) return;
    resolveRole(claimed.roleKind).emitStreamEvent("desk.run_started", {
      threadId: claimed.threadId,
      runId: claimed.runId,
      topicId: claimed.preferredTopicId ?? null,
    });
    await executeTurn(claimed);
  }

  const admitHuman =
    deps.admitHuman ??
    ((threadId: string, effectiveBody: DeskSendMessageBody) =>
      admitHumanMessage({ store, env: rawEnv, liveHandles, emitUpdate }, threadId, effectiveBody));

  async function sendMessage(
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | { status: 200; data: DeskSendMessageResponse }
    | { status: 400; code: "invalid_request" | "attachment_not_found" }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "submission_conflict" }
  > {
    const rawAttachments = body.attachments;
    let effectiveBody = body;
    if (rawAttachments && rawAttachments.length > 0) {
      if (!deps.hasAttachment || !rawAttachments.every(deps.hasAttachment)) {
        return { status: 400, code: "attachment_not_found" };
      }
      effectiveBody = {
        ...body,
        text: ImagePolicy.composeTextWithAttachments(body.text, rawAttachments),
      };
    } else if (body.text.trim().length === 0) {
      return { status: 400, code: "invalid_request" };
    }
    const res = admitHuman(threadId, effectiveBody);
    if (!res.ok) {
      if (res.status === 404) return { status: 404, code: "thread_not_found" };
      if (res.code === "submission_conflict") return { status: 409, code: res.code };
      return { status: 409, code: "thread_busy" };
    }
    if (res.delivered === "started") {
      const admitted = res.admitted;
      store.afterCommit(() => {
        const topicId = admitted.topic?.id ?? body.topicId ?? null;
        emitUpdate("message_committed", {
          threadId,
          ...(admitted.topic ? { topicId: admitted.topic.id, workerSessionId: threadId } : {}),
        });
        resolveRole(admitted.roleKind).emitStreamEvent("desk.run_started", {
          threadId,
          runId: admitted.runId,
          topicId,
        });
        const descriptor: EngineTurnDescriptor = {
          threadId,
          roleKind: admitted.roleKind,
          runId: admitted.runId,
          epoch: admitted.epoch,
          fence: admitted.fence,
          ownerKind: "human",
          inputText: effectiveBody.text,
          inputMessageId: admitted.inputMessage.id,
          ...(topicId ? { preferredTopicId: topicId } : {}),
        };
        setImmediate(() => runGuarded("foreground_turn", () => executeTurn(descriptor)));
      });
    }
    return { status: 200, data: res.response };
  }

  function stop(): void {
    internalClosed = true;
    liveHandles.abortAll(new Error("coordinator_stopped"));
  }

  return {
    executeTurn,
    drainMailbox,
    spawnDelegatedTurn,
    sendMessage,
    stop,
  };
}

export type SessionTurnEngine = ReturnType<typeof createSessionTurnEngine>;
