import { randomUUID } from "node:crypto";
import type { DeskSendMessageResponse, UserMessage, WorkerReceipt } from "../contracts/index.js";
import {
  bumpThreadEpoch,
  clearPendingUpdates,
  deletePendingUpdate,
  getAutoRetryCount,
  getTopicFocusLease,
  hasPendingUpdate,
  hasWakePendingUpdates,
  listPendingUpdates,
  setAutoRetryCount,
  upsertPendingUpdate,
} from "../state/runtime-state.js";
import {
  getStandaloneSessionRow,
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
  resolveLiveTargetSessionId,
} from "../state/standalone-sessions.js";
import { setTaskUndeliveredCompletion } from "../state/task-meta.js";
import {
  dispatchWorker,
  getWorkerReceipt,
  listTopicsSummary,
  stopWorkerOp,
} from "./desk-actions.js";
import {
  DESK_SECRETARY_BOT_ID,
  type DeskQueuedUpdate,
  type DeskRuntimeContext,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  parsePositiveIntEnv,
} from "./desk-types.js";
import { searchAgentMemoryOp, upsertAgentMemoryOp } from "./memory-operations.js";
import { RunWatchdog } from "./run-watchdog.js";
import { manageSchedule } from "./schedule-runner.js";
import { deliverSignal as mailboxDeliverSignal } from "./session-mailbox.js";
import {
  applySessionCompactionRoll,
  type LivenessPolicyEvent,
  type SessionSlots,
} from "./session-slots.js";

export interface SecretaryRunRequest {
  threadId?: string;
  sessionKind?: "secretary" | "standalone";
  runId: string;
  epoch?: number;
  inputMessage: UserMessage;
  inputText: string;
  isCallbackTurn?: boolean;
  allowCallbackDispatch?: boolean;
  preferredTopicId?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (evt: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
}

function formatReceiptOneLiner(receipt: WorkerReceipt | null): string | null {
  if (!receipt) return null;
  const parts = [receipt.summary.replace(/\s+/g, " ").trim()];
  if (receipt.changedFiles && receipt.changedFiles.length > 0) {
    const shown = receipt.changedFiles.slice(0, 8).join(", ");
    const suffix = receipt.changedFiles.length > 8 ? ` 等${receipt.changedFiles.length}个` : "";
    parts.push(`变更文件：${shown}${suffix}`);
  }
  if (receipt.verification) parts.push(`验证结果：${receipt.verification}`);
  if (receipt.unverified) parts.push(`未验证项：${receipt.unverified}`);
  return parts.join(" | ");
}

export function buildSituationSnapshotWithContext(ctx: DeskRuntimeContext): DeskSituationSnapshot {
  return ctx.store.transaction(() => {
    const topics = ctx.store.listTopics().filter((t) => !t.archivedAt);
    const openItems = ctx.store.listAttentionItems({ status: "open" });
    return {
      openAttentionCount: openItems.length,
      topics: topics.map((topic) => {
        const workers = ctx.store.listWorkerSessions(topic.id);
        return {
          topicId: topic.id,
          title: topic.title,
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            state: w.workerState,
            latestReceiptOneLiner: formatReceiptOneLiner(w.lastReceipt),
          })),
        };
      }),
    };
  }, "BEGIN");
}

export async function runSecretaryTurnWithSlots(
  ctx: DeskRuntimeContext,
  slots: SessionSlots,
  req: SecretaryRunRequest,
): Promise<DeskSendMessageResponse> {
  const threadId = req.threadId ?? "secretary";
  const sessionKind = req.sessionKind ?? "secretary";
  const localController = new AbortController();
  const signal = req.signal
    ? AbortSignal.any([req.signal, localController.signal])
    : localController.signal;
  const epoch = req.epoch ?? ctx.store.transaction(() => bumpThreadEpoch(ctx.db, threadId));
  let livenessAbortReason: string | null = null;
  let sawActivityEvent = false;
  const livenessState = slots.liveness.createState({
    threadId,
    sessionKind,
    limits: {
      maxLlmTurns: parsePositiveIntEnv(ctx.env.DESK_MAX_LLM_TURNS) ?? 32,
      maxToolCalls: parsePositiveIntEnv(ctx.env.DESK_MAX_TOOL_CALLS) ?? 64,
    },
  });
  const watchdog = new RunWatchdog(
    livenessState.startedAtMs,
    livenessState.chainStartedAtMs,
    (cause) => {
      if (!ctx.isClosed() && !signal.aborted) {
        livenessAbortReason = `watchdog_${cause}`;
        localController.abort(new Error(livenessAbortReason));
      }
    },
  );
  const applyLivenessActivity = (evt: LivenessPolicyEvent) => {
    const cause = evt.cause ?? "model";
    watchdog.setIdle(
      cause === "text" ? "idle_text" : cause === "tool" ? "idle_tool" : "idle_model",
    );
    const decision = slots.liveness.onActivity(livenessState, evt);
    if (decision !== "continue" && decision.action === "abort" && !signal.aborted) {
      livenessAbortReason = decision.reason;
      localController.abort(new Error(decision.reason));
    }
  };

  try {
    const topics = listTopicsSummary(ctx.store);
    const { history, handoffSummary, hardRules, actorTopicId } = ctx.store.transaction(() => {
      const msgs = listMessagesSinceHandoffBoundary(ctx.db, threadId).filter(
        (msg) => msg.id !== req.inputMessage.id,
      );
      const handoff = getThreadHandoffContext(ctx.db, threadId);
      const standalone =
        threadId === "secretary" ? null : getStandaloneSessionRow(ctx.db, threadId);
      const boundTopicId = standalone?.topicId ?? null;
      const scopedTopicId = req.preferredTopicId ?? boundTopicId;
      const recalled = slots.memory.recall({
        db: ctx.db,
        store: ctx.store,
        topicId: scopedTopicId,
      });
      return {
        history: msgs,
        handoffSummary: handoff.handoffSummary,
        hardRules: recalled.hardRules,
        actorTopicId: boundTopicId,
      };
    }, "BEGIN");

    const situation = buildSituationSnapshotWithContext(ctx);
    const silentUpdates: DeskQueuedUpdate[] = [];
    if (!req.isCallbackTurn && threadId === "secretary") {
      ctx.store.transaction(() => {
        for (const { dedupKey, update } of listPendingUpdates(ctx.db)) {
          if (!update.wakeSecretary) {
            silentUpdates.push(update);
            deletePendingUpdate(ctx.db, dedupKey);
          }
        }
      });
    }

    const isTopicLeaseActive = (topicId: string): boolean => {
      const exp = ctx.store.transaction(() => getTopicFocusLease(ctx.db, topicId), "BEGIN");
      return exp !== null && Date.now() < exp;
    };

    watchdog.setIdle("idle_model");
    const turnOut = await ctx.runner.runSecretaryTurn({
      runId: req.runId,
      threadId,
      sessionKind,
      ...(actorTopicId ? { actorTopicId } : {}),
      handoffSummary,
      hardRules,
      inputText: req.inputText,
      history,
      situation,
      ...(req.isCallbackTurn ? { isCallbackTurn: true } : {}),
      ...(req.allowCallbackDispatch ? { allowCallbackDispatch: true } : {}),
      ...(silentUpdates.length > 0 ? { silentUpdates } : {}),
      ...(req.preferredTopicId ? { preferredTopicId: req.preferredTopicId } : {}),
      topics,
      signal,
      onActivity: (evt) => {
        sawActivityEvent = true;
        applyLivenessActivity({
          type: evt.kind,
          cause: evt.cause,
          ...(evt.toolName ? { toolName: evt.toolName } : {}),
        });
      },
      onTextDelta: (delta) => {
        if (!sawActivityEvent) {
          applyLivenessActivity({ type: "text_delta", cause: "text" });
        }
        req.onTextDelta?.(delta);
      },
      onToolActivity: (evt) => {
        if (!sawActivityEvent) {
          applyLivenessActivity({
            type: evt.phase === "started" ? "tool_execution_start" : "tool_execution_end",
            cause: evt.phase === "started" ? "tool" : "model",
            toolName: evt.toolName,
          });
        }
        req.onToolActivity?.(evt);
      },
      ...(req.setSteerHandler ? { setSteerHandler: req.setSteerHandler } : {}),
      tools: {
        createTopic: (args) => ({
          ok: true,
          topic: ctx.createTopic({
            title: args.title,
            ...(args.stages ? { stages: args.stages } : {}),
            ...(args.workspacePath ? { workspacePath: args.workspacePath } : {}),
            autoDispatch: args.autoDispatch ?? true,
          }),
        }),
        dispatchWorker: (args) =>
          dispatchWorker(
            ctx.db,
            ctx.store,
            {
              topicId: args.topicId,
              ...(args.brief ? { brief: args.brief } : {}),
              ...(args.prompt ? { prompt: args.prompt } : {}),
              task: args.task,
              ...(args.requiresApproval !== undefined
                ? { requiresApproval: args.requiresApproval }
                : {}),
              ...(args.workerSessionId ? { workerSessionId: args.workerSessionId } : {}),
              ...(args.lifecycleMode ? { lifecycleMode: args.lifecycleMode } : {}),
              ...(args.stage ? { stage: args.stage } : {}),
              originSessionId: args.originSessionId ?? threadId,
              originMessageId: args.originMessageId ?? req.inputMessage.id,
              originText: args.originText ?? req.inputText,
              ...(args.extraPayload ? { extraPayload: args.extraPayload } : {}),
              requestedBy: "secretary",
            },
            {
              approvalPolicy: slots.approvalPolicy,
              activeRunThreadIds: ctx.store.transaction(
                () => ctx.store.listActiveRunThreadIds(),
                "BEGIN",
              ),
              activeHumanTurnWorkerIds: ctx.store.transaction(
                () => ctx.store.listActiveHumanWorkerIds(),
                "BEGIN",
              ),
              focusLeaseActive: isTopicLeaseActive(args.topicId),
            },
          ),
        steerWorker: (args) => {
          const res = mailboxDeliverSignal(
            ctx,
            args.workerSessionId,
            args.instruction,
            "secretary",
          );
          return res.ok
            ? {
                ok: true,
                accepted: true,
                delivered: res.delivered,
                workerSessionId: res.workerSessionId ?? args.workerSessionId,
                workerState: res.workerState ?? "running",
              }
            : { ok: false, accepted: false, code: res.code };
        },
        stopWorker: (args) => {
          const stopped = stopWorkerOp(ctx, args.workerSessionId);
          return stopped.status === 200
            ? {
                accepted: true,
                workerSessionId: stopped.workerSession.id,
                workerState: "paused" as const,
              }
            : { accepted: false, code: stopped.code };
        },
        getWorkerReceipt: (args) => getWorkerReceipt(ctx.store, args.workerSessionId),
        manageSchedule: (args) => {
          if (args.action === "create") {
            if (!args.topicId || !args.kind || !args.taskPrompt) {
              return { ok: false, code: "invalid_request" };
            }
            return manageSchedule(ctx.store, {
              action: "create",
              topicId: args.topicId,
              kind: args.kind,
              taskPrompt: args.taskPrompt,
              ...(args.cronExpr ? { cronExpr: args.cronExpr } : {}),
              ...(args.runAt ? { runAt: args.runAt } : {}),
            });
          }
          if (args.action === "list") {
            return manageSchedule(ctx.store, {
              action: "list",
              ...(args.topicId ? { topicId: args.topicId } : {}),
            });
          }
          if (!args.scheduleId) return { ok: false, code: "invalid_request" };
          return manageSchedule(ctx.store, { action: args.action, scheduleId: args.scheduleId });
        },
        listTopics: () => listTopicsSummary(ctx.store),
        memorySearch: (args) =>
          searchAgentMemoryOp(ctx, {
            ...args,
            actorRole: sessionKind,
            ...(actorTopicId ? { actorTopicId } : {}),
          }),
        memoryUpsert: (args) =>
          upsertAgentMemoryOp(ctx, {
            ...args,
            actorRole: sessionKind,
            ...(actorTopicId ? { actorTopicId } : {}),
            originMessageId: req.inputMessage.id,
          }),
      },
    });
    watchdog.dispose();

    if (ctx.isClosed() || signal.aborted) {
      if (!ctx.isClosed() && signal.aborted) {
        ctx.store.fencedTransaction(threadId, epoch, () => {
          bumpThreadEpoch(ctx.db, threadId);
          ctx.store.failDeskRun(
            threadId,
            req.runId,
            livenessAbortReason ? "timeout" : "interrupted",
          );
        });
      }
      return {
        userMessage: req.inputMessage,
        assistantMessage: null,
        workerSession: null,
        attentionItem: null,
        blockedToolAttempts: [],
      };
    }

    const workerSessionId = turnOut.workerSessionId;
    const attentionItemId = turnOut.attentionItemId;
    const attentionItem = attentionItemId
      ? ctx.store.transaction(() => ctx.store.getAttentionItem(attentionItemId), "BEGIN")
      : null;
    const workerSession = workerSessionId
      ? ctx.store.transaction(() => ctx.store.getWorkerSession(workerSessionId), "BEGIN")
      : null;

    let committedReplyText = turnOut.replyText;
    const runningDispatches = (turnOut.dispatchedWorkers ?? []).filter(
      (d) => d.workerSessionId && !d.attentionItemId,
    );
    if (runningDispatches.length > 0) {
      const dispatchBlocks: string[] = [];
      for (const d of runningDispatches) {
        const targetId = d.workerSessionId;
        const ws = targetId
          ? ctx.store.transaction(() => ctx.store.getWorkerSession(targetId), "BEGIN")
          : null;
        if (ws?.workerState !== "running") continue;
        const targetTopicTitle =
          ctx.store.transaction(() => ctx.store.getTopic(ws.topicId)?.title, "BEGIN") ??
          topics.find((t) => t.id === ws.topicId)?.title ??
          ws.topicId;
        dispatchBlocks.push(
          ctx.runner.formatDeskDispatch({
            topicId: ws.topicId,
            topicTitle: targetTopicTitle,
            workerSessionId: ws.id,
            brief: d.brief ?? d.prompt.slice(0, 30),
            prompt: d.prompt,
          }),
        );
      }
      if (dispatchBlocks.length > 0) {
        committedReplyText = dispatchBlocks.join("\n\n");
      }
    } else if (
      workerSession &&
      workerSession.workerState === "running" &&
      !attentionItem &&
      turnOut.dispatchedPrompt
    ) {
      const targetTopicTitle =
        ctx.store.transaction(() => ctx.store.getTopic(workerSession.topicId)?.title, "BEGIN") ??
        topics.find((t) => t.id === workerSession.topicId)?.title ??
        workerSession.topicId;
      committedReplyText = ctx.runner.formatDeskDispatch({
        topicId: workerSession.topicId,
        topicTitle: targetTopicTitle,
        workerSessionId: workerSession.id,
        brief: turnOut.dispatchedBrief ?? turnOut.dispatchedPrompt.slice(0, 30),
        prompt: turnOut.dispatchedPrompt,
      });
    }

    const fencedCommit = ctx.store.fencedTransaction(threadId, epoch, () => {
      let clearedSupersededCards = false;
      if (
        req.isCallbackTurn &&
        req.allowCallbackDispatch &&
        workerSession &&
        workerSession.workerState === "running"
      ) {
        const prevRetries = getAutoRetryCount(ctx.db, workerSession.id);
        setAutoRetryCount(ctx.db, workerSession.id, prevRetries + 1);
        clearedSupersededCards =
          ctx.store.resolveOpenAttentionForWorker(
            workerSession.id,
            "STALLED_OR_ERROR",
            "resolved",
          ) > 0;
      }
      const assistantMessage = ctx.store.completeDeskRun({
        threadId,
        runId: req.runId,
        botId: DESK_SECRETARY_BOT_ID,
        replyText: committedReplyText,
      });
      return { assistantMessage, clearedSupersededCards };
    });
    if (!fencedCommit.committed) {
      return {
        userMessage: req.inputMessage,
        assistantMessage: null,
        workerSession: null,
        attentionItem: null,
        blockedToolAttempts: [],
      };
    }

    ctx.emitUpdate(
      attentionItem || fencedCommit.value.clearedSupersededCards
        ? "attention_updated"
        : "message_committed",
      {
        threadId,
        topicId: turnOut.dispatchedTopicId ?? attentionItem?.topicId ?? null,
        workerSessionId: turnOut.workerSessionId ?? null,
        attentionItemId: attentionItem?.id ?? null,
      },
    );

    const allDispatched =
      turnOut.dispatchedWorkers && turnOut.dispatchedWorkers.length > 0
        ? turnOut.dispatchedWorkers
        : workerSession
          ? [
              {
                topicId: workerSession.topicId,
                workerSessionId: workerSession.id,
                prompt: turnOut.dispatchedPrompt ?? req.inputText,
              },
            ]
          : [];
    const launchedIds = new Set<string>();
    for (const d of allDispatched) {
      const wid = d.workerSessionId;
      if (!wid || launchedIds.has(wid)) continue;
      const targetWorker = ctx.store.transaction(() => ctx.store.getWorkerSession(wid), "BEGIN");
      if (targetWorker && targetWorker.workerState === "running") {
        launchedIds.add(targetWorker.id);
        const workerTaskPrompt = d.prompt || req.inputText;
        setImmediate(() =>
          ctx.runGuarded("worker_background_dispatch", () =>
            ctx.runWorkerInBackground(targetWorker.id, workerTaskPrompt),
          ),
        );
      }
    }

    if (!req.isCallbackTurn) {
      applySessionCompactionRoll(ctx, slots.compactor, threadId, sessionKind, epoch);
    }

    return {
      userMessage: req.inputMessage,
      assistantMessage: fencedCommit.value.assistantMessage,
      workerSession,
      attentionItem,
      blockedToolAttempts: turnOut.blockedToolAttempts,
    };
  } catch (error) {
    watchdog.dispose();
    if (!ctx.isClosed()) {
      ctx.store.fencedTransaction(threadId, epoch, () => {
        bumpThreadEpoch(ctx.db, threadId);
        ctx.store.failDeskRun(
          threadId,
          req.runId,
          livenessAbortReason ? "timeout" : signal.aborted ? "interrupted" : "internal_error",
        );
      });
    }
    throw error;
  }
}

export async function drainCallbackQueueWithSlots(
  ctx: DeskRuntimeContext,
  slots: SessionSlots,
): Promise<void> {
  if (ctx.isClosed()) return;
  const snapshot = ctx.store.transaction(() => {
    if (!hasWakePendingUpdates(ctx.db)) return null;
    return listPendingUpdates(ctx.db).map((item) => item.update);
  }, "BEGIN");
  if (!snapshot || snapshot.length === 0) return;

  const resolvedSnapshot = ctx.store.transaction(
    () =>
      snapshot.map((u) => ({
        update: u,
        resolvedTarget: resolveLiveTargetSessionId(ctx.db, u.targetSessionId),
      })),
    "BEGIN",
  );
  const firstWake =
    resolvedSnapshot.find((item) => item.update.wakeSecretary) ?? resolvedSnapshot[0];
  if (!firstWake) return;
  const targetThreadId = firstWake.resolvedTarget;
  const targetRole: "secretary" | "standalone" =
    targetThreadId === "secretary" ? "secretary" : "standalone";
  if (ctx.store.transaction(() => Boolean(ctx.store.getActiveRunId(targetThreadId)), "BEGIN")) {
    return;
  }

  const batch = resolvedSnapshot
    .filter((item) => item.resolvedTarget === targetThreadId)
    .map((item) => item.update);
  const deferred = resolvedSnapshot
    .filter((item) => item.resolvedTarget !== targetThreadId)
    .map((item) => item.update);
  if (batch.length === 0) return;
  const allowCallbackDispatch = batch.some(
    (u) => u.kind === "worker_error" && (u.retryBudget ?? 0) > 0,
  );
  const envelope = ctx.runner.formatDeskUpdates(batch);
  const setup = ctx.store.transaction(() => {
    if (ctx.isClosed()) return null;
    if (ctx.store.getActiveRunId(targetThreadId)) return null;
    if (targetThreadId === "secretary") ctx.store.ensureSecretarySession();
    ctx.ensureSystemBots();
    clearPendingUpdates(ctx.db);
    for (const item of deferred) {
      const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
      upsertPendingUpdate(ctx.db, key, item);
    }
    for (const item of batch) {
      if (item.workerSessionId) {
        setTaskUndeliveredCompletion(ctx.db, item.workerSessionId, false);
      }
    }
    const epoch = bumpThreadEpoch(ctx.db, targetThreadId);
    const started = ctx.store.startDeskRun({
      threadId: targetThreadId,
      botId: DESK_SECRETARY_BOT_ID,
      submissionId: `cb-${randomUUID()}`,
      userText: envelope,
    });
    return { ...started, epoch };
  });
  if (!setup) {
    ctx.store.transaction(() => {
      for (const item of batch) {
        const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
        if (!hasPendingUpdate(ctx.db, key)) upsertPendingUpdate(ctx.db, key, item);
      }
    });
    return;
  }

  const cbController = new AbortController();
  ctx.callbackState.activeController = cbController;
  ctx.callbackState.activeBatch = batch;
  ctx.emitUpdate("message_committed", { threadId: targetThreadId });
  ctx.emitStreamEvent("desk.run_started", {
    threadId: targetThreadId,
    runId: setup.runId,
    role: targetRole,
    topicId: batch[0]?.topicId ?? null,
  });
  try {
    const out = await runSecretaryTurnWithSlots(ctx, slots, {
      threadId: targetThreadId,
      sessionKind: targetRole,
      runId: setup.runId,
      epoch: setup.epoch,
      inputMessage: setup.inputMessage,
      inputText: envelope,
      isCallbackTurn: true,
      allowCallbackDispatch,
      signal: cbController.signal,
      onTextDelta: (delta) =>
        ctx.emitStreamEvent("desk.text_delta", {
          threadId: targetThreadId,
          runId: setup.runId,
          role: targetRole,
          delta,
        }),
      onToolActivity: (evt) =>
        ctx.emitStreamEvent("desk.tool_activity", {
          threadId: targetThreadId,
          runId: setup.runId,
          role: targetRole,
          topicId: batch[0]?.topicId ?? null,
          ...evt,
        }),
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: targetThreadId,
      runId: setup.runId,
      role: targetRole,
      topicId: out.workerSession?.topicId ?? batch[0]?.topicId ?? null,
      status: cbController.signal.aborted ? "interrupted" : "completed",
      blockedToolAttempts: out.blockedToolAttempts,
    });
  } catch {
    if (ctx.isClosed()) return;
    const reason = cbController.signal.aborted ? "interrupted" : "internal_error";
    ctx.store.fencedTransaction(targetThreadId, setup.epoch, () => {
      bumpThreadEpoch(ctx.db, targetThreadId);
      ctx.store.failDeskRun(targetThreadId, setup.runId, reason);
      if (!cbController.signal.aborted) {
        for (const item of batch) {
          const key = item.workerSessionId
            ? `worker:${item.workerSessionId}`
            : `evt:${item.topicId}`;
          if (!hasPendingUpdate(ctx.db, key)) {
            upsertPendingUpdate(ctx.db, key, { ...item, wakeSecretary: false });
          }
        }
      }
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: targetThreadId,
      runId: setup.runId,
      role: targetRole,
      topicId: batch[0]?.topicId ?? null,
      status: reason === "interrupted" ? "interrupted" : "error",
      blockedToolAttempts: [],
    });
  } finally {
    if (ctx.callbackState.activeController === cbController) {
      ctx.callbackState.activeController = null;
      ctx.callbackState.activeBatch = [];
    }
  }
}
