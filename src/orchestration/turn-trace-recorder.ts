import type { DeskBlockedToolAttempt, WorkerReceipt } from "../contracts/domain.js";
import type { AgentTurnExecutionResult } from "../contracts/driver-port.js";
import type { RunFailure } from "../contracts/session-state.js";
import type {
  TraceExternalTape,
  TraceLlmFrame,
  TraceOutcomeStatus,
  TraceRecordedOutcome,
  TraceSeedState,
  TurnTraceBundle,
  TurnTraceCollector,
} from "../contracts/trace-schemas.js";
import { TraceStore } from "../state/trace-store.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import {
  type EngineTurnDescriptor,
  type PreparedRoleTurn,
  type TranslatedRoleTurn,
  unsealRoleKind,
} from "./role-specs.js";

export interface TurnTraceSession {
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

export function createTurnTraceSession(
  ctx: DeskRuntimeContext,
  turn: EngineTurnDescriptor,
  prepared: PreparedRoleTurn,
): TurnTraceSession {
  if (!ctx.traceDir) {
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

  const traces = new TraceStore(ctx.traceDir, ctx.env);
  let seedState: TraceSeedState | null = null;
  try {
    seedState = traces.buildSeedState({
      thread: ctx.store.sessions.getTraceSeedThread(turn.threadId),
      activeMemories: ctx.memory?.list({ status: "active" }) ?? [],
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
