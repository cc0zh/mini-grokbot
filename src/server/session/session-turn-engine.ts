import { randomUUID } from "node:crypto";
import type { DeskSendMessageBody, DeskSendMessageResponse } from "../../shared/http.js";
import type {
  DeskBlockedToolAttempt,
  RawLlmUsage,
  RunFailure,
  RunOwnerKind,
  WorkerReceipt,
} from "../../shared/session-protocol.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { isTurnLive } from "./desk-actions.js";
import { type DeskRuntimeContext, resolveMaxCallbackAutoRetries } from "./desk-types.js";
import { interpretKernelEffects } from "./effect-interpreter.js";
import type { AttentionMutationPlan } from "./execution-policies.js";
import { type LivenessEvent, LivenessPolicy } from "./liveness-policy.js";
import type { EmpiricalTurnEvidence, ToolExecutionCapture } from "./receipt-schemas.js";
import {
  type EngineTurnDescriptor,
  isNoticeTargetClaimable,
  noticeSenderKind,
  type PreparedRoleTurn,
  type RoleSpec,
  resolveOpaqueThreadRole,
  resolveRoleSpec,
  resolveTurnFence,
  type TranslatedRoleTurn,
} from "./role-specs.js";
import { RunWatchdog } from "./run-watchdog.js";
import { formatLivenessAbortSummary } from "./session-checkpoint.js";
import {
  type DeliverSignalOptions,
  type DeliverSignalResult,
  deliverSignal as mailboxDeliverSignal,
} from "./session-mailbox.js";
import type { DeskToolActivityEvent, SessionActivityEvent } from "./session-types.js";
import { type KernelEffect, TurnKernel } from "./turn-kernel.js";
import { createTurnTraceSession, type TurnTraceSession } from "./turn-trace-recorder.js";

interface TurnLivenessMonitor {
  readonly watchdog: RunWatchdog;
  readonly maxLlmTurns: number;
  readonly maxToolCalls: number;
  getLivenessReason(): string | null;
  onActivity(evt: SessionActivityEvent): void;
  onFallbackText(): void;
  onFallbackTool(evt: DeskToolActivityEvent): void;
}

function persistAttentionPlanInTx(
  ctx: DeskRuntimeContext,
  threadId: string,
  topicId: string | null,
  plan: AttentionMutationPlan | null,
): string | null {
  if (!plan) return null;
  for (const dismissType of plan.dismissTypes) {
    ctx.store.resolveOpenAttentionForWorker(threadId, dismissType, "dismissed");
  }
  if (!plan.create || !topicId) return null;
  const created = ctx.store.createAttentionItem({
    ...plan.create,
    topicId,
    workerSessionId: threadId,
  });
  return created.id;
}

function persistCoalescedParentNoticeInTx(
  ctx: DeskRuntimeContext,
  parentNotice: {
    readonly targetThreadId: string;
    readonly dedupKey: string;
    readonly update: DeskQueuedUpdate;
  } | null,
): void {
  if (!parentNotice) return;
  const existing = ctx.store.mailbox.getParentNoticeMeta(
    parentNotice.targetThreadId,
    parentNotice.dedupKey,
  );
  const coalesced = TurnKernel.decideNoticeCoalescing(
    parentNotice.targetThreadId,
    existing,
    parentNotice.update,
  );
  if (coalesced.action === "upsert") {
    ctx.store.mailbox.upsertParentNotice({
      targetThreadId: parentNotice.targetThreadId,
      dedupKey: parentNotice.dedupKey,
      fingerprint: coalesced.fingerprint,
      wake: coalesced.wake,
      update: parentNotice.update,
    });
  }
}

function createUniversalTurnMonitor(
  ctx: DeskRuntimeContext,
  turn: EngineTurnDescriptor,
  roleSpec: RoleSpec,
  controller: AbortController,
): TurnLivenessMonitor {
  const defaults = roleSpec.capabilities.livenessDefaults;
  const maxLlmTurns = parsePositiveIntEnv(ctx.env.DESK_MAX_LLM_TURNS) ?? defaults.maxLlmTurns;
  const maxToolCalls = parsePositiveIntEnv(ctx.env.DESK_MAX_TOOL_CALLS) ?? defaults.maxToolCalls;

  let livenessState = roleSpec.createLivenessState({
    threadId: turn.threadId,
    nowMs: performance.now(),
    limits: { ...ctx.readWatchdogLimits(), maxLlmTurns, maxToolCalls },
  });
  let livenessReason: string | null = null;
  let sawActivity = false;

  const touchHeartbeat = () => {
    if (ctx.isClosed()) return;
    ctx.store.fencedTransaction(resolveTurnFence(turn), () => {
      if (roleSpec.capabilities.recordStructuredReceipt) {
        ctx.store.tasks.touchHeartbeat(turn.threadId);
      }
      ctx.store.touchRunHeartbeat(turn.threadId, turn.runId);
    });
  };

  const watchdog = new RunWatchdog(
    livenessState.startedAtMs,
    livenessState.chainStartedAtMs,
    (cause) => {
      if (ctx.isClosed() || controller.signal.aborted) return;
      const activeInfo = ctx.store.transaction(
        () => ctx.store.getActiveRunInfo(turn.threadId),
        "BEGIN",
      );
      if ((activeInfo?.activeExecCount ?? 0) > 0 && cause === "idle_tool") {
        watchdog.setIdle("idle_tool");
        touchHeartbeat();
        return;
      }
      livenessReason = `watchdog_${cause}`;
      controller.abort(new Error(livenessReason));
    },
    ctx.readWatchdogLimits(),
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
        ctx.liveHandles.trySteer(
          turn.threadId,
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

function commitFencedTurnFailure(params: {
  ctx: DeskRuntimeContext;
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
}): { failureCode: RunFailure | null; receipt: WorkerReceipt | null } {
  const { ctx, turn, roleSpec, prepared } = params;
  if (ctx.isClosed()) return { failureCode: null, receipt: null };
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
  const fenced = ctx.store.fencedTransaction(turnFence, () => {
    const hasBudgetProgress = prepared?.onBeforeSettleInTx({
      outcome: "failed",
      toolExecutions: params.toolExecutions,
      evidence: resolvedEvidence,
    });
    const usedRetries = ctx.store.mailbox.getAutoRetryCount(turn.threadId);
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
        maxRetries: resolveMaxCallbackAutoRetries(ctx.env),
        hasBudgetProgress,
        summaryOverride,
        evidence: resolvedEvidence,
        blockedToolAttempts: params.blockedToolAttempts,
      },
      nowStr,
    );
    ctx.store.failRun(
      turn.threadId,
      turn.runId,
      reduced.failReason,
      params.usage,
      reduced.failureDetail,
    );
    let createdAttentionId: string | null = null;
    if (reduced.receipt && reduced.nextWorkerState) {
      ctx.store.saveWorkerReceipt(turn.threadId, reduced.receipt, reduced.nextWorkerState);
      createdAttentionId = persistAttentionPlanInTx(
        ctx,
        turn.threadId,
        prepared?.topicId ?? null,
        reduced.attentionPlan,
      );
    }
    if (reduced.retryBudget > 0) {
      ctx.store.mailbox.setAutoRetryCount(turn.threadId, usedRetries + 1);
    }
    persistCoalescedParentNoticeInTx(ctx, reduced.parentNotice);
    ctx.store.mailbox.bumpThreadEpoch(turn.threadId);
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
    interpretKernelEffects(ctx, fenced.value.effects);
    return {
      failureCode: fenced.value.failureCode,
      receipt: fenced.value.receipt,
    };
  }
  return { failureCode: null, receipt: null };
}

function commitFencedTurnCompletion(params: {
  ctx: DeskRuntimeContext;
  turn: EngineTurnDescriptor;
  roleSpec: RoleSpec;
  prepared: PreparedRoleTurn;
  translated: TranslatedRoleTurn;
  thinkingText: string | null;
  blockedToolAttempts: readonly DeskBlockedToolAttempt[];
  toolExecutions?: readonly ToolExecutionCapture[] | undefined;
  usage?: RawLlmUsage | undefined;
}): { committed: boolean; checkpointId: string | null } {
  const { ctx, turn, roleSpec, prepared, translated } = params;
  const nowStr = new Date().toISOString();
  const turnFence = resolveTurnFence(turn);
  const fenced = ctx.store.fencedTransaction(turnFence, () => {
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

    ctx.store.completeRun({
      threadId: turn.threadId,
      runId: turn.runId,
      replyText: translated.replyText,
      thinkingText: params.thinkingText,
      usage: params.usage,
    });

    let attentionItemId: string | null = translated.createdAttentionId;
    if (translated.receipt && reduction.nextWorkerState) {
      ctx.store.saveWorkerReceipt(turn.threadId, translated.receipt, reduction.nextWorkerState);
      const fromReceipt = persistAttentionPlanInTx(
        ctx,
        turn.threadId,
        prepared.topicId,
        reduction.attentionPlan,
      );
      if (fromReceipt) attentionItemId = fromReceipt;
    }

    if (reduction.resetAutoRetryCount) {
      ctx.store.mailbox.setAutoRetryCount(turn.threadId, 0);
      if (
        roleSpec.capabilities.emitParentNoticeOnDelegatedEnd &&
        turn.ownerKind !== "human" &&
        translated.receipt?.status === "done"
      ) {
        ctx.store.tasks.setUndeliveredCompletion(turn.threadId, true);
      }
    }

    const settledEpoch = ctx.store.mailbox.bumpThreadEpoch(turn.threadId);
    const finalParentNotice = prepared.resolveParentNoticeInTx({
      settledEpoch,
      attentionItemId,
      translated,
      defaultNotice: reduction.parentNotice,
      nowIso: nowStr,
    });
    persistCoalescedParentNoticeInTx(ctx, finalParentNotice);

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
    interpretKernelEffects(ctx, fenced.value.effects);
    return { committed: true, checkpointId: fenced.value.checkpointId };
  }
  return { committed: false, checkpointId: null };
}

export function createSessionTurnEngine(ctx: DeskRuntimeContext) {
  let drainScheduled = false;

  async function executeTurn(turn: EngineTurnDescriptor): Promise<void> {
    if (ctx.isClosed()) return;
    const roleSpec = resolveRoleSpec(turn.roleKind);
    const controller = new AbortController();
    const monitor = createUniversalTurnMonitor(ctx, turn, roleSpec, controller);
    ctx.liveHandles.register({
      threadId: turn.threadId,
      runId: turn.runId,
      epoch: turn.epoch,
      controller,
      disposeTimer: () => monitor.watchdog.dispose(),
    });

    let prepared: PreparedRoleTurn | null = null;
    let traceSession: TurnTraceSession | null = null;
    let settled = false;
    try {
      prepared = roleSpec.prepareTurnInput(ctx, turn);
      traceSession = createTurnTraceSession(ctx, turn, prepared);
      monitor.watchdog.setIdle("idle_model");

      const execResult = await ctx.driver.executeTurn({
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
        livenessCheck: () => isTurnLive(ctx, resolveTurnFence(turn), controller.signal),
        maxLlmTurns: monitor.maxLlmTurns,
        maxToolCalls: monitor.maxToolCalls,
        onActivity: monitor.onActivity,
        onTextDelta: (delta, meta) => {
          monitor.onFallbackText();
          roleSpec.emitStreamEvent(ctx, "desk.text_delta", {
            threadId: turn.threadId,
            runId: turn.runId,
            delta,
            reset: meta?.reset,
          });
        },
        onThinkingDelta: (delta, meta) => {
          roleSpec.emitStreamEvent(ctx, "desk.thinking_delta", {
            threadId: turn.threadId,
            runId: turn.runId,
            delta,
            reset: meta?.reset,
          });
        },
        onToolActivity: (evt) => {
          monitor.onFallbackTool(evt);
          prepared?.onToolActivityHook?.(evt);
          roleSpec.emitStreamEvent(ctx, "desk.tool_activity", {
            threadId: turn.threadId,
            runId: turn.runId,
            topicId: prepared?.topicId ?? turn.preferredTopicId ?? null,
            ...evt,
          });
        },
        onToolExecution: prepared.onToolExecutionHook,
        setSteerHandler: (handler) =>
          ctx.liveHandles.setSteerHandler(turn.threadId, turn.runId, handler),
        traceCollector: traceSession.collector,
      });
      monitor.watchdog.dispose();

      const livenessReason = monitor.getLivenessReason();
      const failedOrAborted =
        ctx.isClosed() ||
        livenessReason !== null ||
        controller.signal.aborted ||
        execResult.status === "aborted" ||
        execResult.status === "error";
      if (failedOrAborted) {
        const failed = commitFencedTurnFailure({
          ctx,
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

      const translated = roleSpec.translateTurnResult(ctx, turn, prepared, execResult);
      if (translated.staleOrGuardedAbort === "stale_epoch") return;
      if (translated.staleOrGuardedAbort === "guarded_running") {
        ctx.store.fencedTransaction(resolveTurnFence(turn), () => {
          if (roleSpec.capabilities.recordStructuredReceipt) {
            ctx.store.updateWorkerState(turn.threadId, "running");
          }
        });
        return;
      }

      const committed = commitFencedTurnCompletion({
        ctx,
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
      const failed = commitFencedTurnFailure({
        ctx,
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
      ctx.liveHandles.release(turn.threadId, turn.runId);
      // Committed plans own the drain or follow-up. Only unsettled exits need a fallback.
      if (!settled && !ctx.isClosed() && roleSpec.capabilities.drainOwnMailboxAfterTurn) {
        drainMailbox(turn.threadId);
      }
    }
  }

  function tryClaimQueuedHumanTurn(targetThreadId: string): EngineTurnDescriptor | null {
    return ctx.store.transaction(() => {
      if (ctx.isClosed() || ctx.store.getActiveRunId(targetThreadId)) return null;
      const nextHuman = ctx.store.mailbox.shiftHumanTurn(targetThreadId);
      const roleKind = nextHuman ? resolveOpaqueThreadRole(ctx.store, targetThreadId) : null;
      if (!nextHuman || !roleKind) return null;
      if (resolveRoleSpec(roleKind).capabilities.recordStructuredReceipt) {
        ctx.store.updateWorkerState(targetThreadId, "running");
        ctx.store.tasks.touchHeartbeat(targetThreadId);
      }
      const fence = ctx.store.mailbox.bumpAndMintFence(targetThreadId);
      const started = ctx.store.startRun({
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
    return ctx.store.transaction(() => {
      if (ctx.isClosed() || !ctx.store.mailbox.hasWakeParentNotices()) return null;
      const allNotices = ctx.store.mailbox.listParentNotices().map((item) => ({
        item,
        resolvedTarget: ctx.store.sessions.resolveLiveTargetSessionId(item.update.targetSessionId),
      }));
      const isEligible = (n: (typeof allNotices)[number]) =>
        n.item.wake && isNoticeTargetClaimable(ctx.store, n.resolvedTarget);
      const wakeCandidate =
        (preferredTargetId
          ? allNotices.find((n) => n.resolvedTarget === preferredTargetId && isEligible(n))
          : undefined) ?? allNotices.find(isEligible);
      if (!wakeCandidate) return null;

      const claimTarget = wakeCandidate.resolvedTarget;
      const roleKind = resolveOpaqueThreadRole(ctx.store, claimTarget);
      if (!roleKind) return null;
      if (resolveRoleSpec(roleKind).capabilities.recordStructuredReceipt) {
        ctx.store.updateWorkerState(claimTarget, "running");
        ctx.store.tasks.touchHeartbeat(claimTarget);
      }

      const claimed = allNotices.filter((n) => n.resolvedTarget === claimTarget).map((n) => n.item);
      for (const notice of claimed) {
        ctx.store.mailbox.markParentNoticeClaimed(notice.id);
        if (notice.update.workerSessionId) {
          ctx.store.tasks.setUndeliveredCompletion(notice.update.workerSessionId, false);
        }
      }
      const updates = claimed.map((n) => n.update);
      const fence = ctx.store.mailbox.bumpAndMintFence(claimTarget);
      const started = ctx.store.startRun({
        threadId: claimTarget,
        submissionId: `notice-${randomUUID()}`,
        userText: ctx.driver.formatDeskUpdates(updates),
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
    ctx.emitUpdate("message_committed", {
      threadId: turn.threadId,
      topicId: turn.preferredTopicId ?? null,
    });
    resolveRoleSpec(turn.roleKind).emitStreamEvent(ctx, "desk.run_started", {
      threadId: turn.threadId,
      runId: turn.runId,
      topicId: turn.preferredTopicId ?? null,
    });
    setImmediate(() => ctx.runGuarded("engine_turn", () => executeTurn(turn)));
  }

  function drainMailbox(targetThreadId?: string): void {
    if (ctx.isClosed()) return;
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
      if (ctx.isClosed()) return;
      const noticeTurn = tryClaimParentNoticeTurn(targetThreadId);
      if (noticeTurn) launchTurnWithEvents(noticeTurn);
    });
  }

  async function spawnDelegatedTurn(
    threadId: string,
    task: string,
    ownerKind: RunOwnerKind = "system",
    options?: {
      readonly empiricalFollowUpAttempt?: number | undefined;
      readonly carriedChangedFiles?: readonly string[] | undefined;
      readonly carriedCheckpointId?: string | null | undefined;
    },
  ): Promise<void> {
    if (ctx.isClosed()) return;
    const claimed = ctx.store.transaction(() => {
      const roleKind = resolveOpaqueThreadRole(ctx.store, threadId);
      if (!roleKind || ctx.store.getActiveRunId(threadId)) return null;
      let topicId: string | null = null;
      if (resolveRoleSpec(roleKind).capabilities.recordStructuredReceipt) {
        const current = ctx.store.getWorkerSession(threadId);
        if (current?.workerState !== "running") return null;
        topicId = current.topicId;
      }
      const fence = ctx.store.mailbox.bumpAndMintFence(threadId);
      const started = ctx.store.startRun({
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
    resolveRoleSpec(claimed.roleKind).emitStreamEvent(ctx, "desk.run_started", {
      threadId: claimed.threadId,
      runId: claimed.runId,
      topicId: claimed.preferredTopicId ?? null,
    });
    await executeTurn(claimed);
  }

  async function sendMessage(
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | { status: 200; data: DeskSendMessageResponse }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "submission_conflict" }
  > {
    const res = mailboxDeliverSignal(ctx, threadId, body.text, "human", {
      submissionId: body.submissionId,
      ...(body.topicId ? { topicId: body.topicId } : {}),
      ...(body.mode ? { mode: body.mode } : {}),
      onAdmittedHumanTurn: (admitted) => {
        const topicId = admitted.topic?.id ?? body.topicId ?? null;
        ctx.emitUpdate("message_committed", {
          threadId,
          ...(admitted.topic ? { topicId: admitted.topic.id, workerSessionId: threadId } : {}),
        });
        resolveRoleSpec(admitted.roleKind).emitStreamEvent(ctx, "desk.run_started", {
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
          inputText: body.text,
          inputMessageId: admitted.inputMessage.id,
          ...(topicId ? { preferredTopicId: topicId } : {}),
        };
        setImmediate(() => ctx.runGuarded("foreground_turn", () => executeTurn(descriptor)));
      },
    });
    if (!res.ok) {
      if (res.status === 404) return { status: 404, code: "thread_not_found" };
      if (res.code === "submission_conflict") return { status: 409, code: res.code };
      return { status: 409, code: "thread_busy" };
    }
    return { status: 200, data: res.response };
  }

  return {
    executeTurn,
    drainMailbox,
    spawnDelegatedTurn,
    sendMessage,
    deliverSignal: (
      threadId: string,
      text: string,
      source: Parameters<typeof mailboxDeliverSignal>[3],
      signalOpts?: DeliverSignalOptions,
    ): DeliverSignalResult => mailboxDeliverSignal(ctx, threadId, text, source, signalOpts),
  };
}

export type SessionTurnEngine = ReturnType<typeof createSessionTurnEngine>;
