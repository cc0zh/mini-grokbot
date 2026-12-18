import type {
  AttentionItem,
  DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type { DeskResolveAttentionResponse } from "../../shared/http.js";
import { dispatchWorker } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { DispatchWorkerResult } from "./driver-port.js";
import { enqueueParentNotice } from "./session-mailbox.js";
import { canResumeHumanDecisionInTx } from "./session-settlement.js";
import type { ApprovalDispatchPayload } from "./session-types.js";
import { settleHumanAttentionAskRelayInTx } from "./worker-lifecycle.js";

type ResolveAttentionResult =
  | { status: 200; data: DeskResolveAttentionResponse }
  | { status: 404; code: "attention_not_found" }
  | {
      status: 409;
      code: "attention_not_open" | "worker_human_busy" | "worker_running" | "topic_not_found";
    };

function mapDispatchFailure(code: Exclude<DispatchWorkerResult, { accepted: true }>["code"]): {
  status: 409;
  code: "attention_not_open" | "worker_human_busy" | "worker_running" | "topic_not_found";
} {
  if (code === "worker_human_busy") return { status: 409, code: "worker_human_busy" };
  if (code === "worker_running") return { status: 409, code: "worker_running" };
  if (code === "topic_not_found") return { status: 409, code: "topic_not_found" };
  return { status: 409, code: "attention_not_open" };
}

function extractApprovalTaskText(payload: ApprovalDispatchPayload, note?: string): string {
  const candidates = [payload.prompt, payload.taskPrompt, payload.task];
  const baseTask =
    candidates.find((v): v is string => typeof v === "string" && v.trim().length > 0) ??
    "执行已确认的主题任务";
  const trimmedNote = note?.trim();
  return trimmedNote ? `${baseTask}\n\n【审批补充要求】${trimmedNote}` : baseTask;
}

function buildApprovalDispatchExtra(
  payload: ApprovalDispatchPayload,
): Partial<Parameters<typeof dispatchWorker>[1]> {
  return {
    ...(payload.brief ? { brief: payload.brief } : {}),
    lifecycleMode: payload.lifecycleMode === "long_running" ? "long_running" : "ephemeral",
    ...(payload.stage ? { stage: payload.stage } : {}),
    ...(payload.originSessionId ? { originSessionId: payload.originSessionId } : {}),
    ...(payload.originMessageId ? { originMessageId: payload.originMessageId } : {}),
    ...(payload.originText ? { originText: payload.originText } : {}),
    ...(payload.skills && payload.skills.length > 0 ? { skills: payload.skills } : {}),
  };
}

function resolveResumePlan(
  ctx: DeskRuntimeContext,
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  note?: string,
):
  | {
      kind: "resume";
      task: string;
      workerSessionId?: string;
      resolveStatus?: "resolved" | "dismissed";
      resetRetry?: boolean;
      beforeResolve?: () => void;
      dispatchExtra?: Partial<Parameters<typeof dispatchWorker>[1]>;
    }
  | { kind: "error"; result: ResolveAttentionResult }
  | { kind: "close" } {
  if (item.type === "NEED_DECISION" && decision === "resolve" && item.workerSessionId) {
    if (!canResumeHumanDecisionInTx(ctx.store, item.workerSessionId, item.id)) {
      return { kind: "error", result: { status: 409, code: "attention_not_open" } };
    }
    const fallback =
      Array.isArray(item.payload.options) && typeof item.payload.options[0] === "string"
        ? item.payload.options[0]
        : "请按推荐方案继续推进并完成主题任务。";
    return {
      kind: "resume",
      task: `【用户拍板决定】${note?.trim() || fallback}`,
      workerSessionId: item.workerSessionId,
      resetRetry: true,
    };
  }
  if (item.type === "STALLED_OR_ERROR" && decision === "approve") {
    const originalTask =
      typeof item.payload.originalTask === "string" && item.payload.originalTask.trim()
        ? item.payload.originalTask.trim()
        : "请继续完成此前中断的主题任务。";
    return {
      kind: "resume",
      task: originalTask,
      ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
      resetRetry: true,
    };
  }
  if (item.type === "APPROVAL_DISPATCH" && decision === "approve") {
    return {
      kind: "resume",
      task: extractApprovalTaskText(item.payload, note),
      ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
      dispatchExtra: buildApprovalDispatchExtra(item.payload),
    };
  }
  if (item.type === "READY_FOR_REVIEW" && decision === "reject" && item.workerSessionId) {
    const rejectNote = note?.trim() || "验收未通过，请结合反馈修正并重新验证。";
    const topic = ctx.store.getTopic(item.topicId);
    if (!topic) return { kind: "error", result: { status: 409, code: "topic_not_found" } };
    const workerId = item.workerSessionId;
    return {
      kind: "resume",
      task: `【用户打回重做】${rejectNote}`,
      workerSessionId: workerId,
      resolveStatus: "dismissed",
      resetRetry: true,
      beforeResolve: () =>
        ctx.store.tasks.update([], workerId, {
          bounce: true,
          note: `打回重做：${rejectNote}`,
        }),
    };
  }
  return { kind: "close" };
}

function enqueueCanceledDispatchNotice(
  ctx: DeskRuntimeContext,
  data: DeskResolveAttentionResponse,
): void {
  const item = data.attentionItem;
  if (item.type !== "APPROVAL_DISPATCH" || item.status !== "dismissed") return;
  const canceledTopic = ctx.store.transaction(() => ctx.store.getTopic(item.topicId), "BEGIN");
  const canceledTopicTitle = canceledTopic?.title ?? item.topicId;
  const p = item.payload;
  const canceledBrief =
    typeof p.brief === "string"
      ? p.brief
      : typeof p.task === "string"
        ? p.task.slice(0, 60)
        : "派活请求";
  enqueueParentNotice(ctx, `cancel:${item.id}`, {
    kind: "dispatch_canceled",
    wakeSecretary: false,
    topicId: item.topicId,
    topicTitle: canceledTopicTitle,
    workerSessionId: item.workerSessionId,
    workerName: data.workerSession?.name ?? null,
    summary: `用户取消了对主题「${canceledTopicTitle}」的派活确认（${canceledBrief}）。`,
    blocker: null,
    timestamp: new Date().toISOString(),
  });
}

function assignApprovedDispatchSkills(
  ctx: DeskRuntimeContext,
  item: AttentionItem,
  workerSessionId: string,
): void {
  if (item.type === "APPROVAL_DISPATCH" && item.payload.skills && item.payload.skills.length > 0) {
    ctx.skillSessions?.assignSkills(workerSessionId, item.payload.skills);
  }
}

function buildDispatchedLaunchTarget(
  dispatch: Extract<DispatchWorkerResult, { accepted: true }>,
  fallbackTask: string,
  topicId: string,
): { workerSessionId: string; task: string; topicId: string } {
  return {
    workerSessionId: dispatch.workerSessionId,
    task: dispatch.dispatchedPrompt ?? fallbackTask,
    topicId,
  };
}

export function resolveAttentionItemOp(
  ctx: DeskRuntimeContext,
  attentionId: string,
  decision: DeskResolveAttentionDecision,
  note?: string,
): ResolveAttentionResult {
  let launchTarget: { workerSessionId: string; task: string; topicId: string } | undefined;

  const result = ctx.store.transaction<ResolveAttentionResult>(() => {
    const item = ctx.store.getAttentionItem(attentionId);
    if (!item) return { status: 404, code: "attention_not_found" };
    if (item.status !== "open") return { status: 409, code: "attention_not_open" };

    const plan = resolveResumePlan(ctx, item, decision, note);
    if (plan.kind === "error") return plan.result;
    if (plan.kind === "resume") {
      const dispatch = dispatchWorker(ctx.store, {
        topicId: item.topicId,
        task: plan.task,
        prompt: plan.task,
        ...(plan.workerSessionId ? { workerSessionId: plan.workerSessionId } : {}),
        requestedBy: "secretary",
        approvalConfirmed: true,
        ...plan.dispatchExtra,
      });
      if (!dispatch.accepted) return mapDispatchFailure(dispatch.code);
      plan.beforeResolve?.();
      settleHumanAttentionAskRelayInTx(
        ctx.store,
        item,
        decision,
        note?.trim() || plan.task.replace(/^【用户拍板决定】/, ""),
      );
      const resolved = ctx.store.resolveAttentionItem(
        attentionId,
        plan.resolveStatus ?? "resolved",
      );
      if (!resolved) return { status: 404, code: "attention_not_found" };
      const worker = ctx.store.getWorkerSession(dispatch.workerSessionId);
      if (plan.resetRetry) ctx.store.mailbox.setAutoRetryCount(dispatch.workerSessionId, 0);
      ctx.store.afterCommit(() =>
        assignApprovedDispatchSkills(ctx, item, dispatch.workerSessionId),
      );
      launchTarget = buildDispatchedLaunchTarget(dispatch, plan.task, item.topicId);
      return { status: 200, data: { attentionItem: resolved, workerSession: worker } };
    }

    if (item.type === "READY_FOR_REVIEW" && decision === "resolve" && item.workerSessionId) {
      const topic = ctx.store.getTopic(item.topicId);
      if (topic) {
        ctx.store.tasks.update([], item.workerSessionId, {
          markDone: true,
          note: note?.trim() ? `验收通过：${note.trim()}` : "用户已验收通过",
        });
      }
    }
    const nextStatus =
      decision === "cancel" || decision === "dismiss" || decision === "reject"
        ? "dismissed"
        : "resolved";
    settleHumanAttentionAskRelayInTx(ctx.store, item, decision, note?.trim());
    const updated = ctx.store.resolveAttentionItem(attentionId, nextStatus);
    if (!updated) return { status: 404, code: "attention_not_found" };
    const worker = updated.workerSessionId
      ? ctx.store.getWorkerSession(updated.workerSessionId)
      : null;
    return { status: 200, data: { attentionItem: updated, workerSession: worker } };
  });

  if (result.status === 200) {
    ctx.store.afterCommit(() => {
      enqueueCanceledDispatchNotice(ctx, result.data);
      ctx.emitUpdate("attention_updated", {
        topicId: result.data.attentionItem.topicId,
        workerSessionId: result.data.workerSession?.id ?? null,
        attentionItemId: result.data.attentionItem.id,
      });
      if (launchTarget) {
        const target = launchTarget;
        setImmediate(() =>
          ctx.runGuarded("worker_background_resume", () =>
            ctx.spawnDelegatedTurn(target.workerSessionId, target.task, "secretary"),
          ),
        );
      }
    });
  }
  return result;
}
