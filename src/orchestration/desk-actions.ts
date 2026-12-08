import type {
  DeskResolveAttentionDecision,
  DeskResolveAttentionResponse,
  WorkerSession,
} from "../contracts/index.js";
import {
  clearTakeoverBaseline,
  getTakeoverBaseline,
  setAutoRetryCount,
} from "../state/runtime-state.js";
import type { DeskRuntimeContext } from "./desk-types.js";

export function resolveAttentionItemOp(
  ctx: DeskRuntimeContext,
  attentionId: string,
  decision: DeskResolveAttentionDecision,
  note?: string,
):
  | { status: 200; data: DeskResolveAttentionResponse }
  | { status: 404; code: "attention_not_found" }
  | {
      status: 409;
      code: "attention_not_open" | "worker_human_taken_over" | "topic_not_found";
    } {
  let launchTarget:
    | {
        workerSessionId: string;
        task: string;
        topicId: string;
      }
    | undefined;

  const result = ctx.store.transaction<
    | { status: 200; data: DeskResolveAttentionResponse }
    | { status: 404; code: "attention_not_found" }
    | {
        status: 409;
        code: "attention_not_open" | "worker_human_taken_over" | "topic_not_found";
      }
  >(() => {
    const item = ctx.store.getAttentionItem(attentionId);
    if (!item) return { status: 404, code: "attention_not_found" };
    if (item.status !== "open") return { status: 409, code: "attention_not_open" };

    if (item.type === "NEED_DECISION" && decision === "resolve" && item.workerSessionId) {
      const decisionNote =
        note?.trim() ||
        (Array.isArray(item.payload.options) && typeof item.payload.options[0] === "string"
          ? item.payload.options[0]
          : "请按推荐方案继续推进并完成主题任务。");
      const resumeTask = `【用户拍板决定】${decisionNote}`;
      const dispatch = ctx.desk.dispatchWorker({
        topicId: item.topicId,
        task: resumeTask,
        prompt: resumeTask,
        workerSessionId: item.workerSessionId,
        requestedBy: "secretary",
        approvalConfirmed: true,
      });
      if (!dispatch.accepted) {
        if (dispatch.code === "worker_human_taken_over") {
          return { status: 409, code: "worker_human_taken_over" };
        }
        if (dispatch.code === "topic_not_found") {
          return { status: 409, code: "topic_not_found" };
        }
        return { status: 409, code: "attention_not_open" };
      }
      const resolved = ctx.store.resolveAttentionItem(attentionId, "resolved");
      if (!resolved) return { status: 404, code: "attention_not_found" };
      const worker = ctx.store.getWorkerSession(dispatch.workerSessionId);
      setAutoRetryCount(ctx.db, dispatch.workerSessionId, 0);
      launchTarget = {
        workerSessionId: dispatch.workerSessionId,
        task: resumeTask,
        topicId: item.topicId,
      };
      return {
        status: 200,
        data: { attentionItem: resolved, workerSession: worker },
      };
    }

    if (item.type === "STALLED_OR_ERROR" && decision === "approve") {
      const originalTask =
        typeof item.payload.originalTask === "string" && item.payload.originalTask.trim()
          ? item.payload.originalTask.trim()
          : "请继续完成此前中断的主题任务。";
      const dispatch = ctx.desk.dispatchWorker({
        topicId: item.topicId,
        task: originalTask,
        prompt: originalTask,
        ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
        requestedBy: "secretary",
        approvalConfirmed: true,
      });
      if (!dispatch.accepted) {
        if (dispatch.code === "worker_human_taken_over") {
          return { status: 409, code: "worker_human_taken_over" };
        }
        if (dispatch.code === "topic_not_found") {
          return { status: 409, code: "topic_not_found" };
        }
        return { status: 409, code: "attention_not_open" };
      }
      const resolved = ctx.store.resolveAttentionItem(attentionId, "resolved");
      if (!resolved) return { status: 404, code: "attention_not_found" };
      const worker = ctx.store.getWorkerSession(dispatch.workerSessionId);
      setAutoRetryCount(ctx.db, dispatch.workerSessionId, 0);
      launchTarget = {
        workerSessionId: dispatch.workerSessionId,
        task: originalTask,
        topicId: item.topicId,
      };
      return {
        status: 200,
        data: { attentionItem: resolved, workerSession: worker },
      };
    }

    if (item.type === "APPROVAL_DISPATCH" && decision === "approve") {
      const task =
        typeof item.payload.prompt === "string" && item.payload.prompt.trim()
          ? item.payload.prompt
          : typeof item.payload.taskPrompt === "string" && item.payload.taskPrompt.trim()
            ? item.payload.taskPrompt
            : typeof item.payload.task === "string" && item.payload.task.trim()
              ? item.payload.task
              : "执行已确认的主题任务";
      const lifecycleMode =
        item.payload.lifecycleMode === "long_running" ? "long_running" : "ephemeral";
      const dispatch = ctx.desk.dispatchWorker({
        topicId: item.topicId,
        task,
        ...(typeof item.payload.brief === "string" ? { brief: item.payload.brief } : {}),
        lifecycleMode,
        ...(typeof item.payload.stage === "string" ? { stage: item.payload.stage } : {}),
        ...(typeof item.payload.originSessionId === "string"
          ? { originSessionId: item.payload.originSessionId }
          : {}),
        ...(typeof item.payload.originMessageId === "string"
          ? { originMessageId: item.payload.originMessageId }
          : {}),
        ...(typeof item.payload.originText === "string"
          ? { originText: item.payload.originText }
          : {}),
        ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
        requestedBy: "secretary",
        approvalConfirmed: true,
      });
      if (!dispatch.accepted) {
        if (dispatch.code === "worker_human_taken_over") {
          return { status: 409, code: "worker_human_taken_over" };
        }
        if (dispatch.code === "topic_not_found") {
          return { status: 409, code: "topic_not_found" };
        }
        return { status: 409, code: "attention_not_open" };
      }
      const resolved = ctx.store.resolveAttentionItem(attentionId, "resolved");
      if (!resolved) return { status: 404, code: "attention_not_found" };
      const worker = ctx.store.getWorkerSession(dispatch.workerSessionId);
      launchTarget = {
        workerSessionId: dispatch.workerSessionId,
        task,
        topicId: item.topicId,
      };
      return {
        status: 200,
        data: { attentionItem: resolved, workerSession: worker },
      };
    }

    const nextStatus = decision === "cancel" || decision === "dismiss" ? "dismissed" : "resolved";
    const updated = ctx.store.resolveAttentionItem(attentionId, nextStatus);
    if (!updated) return { status: 404, code: "attention_not_found" };
    const worker = updated.workerSessionId
      ? ctx.store.getWorkerSession(updated.workerSessionId)
      : null;
    return {
      status: 200,
      data: { attentionItem: updated, workerSession: worker },
    };
  });

  if (result.status === 200) {
    if (
      result.data.attentionItem.type === "APPROVAL_DISPATCH" &&
      result.data.attentionItem.status === "dismissed"
    ) {
      const canceledTopic = ctx.store.transaction(
        () => ctx.store.getTopic(result.data.attentionItem.topicId),
        "BEGIN",
      );
      const canceledTopicTitle = canceledTopic?.title ?? result.data.attentionItem.topicId;
      const p = result.data.attentionItem.payload;
      const canceledBrief =
        typeof p.brief === "string"
          ? p.brief
          : typeof p.task === "string"
            ? p.task.slice(0, 60)
            : "派活请求";
      ctx.enqueueDeskUpdate(`cancel:${result.data.attentionItem.id}`, {
        kind: "dispatch_canceled",
        wakeSecretary: false,
        topicId: result.data.attentionItem.topicId,
        topicTitle: canceledTopicTitle,
        workerSessionId: result.data.attentionItem.workerSessionId,
        workerName: result.data.workerSession?.name ?? null,
        summary: `用户取消了对主题「${canceledTopicTitle}」的派活确认（${canceledBrief}）。`,
        blocker: null,
        timestamp: new Date().toISOString(),
      });
    }
    ctx.emitUpdate("attention_updated", {
      topicId: result.data.attentionItem.topicId,
      workerSessionId: result.data.workerSession?.id ?? null,
      attentionItemId: result.data.attentionItem.id,
    });
    if (launchTarget) {
      const target = launchTarget;
      setImmediate(() =>
        ctx.runGuarded("worker_background_resume", () =>
          ctx.runWorkerInBackground(target.workerSessionId, target.task),
        ),
      );
    }
  }
  return result;
}

export function handBackWorkerOp(
  ctx: DeskRuntimeContext,
  workerId: string,
):
  | { status: 200; workerSession: WorkerSession }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "not_taken_over" } {
  const handbackContext = ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(workerId);
    if (!worker) return null;
    const topic = ctx.store.getTopic(worker.topicId);
    const msgs = ctx.store.listMessages(workerId);
    return { worker, topic, msgs };
  }, "BEGIN");

  const res = ctx.desk.handBackWorker(workerId);
  if (!res.accepted) {
    return res.code === "worker_not_found"
      ? { status: 404, code: "worker_not_found" }
      : { status: 409, code: "not_taken_over" };
  }
  const baselineId = ctx.store.transaction(() => {
    const prev = getTakeoverBaseline(ctx.db, workerId);
    clearTakeoverBaseline(ctx.db, workerId);
    setAutoRetryCount(ctx.db, workerId, 0);
    return prev;
  });

  const worker = ctx.store.transaction(() => ctx.store.getWorkerSession(workerId), "BEGIN");
  if (!worker) return { status: 404, code: "worker_not_found" };

  if (handbackContext) {
    const allMsgs = handbackContext.msgs;
    const baseIdx = baselineId ? allMsgs.findIndex((m) => m.id === baselineId) : -1;
    const takeoverMsgs = baseIdx >= 0 ? allMsgs.slice(baseIdx + 1) : allMsgs.slice(-6);
    const recentUsers = takeoverMsgs
      .filter((m) => m.author === "user")
      .slice(-4)
      .map((m) => m.text.replace(/\s+/g, " ").trim().slice(0, 70))
      .filter(Boolean);
    const recentBot = takeoverMsgs
      .filter((m) => m.author === "bot")
      .slice(-1)
      .map((m) =>
        m.text
          .replace(/\s+/g, " ")
          .trim()
          .replace(/[。！!;；]+$/u, "")
          .slice(0, 90),
      );
    const rawSummary = [
      recentUsers.length > 0 ? `旁路约束/指令：${recentUsers.join(" | ")}` : "用户已结束旁路接管",
      recentBot.length > 0 ? `处理结果：${recentBot[0]}` : "",
    ]
      .filter(Boolean)
      .join("；");
    const summary = [...rawSummary].slice(0, 350).join("");
    const topicTitle = handbackContext.topic?.title ?? worker.topicId;

    ctx.enqueueDeskUpdate(`worker:${worker.id}`, {
      kind: "worker_handback",
      wakeSecretary: true,
      topicId: worker.topicId,
      topicTitle,
      workerSessionId: worker.id,
      workerName: worker.name,
      summary,
      blocker: null,
      timestamp: new Date().toISOString(),
    });
  }

  ctx.emitUpdate("worker_updated", {
    topicId: worker.topicId,
    threadId: worker.id,
    workerSessionId: worker.id,
  });
  return { status: 200, workerSession: worker };
}

export function stopWorkerOp(
  ctx: DeskRuntimeContext,
  workerId: string,
):
  | { status: 200; workerSession: WorkerSession }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "worker_human_taken_over" } {
  const res = ctx.desk.stopWorker(workerId);
  if (!res.accepted) {
    return res.code === "worker_not_found"
      ? { status: 404, code: "worker_not_found" }
      : { status: 409, code: "worker_human_taken_over" };
  }
  const active = ctx.activeWorkers.get(workerId);
  if (active) {
    active.watchdog?.dispose();
    active.controller.abort();
    ctx.activeWorkers.delete(workerId);
  }
  ctx.store.transaction(() => {
    const activeRunId = ctx.store.getActiveRunId(workerId);
    if (activeRunId) {
      ctx.store.failDeskRun(workerId, activeRunId, "interrupted");
    }
  });
  const worker = ctx.store.transaction(() => ctx.store.getWorkerSession(workerId), "BEGIN");
  if (!worker) return { status: 404, code: "worker_not_found" };
  ctx.emitUpdate("worker_updated", {
    topicId: worker.topicId,
    threadId: worker.id,
    workerSessionId: worker.id,
  });
  return { status: 200, workerSession: worker };
}
