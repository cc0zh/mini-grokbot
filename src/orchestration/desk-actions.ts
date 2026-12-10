import type { DatabaseSync } from "node:sqlite";
import {
  type AttentionItem,
  type CapabilityPackId,
  type DeskResolveAttentionDecision,
  type DeskResolveAttentionResponse,
  type TaskLifecycleMode,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
} from "../contracts/index.js";
import { AttentionPolicy } from "../governance/execution-policies.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import { bumpThreadEpoch, setAutoRetryCount } from "../state/runtime-state.js";
import { ensureTaskMeta, updateTaskMeta, validateTaskStage } from "../state/task-meta.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { type ApprovalPolicySlot, DefaultApprovalPolicySlot } from "./session-slots.js";

const DEFAULT_APPROVAL_POLICY = new DefaultApprovalPolicySlot();

export interface DispatchWorkerPolicyOptions {
  approvalPolicy?: ApprovalPolicySlot;
  activeRunThreadIds?: ReadonlySet<string>;
  activeHumanTurnWorkerIds?: ReadonlySet<string>;
  focusLeaseActive?: boolean;
}

export type DispatchWorkerResult =
  | { accepted: true; workerSessionId: string; workerState: "running" }
  | {
      accepted: false;
      code:
        | "topic_not_found"
        | "worker_not_found"
        | "cross_topic_denied"
        | "worker_human_busy"
        | "worker_running";
    }
  | { accepted: false; code: "approval_required"; attentionItemId: string };

export interface TopicSummaryView {
  id: string;
  title: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch: boolean;
  workers: Array<{
    id: string;
    name: string;
    workerState: WorkerState;
    lastReceipt: WorkerReceipt | null;
  }>;
}

export function listTopicsSummary(store: CommandDeskStore): TopicSummaryView[] {
  return store.transaction(() => {
    const topics = store.listTopics();
    return topics.map((topic) => ({
      id: topic.id,
      title: topic.title,
      capabilityPackIds: topic.capabilityPackIds,
      autoDispatch: topic.autoDispatch,
      workers: store.listWorkerSessions(topic.id).map((worker) => ({
        id: worker.id,
        name: worker.name,
        workerState: worker.workerState,
        lastReceipt: worker.lastReceipt,
      })),
    }));
  }, "BEGIN");
}

export function dispatchWorker(
  db: DatabaseSync,
  store: CommandDeskStore,
  input: {
    topicId: string;
    task?: string;
    prompt?: string;
    brief?: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    workerName?: string;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string;
    originSessionId?: string;
    originMessageId?: string;
    originText?: string;
    requestedBy: "secretary" | "schedule";
    approvalConfirmed?: boolean;
    extraPayload?: Record<string, unknown>;
  },
  options?: DispatchWorkerPolicyOptions,
): DispatchWorkerResult {
  return store.transaction(() => {
    const topic = store.getTopic(input.topicId);
    if (!topic) return { accepted: false, code: "topic_not_found" };

    const effectivePrompt = (input.prompt ?? input.task ?? "").trim() || "执行主题任务";
    const rawBrief = (input.brief ?? "").trim();
    const effectiveBrief = rawBrief ? [...rawBrief].slice(0, 30).join("") : undefined;

    const secretary = store.ensureSecretarySession();
    const parentId = input.originSessionId ?? secretary.id;
    const topicWorkers = store.listWorkerSessions(input.topicId);
    let targetWorker: WorkerSession | null = null;
    const activeHumanWorkerIds =
      options?.activeHumanTurnWorkerIds ?? store.listActiveHumanWorkerIds();
    const activeRunThreadIds = options?.activeRunThreadIds ?? store.listActiveRunThreadIds();
    if (input.workerSessionId) {
      targetWorker = store.getWorkerSession(input.workerSessionId);
      if (!targetWorker) return { accepted: false, code: "worker_not_found" };
      if (targetWorker.topicId !== input.topicId) {
        return { accepted: false, code: "cross_topic_denied" };
      }
      if (activeHumanWorkerIds.has(targetWorker.id)) {
        return { accepted: false, code: "worker_human_busy" };
      }
      if (targetWorker.workerState === "running" || activeRunThreadIds.has(targetWorker.id)) {
        return { accepted: false, code: "worker_running" };
      }
    } else if (input.requestedBy === "secretary") {
      const indexMap = new Map(topicWorkers.map((w, idx) => [w.id, idx]));
      const candidates = topicWorkers
        .filter(
          (w) =>
            (w.workerState === "idle" || w.workerState === "done") &&
            !options?.activeRunThreadIds?.has(w.id) &&
            !options?.activeHumanTurnWorkerIds?.has(w.id) &&
            !store.getActiveRunId(w.id),
        )
        .sort((a, b) => {
          const cmp = b.updatedAt.localeCompare(a.updatedAt);
          return cmp !== 0 ? cmp : (indexMap.get(b.id) ?? 0) - (indexMap.get(a.id) ?? 0);
        });
      targetWorker = candidates[0] ?? null;
    }

    const approvalPolicy = options?.approvalPolicy ?? DEFAULT_APPROVAL_POLICY;
    const policyDecision = approvalPolicy.evaluateDispatch({
      topic,
      targetWorker,
      topicWorkers,
      requestedBy: input.requestedBy,
      ...(input.requiresApproval !== undefined ? { requiresApproval: input.requiresApproval } : {}),
      ...(input.approvalConfirmed !== undefined
        ? { approvalConfirmed: input.approvalConfirmed }
        : {}),
      ...(options?.focusLeaseActive !== undefined
        ? { focusLeaseActive: options.focusLeaseActive }
        : {}),
      activeHumanTurnWorkerIds: activeHumanWorkerIds,
    });
    if (policyDecision === "deny") {
      return { accepted: false, code: "worker_human_busy" };
    }
    if (policyDecision === "require_approval") {
      const item = store.createAttentionItem({
        type: "APPROVAL_DISPATCH",
        topicId: topic.id,
        workerSessionId: targetWorker?.id ?? null,
        payload: {
          requestedBy: input.requestedBy,
          task: effectivePrompt,
          prompt: effectivePrompt,
          ...(effectiveBrief ? { brief: effectiveBrief } : {}),
          ...(input.lifecycleMode ? { lifecycleMode: input.lifecycleMode } : {}),
          ...(input.stage ? { stage: input.stage } : {}),
          originSessionId: parentId,
          ...(input.originMessageId ? { originMessageId: input.originMessageId } : {}),
          ...(input.originText ? { originText: input.originText } : {}),
          ...input.extraPayload,
        },
      });
      return { accepted: false, code: "approval_required", attentionItemId: item.id };
    }

    const wasExistingWorker = Boolean(targetWorker);
    if (!targetWorker) {
      targetWorker = store.createWorkerSession({
        topicId: topic.id,
        name: input.workerName ?? effectiveBrief ?? `${topic.title}-Task`,
        parentThreadId: parentId,
        workerState: "running",
      });
    } else {
      targetWorker = store.updateWorkerState(targetWorker.id, "running");
      if (!targetWorker) return { accepted: false, code: "worker_not_found" };
    }

    const stageValidation = validateTaskStage(topic.stages, input.stage);
    const initialStage =
      stageValidation.ok && stageValidation.stage !== undefined
        ? stageValidation.stage
        : (topic.stages[0] ?? null);

    ensureTaskMeta(db, {
      taskId: targetWorker.id,
      ...(input.lifecycleMode ? { lifecycleMode: input.lifecycleMode } : {}),
      stage: initialStage,
      originSessionId: parentId,
      originMessageId: input.originMessageId ?? null,
      originText: input.originText ?? effectivePrompt,
    });
    if (
      wasExistingWorker &&
      input.stage !== undefined &&
      stageValidation.ok &&
      stageValidation.stage
    ) {
      updateTaskMeta(db, topic.stages, targetWorker.id, { stage: stageValidation.stage });
    }

    store.appendUserMessage(targetWorker.id, effectivePrompt);
    return {
      accepted: true,
      workerSessionId: targetWorker.id,
      workerState: "running",
    };
  });
}

export function recordWorkerReceipt(
  store: CommandDeskStore,
  workerSessionId: string,
  rawReceipt: unknown,
  options: { emitAttention?: boolean; extraPayload?: Record<string, unknown> } = {},
): { worker: WorkerSession; receipt: WorkerReceipt; attentionItem?: AttentionItem } | null {
  const receipt = workerReceiptSchema.parse(rawReceipt);
  return store.transaction(() => {
    const nextState: WorkerState =
      receipt.status === "done"
        ? "done"
        : receipt.status === "waiting_user"
          ? "waiting_user"
          : "stalled";
    const worker = store.saveWorkerReceipt(workerSessionId, receipt, nextState);
    if (!worker) return null;

    const payload: Record<string, unknown> = {
      status: receipt.status,
      summary: receipt.summary,
      ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
      ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
      ...(receipt.changedFiles?.length ? { changedFiles: receipt.changedFiles } : {}),
      ...(receipt.verification ? { verification: receipt.verification } : {}),
      ...(receipt.unverified ? { unverified: receipt.unverified } : {}),
      ...options.extraPayload,
    };
    const plan = AttentionPolicy.decideMutations({
      kind: "worker_receipt",
      receiptStatus: receipt.status,
      emitAttention: options.emitAttention,
      payload,
    });
    for (const dismissType of plan.dismissTypes) {
      store.resolveOpenAttentionForWorker(worker.id, dismissType, "dismissed");
    }
    if (!plan.create) {
      return { worker, receipt };
    }
    const attentionItem = store.createAttentionItem({
      type: plan.create.type,
      topicId: worker.topicId,
      workerSessionId: worker.id,
      payload: plan.create.payload,
    });
    return { worker, receipt, attentionItem };
  });
}

export function getWorkerReceipt(
  store: CommandDeskStore,
  workerSessionId: string,
): {
  workerSessionId: string;
  topicId: string;
  workerState: WorkerState;
  receipt: WorkerReceipt | null;
} | null {
  return store.transaction(() => {
    const worker = store.getWorkerSession(workerSessionId);
    if (!worker) return null;
    return {
      workerSessionId: worker.id,
      topicId: worker.topicId,
      workerState: worker.workerState,
      receipt: worker.lastReceipt,
    };
  }, "BEGIN");
}

function mapDispatchFailure(code: Exclude<DispatchWorkerResult, { accepted: true }>["code"]): {
  status: 409;
  code: "attention_not_open" | "worker_human_busy" | "worker_running" | "topic_not_found";
} {
  if (code === "worker_human_busy") return { status: 409, code: "worker_human_busy" };
  if (code === "worker_running") return { status: 409, code: "worker_running" };
  if (code === "topic_not_found") return { status: 409, code: "topic_not_found" };
  return { status: 409, code: "attention_not_open" };
}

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
      code: "attention_not_open" | "worker_human_busy" | "worker_running" | "topic_not_found";
    } {
  let launchTarget: { workerSessionId: string; task: string; topicId: string } | undefined;

  const result = ctx.store.transaction<
    | { status: 200; data: DeskResolveAttentionResponse }
    | { status: 404; code: "attention_not_found" }
    | {
        status: 409;
        code: "attention_not_open" | "worker_human_busy" | "worker_running" | "topic_not_found";
      }
  >(() => {
    const item = ctx.store.getAttentionItem(attentionId);
    if (!item) return { status: 404, code: "attention_not_found" };
    if (item.status !== "open") return { status: 409, code: "attention_not_open" };

    const tryResumeAndResolve = (
      resumeTask: string,
      opts: {
        workerSessionId?: string;
        resolveStatus?: "resolved" | "dismissed";
        resetRetry?: boolean;
        beforeResolve?: () => void;
        dispatchExtra?: Partial<Parameters<typeof dispatchWorker>[2]>;
      },
    ) => {
      const dispatch = dispatchWorker(ctx.db, ctx.store, {
        topicId: item.topicId,
        task: resumeTask,
        prompt: resumeTask,
        ...(opts.workerSessionId ? { workerSessionId: opts.workerSessionId } : {}),
        requestedBy: "secretary",
        approvalConfirmed: true,
        ...opts.dispatchExtra,
      });
      if (!dispatch.accepted) return mapDispatchFailure(dispatch.code);
      opts.beforeResolve?.();
      const resolved = ctx.store.resolveAttentionItem(
        attentionId,
        opts.resolveStatus ?? "resolved",
      );
      if (!resolved) return { status: 404 as const, code: "attention_not_found" as const };
      const worker = ctx.store.getWorkerSession(dispatch.workerSessionId);
      if (opts.resetRetry) setAutoRetryCount(ctx.db, dispatch.workerSessionId, 0);
      launchTarget = {
        workerSessionId: dispatch.workerSessionId,
        task: resumeTask,
        topicId: item.topicId,
      };
      return { status: 200 as const, data: { attentionItem: resolved, workerSession: worker } };
    };

    if (item.type === "NEED_DECISION" && decision === "resolve" && item.workerSessionId) {
      const decisionNote =
        note?.trim() ||
        (Array.isArray(item.payload.options) && typeof item.payload.options[0] === "string"
          ? item.payload.options[0]
          : "请按推荐方案继续推进并完成主题任务。");
      return tryResumeAndResolve(`【用户拍板决定】${decisionNote}`, {
        workerSessionId: item.workerSessionId,
        resetRetry: true,
      });
    }

    if (item.type === "STALLED_OR_ERROR" && decision === "approve") {
      const originalTask =
        typeof item.payload.originalTask === "string" && item.payload.originalTask.trim()
          ? item.payload.originalTask.trim()
          : "请继续完成此前中断的主题任务。";
      return tryResumeAndResolve(originalTask, {
        ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
        resetRetry: true,
      });
    }

    if (item.type === "APPROVAL_DISPATCH" && decision === "approve") {
      const baseTask =
        typeof item.payload.prompt === "string" && item.payload.prompt.trim()
          ? item.payload.prompt
          : typeof item.payload.taskPrompt === "string" && item.payload.taskPrompt.trim()
            ? item.payload.taskPrompt
            : typeof item.payload.task === "string" && item.payload.task.trim()
              ? item.payload.task
              : "执行已确认的主题任务";
      const trimmedNote = note?.trim();
      const task = trimmedNote ? `${baseTask}\n\n【审批补充要求】${trimmedNote}` : baseTask;
      const lifecycleMode =
        item.payload.lifecycleMode === "long_running" ? "long_running" : "ephemeral";
      return tryResumeAndResolve(task, {
        ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
        dispatchExtra: {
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
        },
      });
    }

    if (item.type === "READY_FOR_REVIEW" && decision === "reject" && item.workerSessionId) {
      const rejectNote = note?.trim() || "验收未通过，请结合反馈修正并重新验证。";
      const topic = ctx.store.getTopic(item.topicId);
      if (!topic) return { status: 409, code: "topic_not_found" };
      const workerId = item.workerSessionId;
      return tryResumeAndResolve(`【用户打回重做】${rejectNote}`, {
        workerSessionId: workerId,
        resolveStatus: "dismissed",
        resetRetry: true,
        beforeResolve: () =>
          updateTaskMeta(ctx.db, topic.stages, workerId, {
            bounce: true,
            note: `打回重做：${rejectNote}`,
          }),
      });
    }

    if (item.type === "READY_FOR_REVIEW" && decision === "resolve" && item.workerSessionId) {
      const topic = ctx.store.getTopic(item.topicId);
      if (topic) {
        updateTaskMeta(ctx.db, topic.stages, item.workerSessionId, {
          markDone: true,
          note: note?.trim() ? `验收通过：${note.trim()}` : "用户已验收通过",
        });
      }
    }

    const nextStatus =
      decision === "cancel" || decision === "dismiss" || decision === "reject"
        ? "dismissed"
        : "resolved";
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

export function stopWorkerOp(
  ctx: DeskRuntimeContext,
  workerId: string,
):
  | { status: 200; workerSession: WorkerSession }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "worker_human_busy" } {
  const stopped = ctx.store.transaction(() => {
    const target = ctx.store.getWorkerSession(workerId);
    if (!target)
      return { ok: false as const, status: 404 as const, code: "worker_not_found" as const };
    if (ctx.store.isHumanRunning(workerId)) {
      return { ok: false as const, status: 409 as const, code: "worker_human_busy" as const };
    }
    bumpThreadEpoch(ctx.db, workerId);
    ctx.store.updateWorkerState(workerId, "paused");
    ctx.store.failAllRunningRuns(workerId, "interrupted");
    return { ok: true as const };
  });
  if (!stopped.ok) {
    return stopped.status === 404
      ? { status: 404, code: "worker_not_found" }
      : { status: 409, code: "worker_human_busy" };
  }
  ctx.liveHandles.abort(workerId, new Error("worker_stopped"));
  const worker = ctx.store.transaction(() => ctx.store.getWorkerSession(workerId), "BEGIN");
  if (!worker) return { status: 404, code: "worker_not_found" };
  ctx.emitUpdate("worker_updated", {
    topicId: worker.topicId,
    threadId: worker.id,
    workerSessionId: worker.id,
  });
  return { status: 200, workerSession: worker };
}

export { steerWorkerOp } from "./session-mailbox.js";
