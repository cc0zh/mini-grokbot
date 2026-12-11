import {
  type ApprovalDispatchPayload,
  type AttentionItem,
  type CapabilityPackId,
  type DispatchWorkerResult,
  type EpochFenceToken,
  mintEpochFenceToken,
  type TaskLifecycleMode,
  type TopicSummaryView,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
} from "../contracts/index.js";
import {
  AttentionPolicy,
  DispatchPolicy,
  type ReceiptAttentionPayload,
} from "../governance/execution-policies.js";
import type { DeskStore } from "../state/desk-store.js";
import type { SessionStore } from "../state/session-store.js";
import { validateTaskStage } from "../state/task-meta.js";
import type { DeskRuntimeContext } from "./desk-types.js";

export interface DispatchWorkerPolicyOptions {
  activeRunThreadIds?: ReadonlySet<string>;
  activeHumanTurnWorkerIds?: ReadonlySet<string>;
  focusLeaseActive?: boolean;
}

export function listTopicsSummary(store: SessionStore): TopicSummaryView[] {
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

function isAutoDispatchEligibleWorker(
  worker: WorkerSession,
  store: SessionStore,
  options: DispatchWorkerPolicyOptions | undefined,
): boolean {
  return (
    (worker.workerState === "idle" || worker.workerState === "done") &&
    !worker.activeSnapshotId &&
    worker.depth <= 1 &&
    !options?.activeRunThreadIds?.has(worker.id) &&
    !options?.activeHumanTurnWorkerIds?.has(worker.id) &&
    !store.getActiveRunId(worker.id)
  );
}

function selectTargetWorkerForDispatch(params: {
  store: SessionStore;
  topicId: string;
  requestedBy: "secretary" | "schedule";
  workerSessionId: string | undefined;
  topicWorkers: WorkerSession[];
  activeHumanWorkerIds: ReadonlySet<string>;
  activeRunThreadIds: ReadonlySet<string>;
  options: DispatchWorkerPolicyOptions | undefined;
}):
  | { ok: true; worker: WorkerSession | null }
  | {
      ok: false;
      code: "worker_not_found" | "cross_topic_denied" | "worker_human_busy" | "worker_running";
    } {
  const {
    store,
    topicId,
    requestedBy,
    workerSessionId,
    topicWorkers,
    activeHumanWorkerIds,
    activeRunThreadIds,
    options,
  } = params;
  if (workerSessionId) {
    const target = store.getWorkerSession(workerSessionId);
    if (!target) return { ok: false, code: "worker_not_found" };
    if (target.topicId !== topicId) return { ok: false, code: "cross_topic_denied" };
    if (activeHumanWorkerIds.has(target.id)) return { ok: false, code: "worker_human_busy" };
    if (target.workerState === "running" || activeRunThreadIds.has(target.id)) {
      return { ok: false, code: "worker_running" };
    }
    return { ok: true, worker: target };
  }
  if (requestedBy !== "secretary") return { ok: true, worker: null };
  const indexMap = new Map(topicWorkers.map((w, idx) => [w.id, idx]));
  const candidates = topicWorkers
    .filter((w) => isAutoDispatchEligibleWorker(w, store, options))
    .sort((a, b) => {
      const cmp = b.updatedAt.localeCompare(a.updatedAt);
      return cmp !== 0 ? cmp : (indexMap.get(b.id) ?? 0) - (indexMap.get(a.id) ?? 0);
    });
  return { ok: true, worker: candidates[0] ?? null };
}

function resolveActivatedWorker(params: {
  store: DeskStore;
  topic: { id: string; title: string };
  targetWorker: WorkerSession | null;
  parentId: string;
  effectiveBrief: string | undefined;
  workerName: string | undefined;
  activeSnapshotId: string | null | undefined;
  depth: number | undefined;
  allowedPacks: readonly CapabilityPackId[] | null | undefined;
}): WorkerSession | null {
  const { store, topic, parentId } = params;
  if (params.targetWorker) {
    const updated = store.updateWorkerState(params.targetWorker.id, "running");
    if (!updated) return null;
    if (params.activeSnapshotId !== undefined || params.allowedPacks !== undefined) {
      return store.updateWorkerSnapshotBinding(updated.id, {
        ...(params.activeSnapshotId !== undefined
          ? { activeSnapshotId: params.activeSnapshotId }
          : {}),
        ...(params.allowedPacks !== undefined ? { allowedPacks: params.allowedPacks } : {}),
      });
    }
    return updated;
  }
  return store.createWorkerSession({
    topicId: topic.id,
    name: params.workerName ?? params.effectiveBrief ?? `${topic.title}-Task`,
    parentThreadId: parentId,
    workerState: "running",
    ...(params.depth !== undefined ? { depth: params.depth } : {}),
    ...(params.activeSnapshotId !== undefined ? { activeSnapshotId: params.activeSnapshotId } : {}),
    ...(params.allowedPacks !== undefined ? { allowedPacks: params.allowedPacks } : {}),
  });
}

function activateDispatchedWorker(params: {
  store: DeskStore;
  topic: { id: string; title: string; stages: string[] };
  targetWorker: WorkerSession | null;
  parentId: string;
  effectivePrompt: string;
  effectiveBrief: string | undefined;
  workerName: string | undefined;
  lifecycleMode: TaskLifecycleMode | undefined;
  stage: string | undefined;
  originMessageId: string | undefined;
  originText: string | undefined;
  activeSnapshotId?: string | null | undefined;
  depth?: number | undefined;
  allowedPacks?: readonly CapabilityPackId[] | null | undefined;
}): DispatchWorkerResult {
  const { store, topic, parentId, effectivePrompt } = params;
  const wasExisting = Boolean(params.targetWorker);
  const worker = resolveActivatedWorker({
    store,
    topic,
    targetWorker: params.targetWorker,
    parentId,
    effectiveBrief: params.effectiveBrief,
    workerName: params.workerName,
    activeSnapshotId: params.activeSnapshotId,
    depth: params.depth,
    allowedPacks: params.allowedPacks,
  });
  if (!worker) return { accepted: false, code: "worker_not_found" };
  const stageCheck = validateTaskStage(topic.stages, params.stage);
  const initialStage =
    stageCheck.ok && stageCheck.stage !== undefined ? stageCheck.stage : (topic.stages[0] ?? null);
  store.tasks.ensure({
    taskId: worker.id,
    ...(params.lifecycleMode ? { lifecycleMode: params.lifecycleMode } : {}),
    stage: initialStage,
    originSessionId: parentId,
    originMessageId: params.originMessageId ?? null,
    originText: params.originText ?? effectivePrompt,
  });
  if (wasExisting && params.stage !== undefined && stageCheck.ok && stageCheck.stage) {
    store.tasks.update(topic.stages, worker.id, { stage: stageCheck.stage });
  }
  store.appendUserMessage(worker.id, effectivePrompt);
  return { accepted: true, workerSessionId: worker.id, workerState: "running" };
}

function clampOptionalBrief(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  return trimmed ? [...trimmed].slice(0, 30).join("") : undefined;
}

export function dispatchWorker(
  store: DeskStore,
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
    extraPayload?: Partial<ApprovalDispatchPayload>;
    activeSnapshotId?: string | null;
    depth?: number;
    allowedPacks?: readonly CapabilityPackId[] | null;
  },
  options?: DispatchWorkerPolicyOptions,
): DispatchWorkerResult {
  return store.transaction(() => {
    const topic = store.getTopic(input.topicId);
    if (!topic) return { accepted: false, code: "topic_not_found" };

    const effectivePrompt = (input.prompt ?? input.task ?? "").trim() || "执行主题任务";
    const effectiveBrief = clampOptionalBrief(input.brief);

    const secretary = store.ensureSecretarySession();
    const parentId = input.originSessionId ?? secretary.id;
    const topicWorkers = store.listWorkerSessions(input.topicId);
    const activeHumanWorkerIds =
      options?.activeHumanTurnWorkerIds ?? store.listActiveHumanWorkerIds();
    const activeRunThreadIds = options?.activeRunThreadIds ?? store.listActiveRunThreadIds();
    const targetSelection = selectTargetWorkerForDispatch({
      store,
      topicId: input.topicId,
      requestedBy: input.requestedBy,
      workerSessionId: input.workerSessionId,
      topicWorkers,
      activeHumanWorkerIds,
      activeRunThreadIds,
      options,
    });
    if (!targetSelection.ok) return { accepted: false, code: targetSelection.code };
    const targetWorker = targetSelection.worker;

    const policyDecision = DispatchPolicy.evaluateApproval({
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

    return activateDispatchedWorker({
      store,
      topic,
      targetWorker,
      parentId,
      effectivePrompt,
      effectiveBrief,
      workerName: input.workerName,
      lifecycleMode: input.lifecycleMode,
      stage: input.stage,
      originMessageId: input.originMessageId,
      originText: input.originText,
      activeSnapshotId: input.activeSnapshotId,
      depth: input.depth,
      allowedPacks: input.allowedPacks,
    });
  });
}

export function recordWorkerReceipt(
  store: SessionStore,
  workerSessionId: string,
  rawReceipt: unknown,
  options: { emitAttention?: boolean; extraPayload?: Partial<ReceiptAttentionPayload> } = {},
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

    const payload: ReceiptAttentionPayload = {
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
      ...plan.create,
      topicId: worker.topicId,
      workerSessionId: worker.id,
    });
    return { worker, receipt, attentionItem };
  });
}

export function getWorkerReceipt(
  store: SessionStore,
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
    ctx.store.resetWorkerExecutionInTx(workerId, {
      failRunningReason: "interrupted",
      nextWorkerState: "paused",
    });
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

export function isTurnLive(
  ctx: DeskRuntimeContext,
  fence: EpochFenceToken,
  signal?: AbortSignal,
): boolean;
export function isTurnLive(
  ctx: DeskRuntimeContext,
  threadId: string,
  expectedEpoch: number,
  signal?: AbortSignal,
): boolean;
export function isTurnLive(
  ctx: DeskRuntimeContext,
  threadOrFence: string | EpochFenceToken,
  epochOrSignal?: number | AbortSignal,
  maybeSignal?: AbortSignal,
): boolean {
  const fence =
    typeof threadOrFence === "string"
      ? mintEpochFenceToken(threadOrFence, epochOrSignal as number)
      : threadOrFence;
  const signal =
    typeof threadOrFence === "string" ? maybeSignal : (epochOrSignal as AbortSignal | undefined);
  if (ctx.isClosed() || signal?.aborted) return false;
  return ctx.store.transaction(() => ctx.store.mailbox.isFenceCurrent(fence), "BEGIN");
}

export function withFencedTurn<T, R>(
  ctx: DeskRuntimeContext,
  fence: EpochFenceToken,
  onCommit: () => T,
  onStale: R,
  afterCommit?: (value: T) => void,
): T | R {
  const fenced = ctx.store.fencedTransaction(fence, onCommit);
  if (!fenced.committed) return onStale;
  afterCommit?.(fenced.value);
  return fenced.value;
}

export { steerWorkerOp } from "./session-mailbox.js";
