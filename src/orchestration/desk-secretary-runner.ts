import { randomUUID } from "node:crypto";
import type { DeskSendMessageResponse, UserMessage, WorkerReceipt } from "../contracts/index.js";
import { listActiveRulesForPrompt, listMemoryItems } from "../state/memory.js";
import {
  clearPendingUpdates,
  deletePendingUpdate,
  getAutoRetryCount,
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
} from "./desk-types.js";
import { searchAgentMemoryOp, upsertAgentMemoryOp } from "./memory-operations.js";
import { manageSchedule } from "./schedule-runner.js";
import { resolveSessionRollThreshold, rollSessionIfNeeded } from "./session-handoff.js";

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

export function buildSituationSnapshotOp(ctx: DeskRuntimeContext): DeskSituationSnapshot {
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

export async function drainCallbackQueueOp(ctx: DeskRuntimeContext): Promise<void> {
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
  if (ctx.activeForeground.has(targetThreadId)) return;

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
    if (ctx.isClosed() || ctx.activeForeground.has(targetThreadId)) return null;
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
    return ctx.store.startDeskRun({
      threadId: targetThreadId,
      botId: DESK_SECRETARY_BOT_ID,
      submissionId: `cb-${randomUUID()}`,
      userText: envelope,
    });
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
    const out = await executeSecretaryRunOp(ctx, {
      threadId: targetThreadId,
      sessionKind: targetRole,
      runId: setup.runId,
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
    ctx.store.transaction(() => {
      ctx.store.failDeskRun(targetThreadId, setup.runId, reason);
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

export async function executeSecretaryRunOp(
  ctx: DeskRuntimeContext,
  input: {
    threadId?: string;
    sessionKind?: "secretary" | "standalone";
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    isCallbackTurn?: boolean;
    allowCallbackDispatch?: boolean;
    preferredTopicId?: string;
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
    onToolActivity?: (evt: DeskToolActivityEvent) => void;
    setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  },
): Promise<DeskSendMessageResponse> {
  const threadId = input.threadId ?? "secretary";
  const sessionKind = input.sessionKind ?? "secretary";
  const localController = new AbortController();
  const signal = input.signal ?? localController.signal;

  try {
    const topics = listTopicsSummary(ctx.store);
    const { history, handoffSummary, hardRules } = ctx.store.transaction(() => {
      const msgs = listMessagesSinceHandoffBoundary(ctx.db, threadId).filter(
        (msg) => msg.id !== input.inputMessage.id,
      );
      const handoff = getThreadHandoffContext(ctx.db, threadId);
      const standalone =
        threadId === "secretary" ? null : getStandaloneSessionRow(ctx.db, threadId);
      const scopedTopicId = input.preferredTopicId ?? standalone?.topicId ?? null;
      const rules = listActiveRulesForPrompt(ctx.db, scopedTopicId);
      const activeTopicIds = new Set(
        ctx.store
          .listTopics()
          .filter((topic) => !topic.archivedAt)
          .map((topic) => topic.id),
      );
      const topicRules = scopedTopicId
        ? rules.topicRules
        : listMemoryItems(ctx.db, {
            scope: "topic",
            kind: "rule",
            status: "active",
            limit: 20,
          }).filter((item) => item.topicId !== null && activeTopicIds.has(item.topicId));
      return {
        history: msgs,
        handoffSummary: handoff.handoffSummary,
        hardRules: {
          global: rules.globalRules,
          topic: topicRules,
        },
      };
    }, "BEGIN");
    const situation = buildSituationSnapshotOp(ctx);
    const silentUpdates: DeskQueuedUpdate[] = [];
    if (!input.isCallbackTurn && threadId === "secretary") {
      ctx.store.transaction(() => {
        for (const { dedupKey, update } of listPendingUpdates(ctx.db)) {
          if (!update.wakeSecretary) {
            silentUpdates.push(update);
            deletePendingUpdate(ctx.db, dedupKey);
          }
        }
      });
    }

    const turnOut = await ctx.runner.runSecretaryTurn({
      runId: input.runId,
      threadId,
      sessionKind,
      handoffSummary,
      hardRules,
      inputText: input.inputText,
      history,
      situation,
      ...(input.isCallbackTurn ? { isCallbackTurn: true } : {}),
      ...(input.allowCallbackDispatch ? { allowCallbackDispatch: true } : {}),
      ...(silentUpdates.length > 0 ? { silentUpdates } : {}),
      ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
      topics,
      signal,
      ...(input.onTextDelta ? { onTextDelta: input.onTextDelta } : {}),
      ...(input.onToolActivity ? { onToolActivity: input.onToolActivity } : {}),
      ...(input.setSteerHandler ? { setSteerHandler: input.setSteerHandler } : {}),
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
          dispatchWorker(ctx.db, ctx.store, {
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
            originMessageId: args.originMessageId ?? input.inputMessage.id,
            originText: args.originText ?? input.inputText,
            ...(args.extraPayload ? { extraPayload: args.extraPayload } : {}),
            requestedBy: "secretary",
          }),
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
          return manageSchedule(ctx.store, {
            action: args.action,
            scheduleId: args.scheduleId,
          });
        },
        listTopics: () => listTopicsSummary(ctx.store),
        memorySearch: (args) =>
          searchAgentMemoryOp(ctx, {
            ...args,
            actorRole: sessionKind,
          }),
        memoryUpsert: (args) =>
          upsertAgentMemoryOp(ctx, {
            ...args,
            actorRole: sessionKind,
            originMessageId: input.inputMessage.id,
          }),
      },
    });

    if (ctx.isClosed()) {
      return {
        userMessage: input.inputMessage,
        assistantMessage: null,
        workerSession: null,
        attentionItem: null,
        blockedToolAttempts: [],
      };
    }

    if (signal.aborted) {
      ctx.store.transaction(() => {
        ctx.store.failDeskRun(threadId, input.runId, "interrupted");
      });
      return {
        userMessage: input.inputMessage,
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
    if (
      workerSession &&
      workerSession.workerState === "running" &&
      !attentionItem &&
      turnOut.dispatchedPrompt
    ) {
      const targetTopicTitle =
        ctx.store.getTopic(workerSession.topicId)?.title ??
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

    let clearedSupersededCards = false;
    if (
      input.isCallbackTurn &&
      input.allowCallbackDispatch &&
      workerSession &&
      workerSession.workerState === "running"
    ) {
      clearedSupersededCards = ctx.store.transaction(() => {
        const prevRetries = getAutoRetryCount(ctx.db, workerSession.id);
        setAutoRetryCount(ctx.db, workerSession.id, prevRetries + 1);
        return (
          ctx.store.resolveOpenAttentionForWorker(
            workerSession.id,
            "STALLED_OR_ERROR",
            "resolved",
          ) > 0
        );
      });
    }

    const assistantMessage = ctx.store.transaction(() =>
      ctx.store.completeDeskRun({
        threadId,
        runId: input.runId,
        botId: DESK_SECRETARY_BOT_ID,
        replyText: committedReplyText,
      }),
    );

    ctx.emitUpdate(
      attentionItem || clearedSupersededCards ? "attention_updated" : "message_committed",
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
                prompt: turnOut.dispatchedPrompt ?? input.inputText,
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
        const workerTaskPrompt = d.prompt || input.inputText;
        setImmediate(() =>
          ctx.runGuarded("worker_background_dispatch", () =>
            ctx.runWorkerInBackground(targetWorker.id, workerTaskPrompt),
          ),
        );
      }
    }

    if (!input.isCallbackTurn) {
      const rolled = rollSessionIfNeeded(ctx.db, ctx.store, threadId, {
        thresholdTokens: resolveSessionRollThreshold(ctx.env),
      });
      if (rolled?.rolled) {
        ctx.emitUpdate("session_handoff", { threadId: rolled.activeSessionId });
      }
    }

    return {
      userMessage: input.inputMessage,
      assistantMessage,
      workerSession,
      attentionItem,
      blockedToolAttempts: turnOut.blockedToolAttempts,
    };
  } catch (error) {
    if (!ctx.isClosed()) {
      ctx.store.transaction(() => {
        ctx.store.failDeskRun(
          threadId,
          input.runId,
          signal.aborted ? "interrupted" : "internal_error",
        );
      });
    }
    throw error;
  }
}
