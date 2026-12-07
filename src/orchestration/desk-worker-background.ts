import { randomUUID } from "node:crypto";
import { readPageById } from "../state/pages.js";
import {
  DESK_WORKER_BOT_ID,
  type DeskQueuedUpdateKind,
  type DeskRuntimeContext,
  MAX_CALLBACK_AUTO_RETRIES,
  type PageRevisionContext,
  summarizePage,
} from "./desk-types.js";
import { executeWorkerTurnOp } from "./desk-worker-turn.js";
import { RunWatchdog, type TimeoutCause } from "./run-watchdog.js";

export async function runWorkerInBackgroundOp(
  ctx: DeskRuntimeContext,
  workerSessionId: string,
  task: string,
  revisionContext?: PageRevisionContext,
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
      const summary = `后台任务因${causeLabel}超时已自动中止，建议重新派发或旁路接管。`;
      const blocker = `watchdog_${cause}`;
      let attentionItemId: string | null = null;
      let handled = false;
      ctx.store.transaction(() => {
        const latest = ctx.store.getWorkerSession(workerSessionId);
        if (!latest || latest.workerState === "human_taken_over") return;
        handled = true;
        ctx.store.failDeskRun(workerSessionId, setup.runId, "timeout");
        const recorded = ctx.desk.recordWorkerReceipt(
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
        pageId: null,
        pageTitle: null,
        pageVersion: null,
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
      revisionContext,
      (cause) => {
        if (cause === "text") watchdog.setIdle("idle_text");
        else if (cause === "tool") watchdog.setIdle("idle_tool");
        else watchdog.setIdle("idle_model");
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
    );
    if (
      timedOutCause ||
      controller.signal.aborted ||
      outcome.updatedWorker.workerState === "human_taken_over"
    ) {
      return;
    }
    watchdog.dispose();
    const recorded = ctx.desk.recordWorkerReceipt(workerSessionId, outcome.receipt, {
      emitAttention: true,
      extraPayload: {
        originalTask: task,
        ...(outcome.decisionOptions && outcome.decisionOptions.length > 0
          ? { options: outcome.decisionOptions }
          : {}),
        ...(outcome.changedBlockIds.length > 0
          ? {
              changedBlockIds: outcome.changedBlockIds,
              changeSummary: outcome.changeSummary,
            }
          : {}),
      },
    });
    if (outcome.receipt.status === "done" || outcome.receipt.status === "waiting_user") {
      ctx.autoRetryCountByWorker.set(workerSessionId, 0);
    }
    const updatedPageInfo = outcome.receipt.page_id
      ? ctx.store.transaction(() => {
          const p = readPageById(ctx.db, outcome.receipt.page_id as string);
          if (!p) return null;
          return {
            id: p.id,
            title: summarizePage(p, setup.worker.name).title,
            version: p.version,
            blockCount: p.blocks.length,
          };
        }, "BEGIN")
      : null;
    const updateKind: DeskQueuedUpdateKind =
      outcome.receipt.status === "waiting_user"
        ? "worker_waiting_user"
        : outcome.receipt.status === "stalled"
          ? "worker_stalled"
          : outcome.receipt.status === "interrupted"
            ? "worker_interrupted"
            : outcome.receipt.status === "error"
              ? "worker_error"
              : "worker_done";
    const usedRetries = ctx.autoRetryCountByWorker.get(workerSessionId) ?? 0;
    const isTruncatedRetryable =
      outcome.receipt.blocker === "model_output_truncated" ||
      outcome.receipt.blocker === "missing_page_artifact" ||
      Boolean(outcome.receipt.blocker && /TRANSIENT_/i.test(outcome.receipt.blocker));
    const retryBudget =
      updateKind === "worker_error" &&
      usedRetries < MAX_CALLBACK_AUTO_RETRIES &&
      isTruncatedRetryable
        ? 1
        : 0;
    ctx.enqueueDeskUpdate(`worker:${workerSessionId}`, {
      kind: updateKind,
      wakeSecretary: true,
      topicId: setup.topic.id,
      topicTitle: setup.topic.title,
      workerSessionId,
      workerName: setup.worker.name,
      summary: outcome.receipt.summary,
      pageId: updatedPageInfo?.id ?? outcome.receipt.page_id ?? null,
      pageTitle: updatedPageInfo?.title ?? null,
      pageVersion: updatedPageInfo?.version ?? null,
      pageBlockCount: updatedPageInfo?.blockCount ?? outcome.blockCount ?? null,
      changedBlockCount: outcome.changedBlockIds.length > 0 ? outcome.changedBlockIds.length : null,
      verifiedArtifact: Boolean(updatedPageInfo?.id ?? outcome.receipt.page_id),
      blocker: outcome.receipt.blocker ?? null,
      needsUserInput: outcome.receipt.needs_user_input ?? null,
      ...(outcome.decisionOptions ? { decisionOptions: outcome.decisionOptions } : {}),
      retryBudget,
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
    ctx.emitUpdate(outcome.pageUpdated ? "page_updated" : "worker_updated", {
      topicId: setup.topic.id,
      threadId: workerSessionId,
      workerSessionId,
      attentionItemId: recorded?.attentionItem?.id ?? null,
      pageId: outcome.receipt.page_id ?? null,
    });
  } catch (error) {
    if (ctx.isClosed() || timedOutCause || controller.signal.aborted) return;
    const rawMessage = error instanceof Error ? error.message.trim() : "background_worker_error";
    const isTransient =
      /TRANSIENT_|timeout|429|rate.?limit|econnreset|temporarily|model_error/i.test(rawMessage);
    const blocker = isTransient ? "TRANSIENT_UPSTREAM_TIMEOUT" : "background_worker_error";
    const summary = isTransient
      ? `后台任务遇到临时异常（${rawMessage.slice(0, 120)}），可收窄范围重试。`
      : "后台执行异常中断，请检查或人工接管。";
    const usedRetries = ctx.autoRetryCountByWorker.get(workerSessionId) ?? 0;
    const retryBudget = usedRetries < MAX_CALLBACK_AUTO_RETRIES ? 1 : 0;
    ctx.store.transaction(() => {
      ctx.store.failDeskRun(workerSessionId, setup.runId, "internal_error");
      const latest = ctx.store.getWorkerSession(workerSessionId);
      if (latest && latest.workerState !== "human_taken_over") {
        ctx.desk.recordWorkerReceipt(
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
      pageId: null,
      pageTitle: null,
      pageVersion: null,
      verifiedArtifact: false,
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
    }
  }
}
