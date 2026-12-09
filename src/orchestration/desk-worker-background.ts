import { randomUUID } from "node:crypto";
import { snapshotBaselineBlobs } from "../state/checkpoints.js";
import { getAutoRetryCount, setAutoRetryCount } from "../state/runtime-state.js";
import {
  getTaskMeta,
  setTaskUndeliveredCompletion,
  touchTaskHeartbeat,
} from "../state/task-meta.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import {
  DESK_WORKER_BOT_ID,
  type DeskQueuedUpdateKind,
  type DeskRuntimeContext,
  MAX_CALLBACK_AUTO_RETRIES,
} from "./desk-types.js";
import { executeWorkerTurnOp, recordTaskCompletionCheckpoint } from "./desk-worker-turn.js";
import { RunWatchdog, type TimeoutCause } from "./run-watchdog.js";

export async function runWorkerInBackgroundOp(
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
    const started = ctx.store.startDeskRun({
      threadId: worker.id,
      botId: DESK_WORKER_BOT_ID,
      submissionId: `bg-${randomUUID()}`,
      userText: task,
      reuseLatestUserMessage: true,
    });
    return { worker, topic, runId: started.runId };
  });
  if (!setup) return;

  const controller = new AbortController();
  let timedOutCause: TimeoutCause | null = null;
  const startedAt = performance.now();
  const watchdog = new RunWatchdog(
    startedAt,
    startedAt,
    (cause) => {
      if (ctx.isClosed() || controller.signal.aborted) return;
      const current = ctx.store.transaction(
        () => ctx.store.getWorkerSession(workerSessionId),
        "BEGIN",
      );
      if (!current || current.workerState === "human_taken_over") return;

      timedOutCause = cause;
      controller.abort(new Error(`watchdog_timeout:${cause}`));
      const causeLabel =
        cause === "run_hard" || cause === "chain_hard" ? "执行总时长" : "无进展停滞";
      const summary = `后台任务因${causeLabel}超时已自动中止，建议重新派发或直接接管。`;
      const blocker = `watchdog_${cause}`;
      let attentionItemId: string | null = null;
      let handled = false;
      ctx.store.transaction(() => {
        const latest = ctx.store.getWorkerSession(workerSessionId);
        if (!latest || latest.workerState === "human_taken_over") return;
        handled = true;
        ctx.store.failDeskRun(workerSessionId, setup.runId, "timeout");
        const recorded = recordWorkerReceipt(
          ctx.store,
          workerSessionId,
          { status: "stalled", summary, blocker },
          { emitAttention: true, extraPayload: { timeoutCause: cause, originalTask: task } },
        );
        attentionItemId = recorded?.attentionItem?.id ?? null;
      });
      if (!handled) return;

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
        attentionItemId,
      });
    },
    ctx.readWatchdogLimits(),
  );
  const activeEntry = { controller, watchdog };
  ctx.activeWorkers.set(workerSessionId, activeEntry);
  const baselineManifest = snapshotBaselineBlobs(setup.topic.workspacePath);
  ctx.store.transaction(() => touchTaskHeartbeat(ctx.db, workerSessionId));
  watchdog.setIdle("idle_model");
  ctx.emitStreamEvent("desk.run_started", {
    threadId: workerSessionId,
    runId: setup.runId,
    role: "worker",
    topicId: setup.topic.id,
  });

  try {
    const outcome = await executeWorkerTurnOp(
      ctx,
      setup.worker,
      setup.topic,
      setup.runId,
      task,
      controller.signal,
      false,
      (cause) => {
        if (cause === "text") watchdog.setIdle("idle_text");
        else if (cause === "tool") watchdog.setIdle("idle_tool");
        else watchdog.setIdle("idle_model");
        if (!ctx.isClosed()) {
          ctx.store.transaction(() => touchTaskHeartbeat(ctx.db, workerSessionId));
        }
      },
      (delta) =>
        ctx.emitStreamEvent("desk.text_delta", {
          threadId: workerSessionId,
          runId: setup.runId,
          role: "worker",
          delta,
        }),
      (evt) =>
        ctx.emitStreamEvent("desk.tool_activity", {
          threadId: workerSessionId,
          runId: setup.runId,
          role: "worker",
          topicId: setup.topic.id,
          ...evt,
        }),
      (handler) => {
        if (ctx.activeWorkers.get(workerSessionId) !== activeEntry) return;
        if (handler) ctx.activeSteerHandlers.set(workerSessionId, handler);
        else ctx.activeSteerHandlers.delete(workerSessionId);
      },
    );
    if (
      timedOutCause ||
      controller.signal.aborted ||
      outcome.updatedWorker.workerState === "human_taken_over"
    ) {
      return;
    }
    watchdog.dispose();
    let completedCheckpointId: string | null = null;
    let finalReceipt = outcome.receipt;
    if (outcome.receipt.status === "done") {
      const cpResult = recordTaskCompletionCheckpoint(ctx, {
        worker: outcome.updatedWorker,
        topic: setup.topic,
        baselineManifest,
        receipt: outcome.receipt,
        task,
        replyText: outcome.replyText,
        memoryIds: outcome.createdMemoryIds,
      });
      if (cpResult.guardedRunning) {
        ctx.store.transaction(() => ctx.store.updateWorkerState(workerSessionId, "running"));
        return;
      }
      completedCheckpointId = cpResult.checkpoint?.id ?? null;
      finalReceipt = cpResult.enrichedReceipt;
    }

    const recorded = recordWorkerReceipt(ctx.store, workerSessionId, finalReceipt, {
      emitAttention: !outcome.escalated,
      extraPayload: {
        originalTask: task,
        ...(outcome.decisionOptions && outcome.decisionOptions.length > 0
          ? { options: outcome.decisionOptions }
          : {}),
      },
    });
    const taskMeta = ctx.store.transaction(() => getTaskMeta(ctx.db, workerSessionId), "BEGIN");
    const targetSessionId = taskMeta?.originSessionId ?? "secretary";
    if (finalReceipt.status === "done" || finalReceipt.status === "waiting_user") {
      ctx.store.transaction(() => {
        setAutoRetryCount(ctx.db, workerSessionId, 0);
        if (finalReceipt.status === "done") {
          setTaskUndeliveredCompletion(ctx.db, workerSessionId, true);
        }
      });
    }
    const updateKind: DeskQueuedUpdateKind =
      finalReceipt.status === "waiting_user"
        ? "worker_waiting_user"
        : finalReceipt.status === "stalled"
          ? "worker_stalled"
          : finalReceipt.status === "interrupted"
            ? "worker_interrupted"
            : finalReceipt.status === "error"
              ? "worker_error"
              : "worker_done";
    const usedRetries = ctx.store.transaction(
      () => getAutoRetryCount(ctx.db, workerSessionId),
      "BEGIN",
    );
    const isTruncatedRetryable =
      finalReceipt.blocker === "model_output_truncated" ||
      Boolean(finalReceipt.blocker && /TRANSIENT_/i.test(finalReceipt.blocker));
    const retryBudget =
      updateKind === "worker_error" &&
      usedRetries < MAX_CALLBACK_AUTO_RETRIES &&
      isTruncatedRetryable
        ? 1
        : 0;
    const summaryLines = [finalReceipt.summary];
    if (finalReceipt.changedFiles && finalReceipt.changedFiles.length > 0) {
      summaryLines.push(`变更文件：${finalReceipt.changedFiles.join(", ")}`);
    }
    if (finalReceipt.verification) {
      summaryLines.push(`验证结果：${finalReceipt.verification}`);
    }
    if (finalReceipt.unverified) {
      summaryLines.push(`未验证项：${finalReceipt.unverified}`);
    }
    ctx.enqueueDeskUpdate(`worker:${workerSessionId}`, {
      kind: updateKind,
      wakeSecretary: true,
      targetSessionId,
      topicId: setup.topic.id,
      topicTitle: setup.topic.title,
      workerSessionId,
      workerName: setup.worker.name,
      summary: summaryLines.join("\n"),
      blocker: finalReceipt.blocker ?? null,
      needsUserInput: finalReceipt.needs_user_input ?? null,
      ...(outcome.decisionOptions ? { decisionOptions: outcome.decisionOptions } : {}),
      retryBudget,
      ...(completedCheckpointId ? { checkpointId: completedCheckpointId } : {}),
      originalTask: task,
      timestamp: new Date().toISOString(),
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: workerSessionId,
      runId: setup.runId,
      role: "worker",
      topicId: setup.topic.id,
      status:
        outcome.receipt.status === "waiting_user"
          ? "waiting_user"
          : outcome.receipt.status === "stalled"
            ? "stalled"
            : outcome.receipt.status === "error"
              ? "error"
              : "completed",
      blockedToolAttempts: outcome.blockedToolAttempts,
    });
    ctx.emitUpdate("worker_updated", {
      topicId: setup.topic.id,
      threadId: workerSessionId,
      workerSessionId,
      attentionItemId: recorded?.attentionItem?.id ?? null,
    });
  } catch (error) {
    if (ctx.isClosed() || timedOutCause || controller.signal.aborted) return;
    const rawMessage = error instanceof Error ? error.message.trim() : "background_worker_error";
    const isTransient =
      /TRANSIENT_|timeout|429|rate.?limit|econnreset|temporarily|model_error/i.test(rawMessage);
    const blocker = isTransient ? "TRANSIENT_UPSTREAM_TIMEOUT" : "background_worker_error";
    const summary = isTransient
      ? `后台任务遇到临时异常（${rawMessage.slice(0, 120)}），可收窄范围重试。`
      : "后台执行异常中断，请检查或直接接管。";
    const usedRetries = ctx.store.transaction(
      () => getAutoRetryCount(ctx.db, workerSessionId),
      "BEGIN",
    );
    const retryBudget = usedRetries < MAX_CALLBACK_AUTO_RETRIES ? 1 : 0;
    ctx.store.transaction(() => {
      ctx.store.failDeskRun(workerSessionId, setup.runId, "internal_error");
      const latest = ctx.store.getWorkerSession(workerSessionId);
      if (latest && latest.workerState !== "human_taken_over") {
        ctx.store.resolveOpenAttentionForWorker(workerSessionId, "READY_FOR_REVIEW", "dismissed");
        recordWorkerReceipt(
          ctx.store,
          workerSessionId,
          { status: "error", summary, blocker },
          { emitAttention: true, extraPayload: { originalTask: task } },
        );
      }
    });
    ctx.enqueueDeskUpdate(`worker:${workerSessionId}`, {
      kind: "worker_error",
      wakeSecretary: true,
      topicId: setup.topic.id,
      topicTitle: setup.topic.title,
      workerSessionId,
      workerName: setup.worker.name,
      summary,
      blocker,
      retryBudget,
      originalTask: task,
      timestamp: new Date().toISOString(),
    });
    ctx.emitStreamEvent("desk.run_finished", {
      threadId: workerSessionId,
      runId: setup.runId,
      role: "worker",
      topicId: setup.topic.id,
      status: "error",
      blockedToolAttempts: [],
    });
    ctx.emitUpdate("attention_updated", {
      topicId: setup.topic.id,
      threadId: workerSessionId,
      workerSessionId,
    });
  } finally {
    watchdog.dispose();
    if (ctx.activeWorkers.get(workerSessionId) === activeEntry) {
      ctx.activeWorkers.delete(workerSessionId);
      ctx.activeSteerHandlers.delete(workerSessionId);
    }
  }
}
