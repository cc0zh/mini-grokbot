import type {
  DeskQueuedUpdate,
  DeskSendMessageResponse,
  DeskSituationSnapshot,
  DeskToolActivityEvent,
  SecretaryTurnOutput,
  TopicSummaryView,
  UserMessage,
  WorkerReceipt,
  WorkerSession,
} from "../contracts/index.js";
import { type LivenessEvent, LivenessPolicy } from "../governance/execution-policies.js";
import {
  bumpThreadEpoch,
  deletePendingUpdate,
  getAutoRetryCount,
  listPendingUpdates,
  setAutoRetryCount,
} from "../state/runtime-state.js";
import {
  getStandaloneSessionRow,
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
} from "../state/standalone-sessions.js";
import {
  dispatchWorker,
  getWorkerReceipt,
  listTopicsSummary,
  stopWorkerOp,
} from "./desk-actions.js";
import {
  DESK_SECRETARY_BOT_ID,
  type DeskRuntimeContext,
  parsePositiveIntEnv,
} from "./desk-types.js";
import {
  recallMemoryForPrompt,
  searchAgentMemoryOp,
  upsertAgentMemoryOp,
} from "./memory-operations.js";
import { RunWatchdog } from "./run-watchdog.js";
import { manageSchedule } from "./schedule-runner.js";
import { applySessionCompactionRoll } from "./session-handoff.js";
import { deliverSignal as mailboxDeliverSignal } from "./session-mailbox.js";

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

function buildSecretaryTurnTools(params: {
  ctx: DeskRuntimeContext;
  threadId: string;
  sessionKind: "secretary" | "standalone";
  actorTopicId: string | null;
  req: SecretaryRunRequest;
}) {
  const { ctx, threadId, sessionKind, actorTopicId, req } = params;
  const isTopicLeaseActive = (topicId: string): boolean => {
    const exp = ctx.store.transaction(() => ctx.store.getTopicFocusLease(topicId), "BEGIN");
    return exp !== null && Date.now() < exp;
  };
  return {
    createTopic: (args: {
      title: string;
      stages?: string[];
      workspacePath?: string;
      autoDispatch?: boolean;
    }) => ({
      ok: true,
      topic: ctx.createTopic({
        title: args.title,
        ...(args.stages ? { stages: args.stages } : {}),
        ...(args.workspacePath ? { workspacePath: args.workspacePath } : {}),
        autoDispatch: args.autoDispatch ?? true,
      }),
    }),
    dispatchWorker: (
      args: Parameters<
        DeskRuntimeContext["runner"]["runSecretaryTurn"]
      >[0]["tools"]["dispatchWorker"] extends (a: infer A) => unknown
        ? A
        : never,
    ) =>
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
    steerWorker: (args: { workerSessionId: string; instruction: string }) => {
      const res = mailboxDeliverSignal(ctx, args.workerSessionId, args.instruction, "secretary");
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
    stopWorker: (args: { workerSessionId: string }) => {
      const stopped = stopWorkerOp(ctx, args.workerSessionId);
      return stopped.status === 200
        ? {
            accepted: true,
            workerSessionId: stopped.workerSession.id,
            workerState: "paused" as const,
          }
        : { accepted: false, code: stopped.code };
    },
    getWorkerReceipt: (args: { workerSessionId: string }) =>
      getWorkerReceipt(ctx.store, args.workerSessionId),
    manageSchedule: (args: {
      action: "create" | "pause" | "resume" | "delete" | "list";
      topicId?: string;
      scheduleId?: string;
      kind?: "once" | "recurring";
      cronExpr?: string;
      runAt?: string;
      taskPrompt?: string;
    }) => {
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
    memorySearch: (args: {
      query: string;
      scope?: "global" | "topic" | "all";
      topicId?: string;
      limit?: number;
    }) =>
      searchAgentMemoryOp(ctx, {
        ...args,
        actorRole: sessionKind,
        ...(actorTopicId ? { actorTopicId } : {}),
      }),
    memoryUpsert: (args: {
      summary: string;
      detail: string;
      scope?: "global" | "topic";
      topicId?: string;
      supersedesId?: string;
    }) =>
      upsertAgentMemoryOp(ctx, {
        ...args,
        actorRole: sessionKind,
        ...(actorTopicId ? { actorTopicId } : {}),
        originMessageId: req.inputMessage.id,
      }),
  };
}

function formatSecretaryCommittedReply(
  ctx: DeskRuntimeContext,
  turnOut: SecretaryTurnOutput,
  topics: TopicSummaryView[],
  workerSession: WorkerSession | null,
  hasAttentionItem: boolean,
): string {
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
    if (dispatchBlocks.length > 0) return dispatchBlocks.join("\n\n");
  } else if (
    workerSession &&
    workerSession.workerState === "running" &&
    !hasAttentionItem &&
    turnOut.dispatchedPrompt
  ) {
    const targetTopicTitle =
      ctx.store.transaction(() => ctx.store.getTopic(workerSession.topicId)?.title, "BEGIN") ??
      topics.find((t) => t.id === workerSession.topicId)?.title ??
      workerSession.topicId;
    return ctx.runner.formatDeskDispatch({
      topicId: workerSession.topicId,
      topicTitle: targetTopicTitle,
      workerSessionId: workerSession.id,
      brief: turnOut.dispatchedBrief ?? turnOut.dispatchedPrompt.slice(0, 30),
      prompt: turnOut.dispatchedPrompt,
    });
  }
  return turnOut.replyText;
}

function launchDispatchedWorkersForTurn(
  ctx: DeskRuntimeContext,
  turnOut: SecretaryTurnOutput,
  workerSession: WorkerSession | null,
  fallbackPrompt: string,
): void {
  const allDispatched =
    turnOut.dispatchedWorkers && turnOut.dispatchedWorkers.length > 0
      ? turnOut.dispatchedWorkers
      : workerSession
        ? [
            {
              topicId: workerSession.topicId,
              workerSessionId: workerSession.id,
              prompt: turnOut.dispatchedPrompt ?? fallbackPrompt,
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
      const workerTaskPrompt = d.prompt || fallbackPrompt;
      setImmediate(() =>
        ctx.runGuarded("worker_background_dispatch", () =>
          ctx.runWorkerInBackground(targetWorker.id, workerTaskPrompt),
        ),
      );
    }
  }
}

function loadSecretaryTurnContext(
  ctx: DeskRuntimeContext,
  threadId: string,
  req: SecretaryRunRequest,
) {
  const loaded = ctx.store.transaction(() => {
    const msgs = listMessagesSinceHandoffBoundary(ctx.db, threadId).filter(
      (msg) => msg.id !== req.inputMessage.id,
    );
    const handoff = getThreadHandoffContext(ctx.db, threadId);
    const standalone = threadId === "secretary" ? null : getStandaloneSessionRow(ctx.db, threadId);
    const boundTopicId = standalone?.topicId ?? null;
    const recalled = recallMemoryForPrompt(ctx, req.preferredTopicId ?? boundTopicId);
    return {
      history: msgs,
      handoffSummary: handoff.handoffSummary,
      hardRules: recalled.hardRules,
      actorTopicId: boundTopicId,
    };
  }, "BEGIN");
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
  return { ...loaded, silentUpdates };
}

function createSecretaryLivenessWatchdog(
  ctx: DeskRuntimeContext,
  threadId: string,
  sessionKind: "secretary" | "standalone",
  signal: AbortSignal,
  localController: AbortController,
) {
  let abortReason: string | null = null;
  let sawActivity = false;
  let state = LivenessPolicy.createState({
    threadId,
    sessionKind,
    nowMs: performance.now(),
    limits: {
      maxLlmTurns: parsePositiveIntEnv(ctx.env.DESK_MAX_LLM_TURNS) ?? 32,
      maxToolCalls: parsePositiveIntEnv(ctx.env.DESK_MAX_TOOL_CALLS) ?? 64,
    },
  });
  const watchdog = new RunWatchdog(state.startedAtMs, state.chainStartedAtMs, (cause) => {
    if (!ctx.isClosed() && !signal.aborted) {
      abortReason = `watchdog_${cause}`;
      localController.abort(new Error(abortReason));
    }
  });
  const apply = (evt: Omit<LivenessEvent, "nowMs"> & { nowMs?: number }) => {
    const cause = evt.cause ?? "model";
    watchdog.setIdle(
      cause === "text" ? "idle_text" : cause === "tool" ? "idle_tool" : "idle_model",
    );
    const reduced = LivenessPolicy.reduce(state, { ...evt, nowMs: evt.nowMs ?? performance.now() });
    state = reduced.state;
    if (reduced.decision !== "continue" && reduced.decision.action === "abort" && !signal.aborted) {
      abortReason = reduced.decision.reason;
      localController.abort(new Error(reduced.decision.reason));
    }
  };
  return {
    watchdog,
    getAbortReason: () => abortReason,
    onActivity: (evt: {
      kind: LivenessEvent["type"];
      cause: "model" | "text" | "tool";
      toolName?: string;
    }) => {
      sawActivity = true;
      apply({
        type: evt.kind,
        cause: evt.cause,
        ...(evt.toolName ? { toolName: evt.toolName } : {}),
      });
    },
    onFallbackText: () => {
      if (!sawActivity) apply({ type: "text_delta", cause: "text" });
    },
    onFallbackTool: (evt: DeskToolActivityEvent) => {
      if (!sawActivity) {
        apply({
          type: evt.phase === "started" ? "tool_execution_start" : "tool_execution_end",
          cause: evt.phase === "started" ? "tool" : "model",
          toolName: evt.toolName,
        });
      }
    },
  };
}

function commitSecretaryTurnOutcome(params: {
  ctx: DeskRuntimeContext;
  req: SecretaryRunRequest;
  threadId: string;
  sessionKind: "secretary" | "standalone";
  epoch: number;
  topics: TopicSummaryView[];
  turnOut: SecretaryTurnOutput;
}): DeskSendMessageResponse {
  const { ctx, req, threadId, sessionKind, epoch, topics, turnOut } = params;
  const attentionItem = turnOut.attentionItemId
    ? ctx.store.transaction(
        () => ctx.store.getAttentionItem(turnOut.attentionItemId as string),
        "BEGIN",
      )
    : null;
  const workerSession = turnOut.workerSessionId
    ? ctx.store.transaction(
        () => ctx.store.getWorkerSession(turnOut.workerSessionId as string),
        "BEGIN",
      )
    : null;
  const committedReplyText = formatSecretaryCommittedReply(
    ctx,
    turnOut,
    topics,
    workerSession,
    Boolean(attentionItem),
  );

  const fencedCommit = ctx.store.fencedTransaction(threadId, epoch, () => {
    let clearedSupersededCards = false;
    if (
      req.isCallbackTurn &&
      req.allowCallbackDispatch &&
      workerSession?.workerState === "running"
    ) {
      setAutoRetryCount(ctx.db, workerSession.id, getAutoRetryCount(ctx.db, workerSession.id) + 1);
      clearedSupersededCards =
        ctx.store.resolveOpenAttentionForWorker(workerSession.id, "STALLED_OR_ERROR", "resolved") >
        0;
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
  launchDispatchedWorkersForTurn(ctx, turnOut, workerSession, req.inputText);
  if (!req.isCallbackTurn) applySessionCompactionRoll(ctx, threadId, sessionKind, epoch);
  return {
    userMessage: req.inputMessage,
    assistantMessage: fencedCommit.value.assistantMessage,
    workerSession,
    attentionItem,
    blockedToolAttempts: turnOut.blockedToolAttempts,
  };
}

export async function runSecretaryTurnWithSlots(
  ctx: DeskRuntimeContext,
  req: SecretaryRunRequest,
): Promise<DeskSendMessageResponse> {
  const threadId = req.threadId ?? "secretary";
  const sessionKind = req.sessionKind ?? "secretary";
  const localController = new AbortController();
  const signal = req.signal
    ? AbortSignal.any([req.signal, localController.signal])
    : localController.signal;
  const epoch = req.epoch ?? ctx.store.transaction(() => bumpThreadEpoch(ctx.db, threadId));
  const liveness = createSecretaryLivenessWatchdog(
    ctx,
    threadId,
    sessionKind,
    signal,
    localController,
  );

  try {
    const topics = listTopicsSummary(ctx.store);
    const { history, handoffSummary, hardRules, actorTopicId, silentUpdates } =
      loadSecretaryTurnContext(ctx, threadId, req);
    const situation = buildSituationSnapshotWithContext(ctx);
    liveness.watchdog.setIdle("idle_model");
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
      onActivity: liveness.onActivity,
      onTextDelta: (delta) => {
        liveness.onFallbackText();
        req.onTextDelta?.(delta);
      },
      onToolActivity: (evt: DeskToolActivityEvent) => {
        liveness.onFallbackTool(evt);
        req.onToolActivity?.(evt);
      },
      ...(req.setSteerHandler ? { setSteerHandler: req.setSteerHandler } : {}),
      tools: buildSecretaryTurnTools({ ctx, threadId, sessionKind, actorTopicId, req }),
    });
    liveness.watchdog.dispose();

    if (ctx.isClosed() || signal.aborted) {
      if (!ctx.isClosed() && signal.aborted) {
        ctx.store.fencedTransaction(threadId, epoch, () => {
          bumpThreadEpoch(ctx.db, threadId);
          ctx.store.failDeskRun(
            threadId,
            req.runId,
            liveness.getAbortReason() ? "timeout" : "interrupted",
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

    return commitSecretaryTurnOutcome({ ctx, req, threadId, sessionKind, epoch, topics, turnOut });
  } catch (error) {
    liveness.watchdog.dispose();
    if (!ctx.isClosed()) {
      ctx.store.fencedTransaction(threadId, epoch, () => {
        bumpThreadEpoch(ctx.db, threadId);
        ctx.store.failDeskRun(
          threadId,
          req.runId,
          liveness.getAbortReason() ? "timeout" : signal.aborted ? "interrupted" : "internal_error",
        );
      });
    }
    throw error;
  }
}
