import { randomUUID } from "node:crypto";
import type { DeskSendMessageResponse, UserMessage } from "../contracts/index.js";
import { listPagesByTopic } from "../state/pages.js";
import { readTopicSurface } from "../state/topic-surface.js";
import { buildActiveSurface } from "./desk-surface.js";
import {
  DESK_SECRETARY_BOT_ID,
  type DeskQueuedUpdate,
  type DeskRuntimeContext,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  type PageRevisionContext,
  summarizePage,
} from "./desk-types.js";

export function buildSituationSnapshotOp(ctx: DeskRuntimeContext): DeskSituationSnapshot {
  return ctx.store.transaction(() => {
    const topics = ctx.store.listTopics().filter((t) => !t.archivedAt);
    const openItems = ctx.store.listAttentionItems({ status: "open" });
    return {
      openAttentionCount: openItems.length,
      topics: topics.map((topic) => {
        const workers = ctx.store.listWorkerSessions(topic.id);
        const pages = listPagesByTopic(ctx.db, topic.id);
        const surface = readTopicSurface(ctx.db, topic.id);
        const pageByThread = new Map(pages.map((p) => [p.threadId, p]));
        const workerNameByThread = new Map(workers.map((w) => [w.id, w.name]));
        return {
          topicId: topic.id,
          title: topic.title,
          memoryExcerpt: topic.memoryDoc.replace(/\s+/g, " ").trim().slice(0, 240),
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          activeSurface: buildActiveSurface(surface),
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            state: w.workerState,
            pageId: pageByThread.get(w.id)?.id ?? w.lastReceipt?.page_id ?? null,
            latestReceiptOneLiner: w.lastReceipt?.summary ?? null,
          })),
          pages: pages.map((p) => {
            const summary = summarizePage(
              p,
              p.threadId ? workerNameByThread.get(p.threadId) : undefined,
            );
            return { pageId: p.id, kind: p.kind, title: summary.title, version: p.version };
          }),
        };
      }),
    };
  }, "BEGIN");
}

export async function drainCallbackQueueOp(ctx: DeskRuntimeContext): Promise<void> {
  if (ctx.isClosed() || ctx.activeForeground.has("secretary")) return;
  const hasWake = [...ctx.pendingUpdates.values()].some((u) => u.wakeSecretary);
  if (!hasWake) return;

  const batch = [...ctx.pendingUpdates.values()];
  const allowCallbackDispatch = batch.some(
    (u) => u.kind === "worker_error" && (u.retryBudget ?? 0) > 0,
  );
  const envelope = ctx.runner.formatDeskUpdates(batch);
  const setup = ctx.store.transaction(() => {
    if (ctx.isClosed() || ctx.activeForeground.has("secretary")) return null;
    if (ctx.store.getActiveRunId("secretary")) return null;
    ctx.store.ensureSecretarySession();
    ctx.ensureSystemBots();
    ctx.pendingUpdates.clear();
    return ctx.store.startDeskRun({
      threadId: "secretary",
      botId: DESK_SECRETARY_BOT_ID,
      submissionId: `cb-${randomUUID()}`,
      userText: envelope,
    });
  });
  if (!setup) {
    for (const item of batch) {
      const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
      if (!ctx.pendingUpdates.has(key)) ctx.pendingUpdates.set(key, item);
    }
    return;
  }

  const cbController = new AbortController();
  ctx.callbackState.activeController = cbController;
  ctx.callbackState.activeBatch = batch;
  ctx.emitUpdate("message_committed", { threadId: "secretary" });
  ctx.emitStreamEvent("desk.run_started", {
    threadId: "secretary",
    runId: setup.runId,
    role: "secretary",
    topicId: batch[0]?.topicId ?? null,
  });
  try {
    const out = await executeSecretaryRunOp(ctx, {
      runId: setup.runId,
      inputMessage: setup.inputMessage,
      inputText: envelope,
      isCallbackTurn: true,
      allowCallbackDispatch,
      signal: cbController.signal,
      onTextDelta: (delta) =>
        ctx.emitStreamEvent("desk.text_delta", {
          threadId: "secretary",
          runId: setup.runId,
          role: "secretary",
          delta,
        }),
      onToolActivity: (evt) =>
        ctx.emitStreamEvent("desk.tool_activity", {
          threadId: "secretary",
          runId: setup.runId,
          role: "secretary",
          topicId: batch[0]?.topicId ?? null,
          ...evt,
        }),
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: "secretary",
      runId: setup.runId,
      role: "secretary",
      topicId: out.workerSession?.topicId ?? batch[0]?.topicId ?? null,
      status: cbController.signal.aborted ? "interrupted" : "completed",
      blockedToolAttempts: out.blockedToolAttempts,
    });
  } catch {
    const reason = cbController.signal.aborted ? "interrupted" : "internal_error";
    ctx.store.transaction(() => {
      ctx.store.failDeskRun("secretary", setup.runId, reason);
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: "secretary",
      runId: setup.runId,
      role: "secretary",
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
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    isCallbackTurn?: boolean;
    allowCallbackDispatch?: boolean;
    preferredTopicId?: string;
    revisionContext?: PageRevisionContext & { workerSessionId: string };
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
    onToolActivity?: (evt: DeskToolActivityEvent) => void;
    setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  },
): Promise<DeskSendMessageResponse> {
  const threadId = "secretary";
  const localController = new AbortController();
  const signal = input.signal ?? localController.signal;

  try {
    const topics = ctx.desk.listTopics();
    const history = ctx.store
      .transaction(() => ctx.store.listMessages(threadId), "BEGIN")
      .filter((msg) => msg.id !== input.inputMessage.id);
    const situation = buildSituationSnapshotOp(ctx);
    const silentUpdates: DeskQueuedUpdate[] = [];
    if (!input.isCallbackTurn) {
      for (const [key, item] of ctx.pendingUpdates.entries()) {
        if (!item.wakeSecretary) {
          silentUpdates.push(item);
          ctx.pendingUpdates.delete(key);
        }
      }
    }

    const turnOut = await ctx.runner.runSecretaryTurn({
      runId: input.runId,
      threadId,
      inputText: input.inputText,
      history,
      situation,
      ...(input.isCallbackTurn ? { isCallbackTurn: true } : {}),
      ...(input.allowCallbackDispatch ? { allowCallbackDispatch: true } : {}),
      ...(silentUpdates.length > 0 ? { silentUpdates } : {}),
      ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
      ...(input.revisionContext ? { revisionContext: input.revisionContext } : {}),
      topics,
      signal,
      ...(input.onTextDelta ? { onTextDelta: input.onTextDelta } : {}),
      ...(input.onToolActivity ? { onToolActivity: input.onToolActivity } : {}),
      ...(input.setSteerHandler ? { setSteerHandler: input.setSteerHandler } : {}),
      tools: {
        dispatchWorker: (args) =>
          ctx.desk.dispatchWorker({
            topicId: args.topicId,
            ...(args.brief ? { brief: args.brief } : {}),
            ...(args.prompt ? { prompt: args.prompt } : {}),
            task: args.task,
            requiresApproval: args.requiresApproval ?? false,
            ...(args.workerSessionId ? { workerSessionId: args.workerSessionId } : {}),
            ...(args.pageId ? { pageId: args.pageId } : {}),
            ...(args.extraPayload ? { extraPayload: args.extraPayload } : {}),
            requestedBy: "secretary",
          }),
        stopWorker: (args) => ctx.desk.stopWorker(args.workerSessionId),
        getWorkerReceipt: (args) => ctx.desk.getWorkerReceipt(args.workerSessionId),
        manageSchedule: (args) => {
          if (args.action === "create") {
            if (!args.topicId || !args.kind || !args.taskPrompt) {
              return { ok: false, code: "invalid_request" };
            }
            return ctx.desk.manageSchedule({
              action: "create",
              topicId: args.topicId,
              kind: args.kind,
              taskPrompt: args.taskPrompt,
              ...(args.cronExpr ? { cronExpr: args.cronExpr } : {}),
              ...(args.runAt ? { runAt: args.runAt } : {}),
            });
          }
          if (args.action === "list") {
            return ctx.desk.manageSchedule({
              action: "list",
              ...(args.topicId ? { topicId: args.topicId } : {}),
            });
          }
          if (!args.scheduleId) return { ok: false, code: "invalid_request" };
          return ctx.desk.manageSchedule({
            action: args.action,
            scheduleId: args.scheduleId,
          });
        },
        listTopics: () => ctx.desk.listTopics(),
      },
    });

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
        topics.find((t) => t.id === workerSession.topicId)?.title ?? workerSession.topicId;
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
      const prevRetries = ctx.autoRetryCountByWorker.get(workerSession.id) ?? 0;
      ctx.autoRetryCountByWorker.set(workerSession.id, prevRetries + 1);
      clearedSupersededCards =
        ctx.store.transaction(() =>
          ctx.store.resolveOpenAttentionForWorker(workerSession.id, "STALLED_OR_ERROR", "resolved"),
        ) > 0;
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
        pageId: input.revisionContext?.pageId ?? null,
      },
    );

    if (workerSession && workerSession.workerState === "running") {
      const bgRevision = input.revisionContext
        ? {
            pageId: input.revisionContext.pageId,
            annotations: input.revisionContext.annotations,
          }
        : undefined;
      const workerTaskPrompt = turnOut.dispatchedPrompt ?? input.inputText;
      setImmediate(() =>
        ctx.runGuarded("worker_background_dispatch", () =>
          ctx.runWorkerInBackground(workerSession.id, workerTaskPrompt, bgRevision),
        ),
      );
    }

    return {
      userMessage: input.inputMessage,
      assistantMessage,
      workerSession,
      attentionItem,
      blockedToolAttempts: turnOut.blockedToolAttempts,
    };
  } catch (error) {
    ctx.store.transaction(() => {
      ctx.store.failDeskRun(
        threadId,
        input.runId,
        signal.aborted ? "interrupted" : "internal_error",
      );
    });
    throw error;
  }
}
