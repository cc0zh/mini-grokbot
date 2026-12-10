import { randomUUID } from "node:crypto";
import {
  type BotMessage,
  type DeskBlockedToolAttempt,
  type DeskToolActivityEvent,
  type SessionActivityEvent,
  type Topic,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import {
  DispatchPolicy,
  FailurePolicy,
  type LivenessEvent,
  LivenessPolicy,
  type LivenessState,
} from "../governance/execution-policies.js";
import {
  listRecentCheckpointSummariesForRelay,
  snapshotBaselineBlobs,
} from "../state/checkpoints.js";
import {
  bumpThreadEpoch,
  getAutoRetryCount,
  getThreadEpoch,
  isThreadEpochCurrent,
  setAutoRetryCount,
} from "../state/runtime-state.js";
import {
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
} from "../state/standalone-sessions.js";
import {
  adjustTaskActiveExecCount,
  getTaskMeta,
  isMessageExcludedByRewind,
  setTaskUndeliveredCompletion,
  touchTaskHeartbeat,
  updateTaskMeta,
  validateTaskStage,
} from "../state/task-meta.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import {
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
  MAX_CALLBACK_AUTO_RETRIES,
  parsePositiveIntEnv,
} from "./desk-types.js";
import {
  readAgentMemoryOp,
  recallMemoryForPrompt,
  resolveMemoryTargetTopicId,
  searchAgentMemoryOp,
  upsertAgentMemoryOp,
} from "./memory-operations.js";
import { RunWatchdog, type TimeoutCause } from "./run-watchdog.js";
import {
  commitPreparedTaskCompletionInTx,
  emitPostCompletionUpdates,
  enqueueWorkerCompletionUpdate,
  finalizeWorkerFailure,
  formatLivenessAbortSummary,
  prepareTaskCompletionCheckpoint,
  sanitizeReceiptField,
} from "./session-checkpoint.js";
import { applySessionCompactionRoll } from "./session-handoff.js";

const MAX_WORKER_UPSERTS_PER_RUN = 2;

export interface WorkerTurnOutcome {
  assistantMessage: BotMessage | null;
  updatedWorker: WorkerSession;
  receipt: WorkerReceipt;
  replyText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  decisionOptions?: string[];
  escalated?: boolean;
  createdMemoryIds: string[];
  ranProjectScript?: boolean;
  staleEpoch?: boolean;
}

export interface WorkerTurnRequest {
  worker: WorkerSession;
  topic: Topic;
  runId: string;
  task: string;
  signal: AbortSignal;
  isHumanTurn: boolean;
  expectedEpoch?: number;
  deferCommit?: boolean;
  onActivity?: (evt: SessionActivityEvent) => void;
  onProgress?: (cause: "model" | "text" | "tool") => void;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (evt: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
}

export async function executeWorkerTurnWithSlots(
  ctx: DeskRuntimeContext,
  req: WorkerTurnRequest,
): Promise<WorkerTurnOutcome> {
  const { worker, topic, runId, task, signal, isHumanTurn, expectedEpoch } = req;
  const effectiveExpectedEpoch =
    expectedEpoch ?? ctx.store.transaction(() => getThreadEpoch(ctx.db, worker.id), "BEGIN");
  const { workerHistory, handoffSummary, recentCheckpoints, recalled } = ctx.store.transaction(
    () => {
      const taskMeta = getTaskMeta(ctx.db, worker.id);
      const rawMsgs = listMessagesSinceHandoffBoundary(ctx.db, worker.id).filter(
        (m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups),
      );
      const last = rawMsgs.at(-1);
      const trimmedHistory =
        last && last.author === "user" && last.text === task ? rawMsgs.slice(0, -1) : rawMsgs;
      const handoff = getThreadHandoffContext(ctx.db, worker.id);
      return {
        workerHistory: trimmedHistory,
        handoffSummary: handoff.handoffSummary,
        recentCheckpoints: listRecentCheckpointSummariesForRelay(ctx.db, topic.id, 5),
        recalled: recallMemoryForPrompt(ctx, topic.id),
      };
    },
    "BEGIN",
  );

  const createdMemoryIds: string[] = [];
  const observedScripts: string[] = [];
  const wrappedOnToolActivity = (evt: DeskToolActivityEvent) => {
    if (evt.phase === "finished" && evt.toolName === "run_project_script") {
      observedScripts.push(`${evt.detail || "script"}: ${evt.isError ? "failed" : "ok"}`);
    }
    req.onToolActivity?.(evt);
  };

  const turnOut = await ctx.runner.runWorkerTurn({
    runId,
    threadId: worker.id,
    topic,
    worker,
    inputText: task,
    history: workerHistory,
    handoffSummary,
    hardRules: recalled.hardRules,
    ...(recalled.memoryIndex.length > 0 ? { memoryIndex: recalled.memoryIndex } : {}),
    ...(recentCheckpoints.length > 0 ? { recentCheckpoints } : {}),
    signal,
    isHumanTurn,
    ...(req.onActivity ? { onActivity: req.onActivity } : {}),
    ...(req.onProgress ? { onProgress: req.onProgress } : {}),
    ...(req.onTextDelta ? { onTextDelta: req.onTextDelta } : {}),
    onToolActivity: wrappedOnToolActivity,
    ...(req.setSteerHandler ? { setSteerHandler: req.setSteerHandler } : {}),
    updateTaskProgress: (patch) => {
      if (patch.stage !== undefined) {
        const stageCheck = validateTaskStage(topic.stages, patch.stage);
        if (!stageCheck.ok) return stageCheck;
      }
      const updated = ctx.store.transaction(() => {
        if (!isThreadEpochCurrent(ctx.db, worker.id, effectiveExpectedEpoch)) {
          return null;
        }
        return updateTaskMeta(ctx.db, topic.stages, worker.id, patch);
      });
      if (updated) {
        ctx.emitUpdate("worker_updated", {
          topicId: topic.id,
          threadId: worker.id,
          workerSessionId: worker.id,
        });
      }
      return updated ? { ok: true, taskMeta: updated } : { ok: false, code: "task_not_found" };
    },
    onExecStart: () => {
      ctx.store.transaction(() => {
        adjustTaskActiveExecCount(ctx.db, worker.id, 1);
        ctx.store.adjustRunActiveExecCount(worker.id, runId, 1);
      });
    },
    onExecEnd: () => {
      ctx.store.transaction(() => {
        adjustTaskActiveExecCount(ctx.db, worker.id, -1);
        ctx.store.adjustRunActiveExecCount(worker.id, runId, -1);
      });
    },
    memorySearch: (args) =>
      searchAgentMemoryOp(ctx, { ...args, actorRole: "worker", actorTopicId: worker.topicId }),
    memoryRead: (args) => readAgentMemoryOp(ctx, { id: args.id, actorTopicId: worker.topicId }),
    memoryUpsert: (args) => {
      if (createdMemoryIds.length >= MAX_WORKER_UPSERTS_PER_RUN) {
        return { ok: false, code: "memory_upsert_limit_reached" };
      }
      const cur = ctx.store.transaction(
        () => isThreadEpochCurrent(ctx.db, worker.id, effectiveExpectedEpoch),
        "BEGIN",
      );
      if (!cur) return { ok: false, code: "stale_epoch" };
      const res = upsertAgentMemoryOp(ctx, {
        ...args,
        actorRole: "worker",
        actorTopicId: worker.topicId,
      });
      if (res.ok) createdMemoryIds.push(res.item.id);
      return res;
    },
    escalateToSecretary: (args) => {
      const created = ctx.store.transaction(() =>
        ctx.store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: worker.topicId,
          workerSessionId: worker.id,
          payload: {
            kind: "cross_topic_escalation",
            reason: args.reason,
            ...(args.targetTopicHint ? { targetTopicHint: args.targetTopicHint } : {}),
            ...(args.suggestedAction ? { suggestedAction: args.suggestedAction } : {}),
            summary: args.reason,
            needs_user_input: args.suggestedAction ?? args.reason,
          },
        }),
      );
      ctx.emitUpdate("attention_updated", {
        topicId: worker.topicId,
        workerSessionId: worker.id,
        attentionItemId: created.id,
      });
      return { accepted: true, attentionItemId: created.id };
    },
    resolveTargetTopicId: (toolName, args) => {
      if (!args || typeof args !== "object") return undefined;
      const record = args as Record<string, unknown>;
      if (toolName === "memory_read" && typeof record.id === "string" && record.id.length > 0) {
        return resolveMemoryTargetTopicId(ctx, record.id);
      }
      if (typeof record.topicId === "string" && record.topicId.length > 0) return record.topicId;
      if (typeof record.topic_id === "string" && record.topic_id.length > 0) {
        return record.topic_id;
      }
      return undefined;
    },
  });

  const fallbackVerification =
    !turnOut.receipt.verification && observedScripts.length > 0
      ? sanitizeReceiptField(observedScripts.slice(-4).join("; "))
      : undefined;
  const finalReceipt = workerReceiptSchema.parse({
    ...turnOut.receipt,
    ...(fallbackVerification ? { verification: fallbackVerification } : {}),
  });
  const baseOutcome = {
    receipt: finalReceipt,
    replyText: turnOut.replyText,
    blockedToolAttempts: turnOut.blockedToolAttempts,
    createdMemoryIds,
    ranProjectScript: observedScripts.length > 0,
  };

  if (req.deferCommit) {
    return {
      ...baseOutcome,
      assistantMessage: null,
      updatedWorker: worker,
      ...(turnOut.decisionOptions ? { decisionOptions: turnOut.decisionOptions } : {}),
      ...(turnOut.escalated ? { escalated: true } : {}),
    };
  }

  const commitOp = () => {
    const latestWorker = ctx.store.getWorkerSession(worker.id) ?? worker;
    const assistantMessage = ctx.store.completeDeskRun({
      threadId: worker.id,
      runId,
      botId: DESK_WORKER_BOT_ID,
      replyText: turnOut.replyText,
    });
    const savedWorker =
      ctx.store.saveWorkerReceipt(worker.id, finalReceipt, latestWorker.workerState) ??
      latestWorker;
    return {
      ...baseOutcome,
      assistantMessage,
      updatedWorker: savedWorker,
      ...(turnOut.decisionOptions ? { decisionOptions: turnOut.decisionOptions } : {}),
      ...(turnOut.escalated ? { escalated: true } : {}),
    } satisfies WorkerTurnOutcome;
  };

  const fenced = ctx.store.fencedTransaction(worker.id, effectiveExpectedEpoch, commitOp);
  return fenced.committed
    ? fenced.value
    : { ...baseOutcome, staleEpoch: true, assistantMessage: null, updatedWorker: worker };
}

function createWorkerLivenessTracker(
  ctx: DeskRuntimeContext,
  workerId: string,
  runId: string,
  controller: AbortController,
  watchdog: RunWatchdog,
  initialState: LivenessState,
) {
  let livenessState = initialState;
  let timedOutCause: TimeoutCause | null = null;
  let livenessAbortReason: string | null = null;
  let sawActivityEvent = false;
  const apply = (evt: Omit<LivenessEvent, "nowMs"> & { nowMs?: number }) => {
    const cause = evt.cause ?? "model";
    watchdog.setIdle(
      cause === "text" ? "idle_text" : cause === "tool" ? "idle_tool" : "idle_model",
    );
    const reduced = LivenessPolicy.reduce(livenessState, {
      ...evt,
      nowMs: evt.nowMs ?? performance.now(),
    });
    livenessState = reduced.state;
    if (
      reduced.decision !== "continue" &&
      reduced.decision.action === "abort" &&
      !controller.signal.aborted
    ) {
      timedOutCause = "run_hard";
      livenessAbortReason = reduced.decision.reason;
      controller.abort(new Error(reduced.decision.reason));
    }
    if (!ctx.isClosed()) {
      ctx.store.transaction(() => {
        touchTaskHeartbeat(ctx.db, workerId);
        ctx.store.touchRunHeartbeat(runId);
      });
    }
  };
  return {
    getTimedOutCause: () => timedOutCause,
    getLivenessAbortReason: () => livenessAbortReason,
    onActivitySignal: (evt: SessionActivityEvent) => {
      sawActivityEvent = true;
      apply({
        type: evt.kind,
        cause: evt.cause,
        ...(evt.toolName ? { toolName: evt.toolName } : {}),
      });
    },
    onFallbackProgress: (cause: "model" | "text" | "tool") => {
      if (sawActivityEvent) return;
      const type =
        cause === "text"
          ? "text_delta"
          : cause === "tool"
            ? "tool_execution_update"
            : "thinking_delta";
      apply({ type, cause });
    },
  };
}

function handleWorkerLifecycleCatch(params: {
  ctx: DeskRuntimeContext;
  workerId: string;
  error: unknown;
  aborted: boolean;
  livenessAbortReason: string | null;
  timedOutCause: TimeoutCause | null;
  baseFailure: {
    worker: WorkerSession;
    topic: Topic;
    runId: string;
    epoch: number;
    task: string;
    isHumanTurn: boolean;
    enqueuesWorkerCallback: boolean;
  };
}): void {
  const { ctx, workerId, error, aborted, livenessAbortReason, timedOutCause, baseFailure } = params;
  if (ctx.isClosed()) return;
  if (livenessAbortReason) {
    finalizeWorkerFailure(ctx, {
      ...baseFailure,
      failReason: "timeout",
      summary: formatLivenessAbortSummary(livenessAbortReason),
      blocker: livenessAbortReason,
      retryBudget: 0,
      blockedToolAttempts: [],
    });
    return;
  }
  if (timedOutCause || aborted) return;
  const rawMessage = error instanceof Error ? error.message.trim() : "background_worker_error";
  const usedRetries = ctx.store.transaction(() => getAutoRetryCount(ctx.db, workerId), "BEGIN");
  const classified = FailurePolicy.classify(
    rawMessage,
    null,
    null,
    usedRetries,
    MAX_CALLBACK_AUTO_RETRIES,
  );
  const summary =
    classified.failReason === "context_overflow"
      ? "任务上下文超出模型长度上限，请压缩或新开会话后重试。"
      : classified.isRetryable
        ? `后台任务遇到临时异常（${rawMessage.slice(0, 120)}），可收窄范围重试。`
        : "后台执行异常中断，请检查或直接发消息继续。";
  finalizeWorkerFailure(ctx, {
    ...baseFailure,
    failReason: classified.failReason === "timeout" ? "timeout" : "internal_error",
    summary,
    blocker: classified.blocker,
    retryBudget: classified.retryBudget,
    blockedToolAttempts: [],
  });
}

export async function runWorkerLifecycleTurn(
  ctx: DeskRuntimeContext,
  params: {
    worker: WorkerSession;
    topic: Topic;
    runId: string;
    epoch: number;
    task: string;
    isHumanTurn: boolean;
    controller: AbortController;
    watchdog: RunWatchdog;
    livenessState: LivenessState;
    setSteerHandler: (handler: ((text: string) => boolean) | undefined) => void;
  },
): Promise<{ finished: boolean; blockedToolAttempts: DeskBlockedToolAttempt[] }> {
  const { worker, topic, runId, epoch, task, isHumanTurn, controller, watchdog } = params;
  const workerId = worker.id;
  const profile = DispatchPolicy.resolveRoleProfile("worker", { isHumanTurn });
  const tracker = createWorkerLivenessTracker(
    ctx,
    workerId,
    runId,
    controller,
    watchdog,
    params.livenessState,
  );
  const onActivitySignal = tracker.onActivitySignal;
  const onFallbackProgress = tracker.onFallbackProgress;

  const baseFailure = {
    worker,
    topic,
    runId,
    epoch,
    task,
    isHumanTurn,
    enqueuesWorkerCallback: profile.enqueuesWorkerCallback,
  };

  try {
    const baselineManifest = snapshotBaselineBlobs(topic.workspacePath);
    ctx.store.transaction(() => {
      touchTaskHeartbeat(ctx.db, workerId);
      ctx.store.touchRunHeartbeat(runId);
    });
    watchdog.setIdle("idle_model");

    const outcome = await executeWorkerTurnWithSlots(ctx, {
      worker,
      topic,
      runId,
      task,
      signal: controller.signal,
      isHumanTurn,
      expectedEpoch: epoch,
      deferCommit: true,
      onActivity: onActivitySignal,
      onProgress: onFallbackProgress,
      onTextDelta: (delta) =>
        ctx.emitStreamEvent("desk.text_delta", {
          threadId: workerId,
          runId,
          role: "worker",
          delta,
        }),
      onToolActivity: (evt) =>
        ctx.emitStreamEvent("desk.tool_activity", {
          threadId: workerId,
          runId,
          role: "worker",
          topicId: topic.id,
          ...evt,
        }),
      setSteerHandler: params.setSteerHandler,
    });
    const livenessAbortReason = tracker.getLivenessAbortReason();
    if (
      livenessAbortReason ||
      tracker.getTimedOutCause() ||
      controller.signal.aborted ||
      outcome.staleEpoch
    ) {
      watchdog.dispose();
      if (livenessAbortReason && !ctx.isClosed()) {
        finalizeWorkerFailure(ctx, {
          ...baseFailure,
          failReason: "timeout",
          summary: formatLivenessAbortSummary(livenessAbortReason),
          blocker: livenessAbortReason,
          retryBudget: 0,
          blockedToolAttempts: outcome.blockedToolAttempts,
        });
      }
      return { finished: false, blockedToolAttempts: outcome.blockedToolAttempts };
    }
    watchdog.dispose();

    // Transaction Boundary Rule 1: diff & copy CAS blobs BEFORE sync tx
    const prepared = prepareTaskCompletionCheckpoint(ctx, {
      worker: outcome.updatedWorker,
      topic,
      baselineManifest,
      receipt: outcome.receipt,
      task,
      replyText: outcome.replyText,
      memoryIds: outcome.createdMemoryIds,
      expectedEpoch: epoch,
      markDone: outcome.receipt.status === "done",
      ...(outcome.ranProjectScript ? { ranProjectScript: true } : {}),
    });
    if (prepared.staleEpoch) {
      return { finished: false, blockedToolAttempts: outcome.blockedToolAttempts };
    }
    if (prepared.guardedRunning) {
      ctx.store.fencedTransaction(workerId, epoch, () =>
        ctx.store.updateWorkerState(workerId, "running"),
      );
      return { finished: false, blockedToolAttempts: outcome.blockedToolAttempts };
    }

    const finalReceipt = prepared.enrichedReceipt;
    const emitAttn = isHumanTurn ? finalReceipt.status === "waiting_user" : !outcome.escalated;

    // Single atomic sync tx: checkpoint + bind memories + TaskMeta + completeDeskRun + receipt/done + bump run_epoch
    const receiptFenced = ctx.store.fencedTransaction(workerId, epoch, () => {
      const cpCommitted = commitPreparedTaskCompletionInTx(ctx, {
        workerId,
        topic,
        prepared,
        memoryIds: outcome.createdMemoryIds,
        expectedEpoch: epoch,
      });
      ctx.store.completeDeskRun({
        threadId: workerId,
        runId,
        botId: DESK_WORKER_BOT_ID,
        replyText: outcome.replyText,
      });
      const recorded = recordWorkerReceipt(ctx.store, workerId, finalReceipt, {
        emitAttention: emitAttn,
        extraPayload: {
          originalTask: task,
          ...(outcome.decisionOptions?.length ? { options: outcome.decisionOptions } : {}),
        },
      });
      if (finalReceipt.status === "done" || finalReceipt.status === "waiting_user") {
        setAutoRetryCount(ctx.db, workerId, 0);
        if (!isHumanTurn && finalReceipt.status === "done") {
          setTaskUndeliveredCompletion(ctx.db, workerId, true);
        }
      }
      const nextEpoch = bumpThreadEpoch(ctx.db, workerId);
      return { recorded, cpCommitted, nextEpoch };
    });
    if (!receiptFenced.committed) {
      return { finished: false, blockedToolAttempts: outcome.blockedToolAttempts };
    }

    const { recorded, cpCommitted, nextEpoch } = receiptFenced.value;
    const completedCheckpointId = cpCommitted.checkpoint?.id ?? null;
    emitPostCompletionUpdates(ctx, {
      topicId: topic.id,
      workerId,
      checkpoint: cpCommitted.checkpoint,
      needsMirrorSync: cpCommitted.needsMirrorSync,
    });

    if (profile.enqueuesWorkerCallback) {
      enqueueWorkerCompletionUpdate(ctx, {
        worker,
        topic,
        receipt: finalReceipt,
        task,
        completedCheckpointId,
        ...(outcome.decisionOptions ? { decisionOptions: outcome.decisionOptions } : {}),
      });
    }

    applySessionCompactionRoll(ctx, workerId, "worker", nextEpoch);

    const sseStatus =
      finalReceipt.status === "waiting_user"
        ? "waiting_user"
        : finalReceipt.status === "stalled"
          ? "stalled"
          : finalReceipt.status === "error"
            ? "error"
            : "completed";
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: workerId,
      runId,
      role: "worker",
      topicId: topic.id,
      status: sseStatus,
      blockedToolAttempts: outcome.blockedToolAttempts,
    });
    ctx.emitUpdate("worker_updated", {
      topicId: topic.id,
      threadId: workerId,
      workerSessionId: workerId,
      attentionItemId: recorded?.attentionItem?.id ?? null,
    });
    return { finished: true, blockedToolAttempts: outcome.blockedToolAttempts };
  } catch (error) {
    watchdog.dispose();
    handleWorkerLifecycleCatch({
      ctx,
      workerId,
      error,
      aborted: controller.signal.aborted,
      livenessAbortReason: tracker.getLivenessAbortReason(),
      timedOutCause: tracker.getTimedOutCause(),
      baseFailure,
    });
    return { finished: false, blockedToolAttempts: [] };
  }
}

export async function runWorkerInBackgroundWithSlots(
  ctx: DeskRuntimeContext,
  workerSessionId: string,
  task: string,
): Promise<void> {
  if (ctx.isClosed()) return;
  const setup = ctx.store.transaction(() => {
    ctx.ensureSystemBots();
    const worker = ctx.store.getWorkerSession(workerSessionId);
    if (worker?.workerState !== "running") return null;
    const topic = ctx.store.getTopic(worker.topicId);
    if (!topic) return null;
    if (ctx.store.getActiveRunId(worker.id)) return null;
    const epoch = bumpThreadEpoch(ctx.db, worker.id);
    const started = ctx.store.startDeskRun({
      threadId: worker.id,
      botId: DESK_WORKER_BOT_ID,
      submissionId: `bg-${randomUUID()}`,
      userText: task,
      reuseLatestUserMessage: true,
    });
    return { worker, topic, runId: started.runId, epoch };
  });
  if (!setup) return;

  const controller = new AbortController();
  const livenessState = LivenessPolicy.createState({
    threadId: workerSessionId,
    sessionKind: "worker",
    nowMs: performance.now(),
    limits: {
      ...ctx.readWatchdogLimits(),
      maxLlmTurns: parsePositiveIntEnv(ctx.env.DESK_MAX_LLM_TURNS) ?? 48,
      maxToolCalls: parsePositiveIntEnv(ctx.env.DESK_MAX_TOOL_CALLS) ?? 96,
    },
  });
  const watchdog = new RunWatchdog(
    livenessState.startedAtMs,
    livenessState.chainStartedAtMs,
    (cause) => {
      if (ctx.isClosed() || controller.signal.aborted) return;
      const activeInfo = ctx.store.transaction(
        () => ctx.store.getActiveRunInfo(workerSessionId),
        "BEGIN",
      );
      if ((activeInfo?.activeExecCount ?? 0) > 0 && cause === "idle_tool") {
        watchdog.setIdle("idle_tool");
        return;
      }
      if (activeInfo?.ownerKind === "human") return;
      controller.abort(new Error(`watchdog_timeout:${cause}`));
      const causeLabel =
        cause === "run_hard" || cause === "chain_hard" ? "执行总时长" : "无进展停滞";
      const summary = `后台任务因${causeLabel}超时已自动中止，建议重新派发或直接接管。`;
      const blocker = `watchdog_${cause}`;
      const fenced = ctx.store.fencedTransaction(workerSessionId, setup.epoch, () => {
        const latest = ctx.store.getWorkerSession(workerSessionId);
        if (!latest) return null;
        bumpThreadEpoch(ctx.db, workerSessionId);
        ctx.store.failDeskRun(workerSessionId, setup.runId, "timeout");
        return recordWorkerReceipt(
          ctx.store,
          workerSessionId,
          { status: "stalled", summary, blocker },
          { emitAttention: true, extraPayload: { timeoutCause: cause, originalTask: task } },
        );
      });
      if (!fenced.committed || !fenced.value) return;
      ctx.enqueueDeskUpdate(`worker:${workerSessionId}`, {
        kind: "worker_stalled",
        wakeSecretary: true,
        topicId: setup.topic.id,
        topicTitle: setup.topic.title,
        workerSessionId,
        workerName: setup.worker.name,
        summary,
        blocker,
        retryBudget: 0,
        originalTask: task,
        timestamp: new Date().toISOString(),
      });
      ctx.emitStreamEvent("desk.run_finished", {
        threadId: workerSessionId,
        runId: setup.runId,
        role: "worker",
        topicId: setup.topic.id,
        status: "stalled",
        blockedToolAttempts: [],
      });
      ctx.emitUpdate("attention_updated", {
        topicId: setup.topic.id,
        threadId: workerSessionId,
        workerSessionId,
        attentionItemId: fenced.value.attentionItem?.id ?? null,
      });
    },
    ctx.readWatchdogLimits(),
  );
  ctx.liveHandles.register({
    threadId: workerSessionId,
    runId: setup.runId,
    epoch: setup.epoch,
    controller,
    disposeTimer: () => watchdog.dispose(),
  });
  ctx.emitStreamEvent("desk.run_started", {
    threadId: workerSessionId,
    runId: setup.runId,
    role: "worker",
    topicId: setup.topic.id,
  });
  try {
    await runWorkerLifecycleTurn(ctx, {
      worker: setup.worker,
      topic: setup.topic,
      runId: setup.runId,
      epoch: setup.epoch,
      task,
      isHumanTurn: false,
      controller,
      watchdog,
      livenessState,
      setSteerHandler: (handler) =>
        ctx.liveHandles.setSteerHandler(workerSessionId, setup.runId, handler),
    });
  } finally {
    watchdog.dispose();
    ctx.liveHandles.release(workerSessionId, setup.runId);
  }
}
