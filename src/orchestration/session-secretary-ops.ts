import { randomUUID } from "node:crypto";
import {
  bumpThreadEpoch,
  clearPendingUpdates,
  hasPendingUpdate,
  hasWakePendingUpdates,
  listPendingUpdates,
  upsertPendingUpdate,
} from "../state/runtime-state.js";
import { resolveLiveTargetSessionId } from "../state/standalone-sessions.js";
import { setTaskUndeliveredCompletion } from "../state/task-meta.js";
import { DESK_SECRETARY_BOT_ID, type DeskRuntimeContext } from "./desk-types.js";
import {
  buildSituationSnapshotWithContext,
  runSecretaryTurnWithSlots,
  type SecretaryRunRequest,
} from "./session-secretary-turn.js";

export { buildSituationSnapshotWithContext, runSecretaryTurnWithSlots, type SecretaryRunRequest };

export async function drainCallbackQueueWithSlots(ctx: DeskRuntimeContext): Promise<void> {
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
    const out = await runSecretaryTurnWithSlots(ctx, {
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
