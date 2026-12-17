import {
  type AgentType,
  type CapabilityPackId,
  MAX_ACTIVE_COWORKERS,
} from "../contracts/agent-primitives.js";
import {
  type ApprovalDispatchPayload,
  type AttentionItem,
  type EpochFenceToken,
  mintEpochFenceToken,
  type Schedule,
  type ScheduleKind,
  type Topic,
  type TopicWorkflowSummaryItem,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/domain.js";
import type { DispatchWorkerResult, TopicSummaryView } from "../contracts/driver-port.js";
import type { MessageSenderKind, WorkerState } from "../contracts/session-state.js";
import type {
  WorkflowPresetId,
  WorkflowRunRecord,
  WorkflowRunSummary,
} from "../contracts/workflow-schemas.js";
import type { TaskLifecycleMode } from "../contracts/workspace-schemas.js";
import {
  AttentionPolicy,
  DispatchPolicy,
  type ReceiptAttentionPayload,
  SchedulePolicy,
} from "../governance/execution-policies.js";
import type { ScheduleStore } from "../state/schedule-store.js";
import type { SessionStore } from "../state/session-store.js";
import type { SnapshotStore } from "../state/snapshot-store.js";
import type { WorkflowStore } from "../state/workflow-store.js";
import { type DeskRuntimeContext, parsePositiveIntEnv } from "./desk-types.js";
import { seedWorkerFromPriorTopicScoutInTx } from "./scout-handoff.js";
import {
  dismissWorkerAttentionTypesInTx,
  stopWorkerLifecycleOp,
  teardownCoworkerLifecycleOp,
} from "./worker-lifecycle.js";

export interface DispatchWorkerPolicyOptions {
  activeRunThreadIds?: ReadonlySet<string>;
  activeHumanTurnWorkerIds?: ReadonlySet<string>;
  focusLeaseActive?: boolean;
  allowedCallbackWorkerIds?: ReadonlySet<string>;
  snapshots?: SnapshotStore | undefined;
}

export function selectTopicWorkflowSummaries(
  runs: ReadonlyArray<WorkflowRunRecord | WorkflowRunSummary>,
  maxTerminal = 4,
): TopicWorkflowSummaryItem[] {
  const active: Array<WorkflowRunRecord | WorkflowRunSummary> = [];
  const terminal: Array<WorkflowRunRecord | WorkflowRunSummary> = [];
  for (const run of runs) {
    if (run.status === "running" || run.status === "waiting_human") {
      active.push(run);
    } else {
      terminal.push(run);
    }
  }
  return [...active, ...terminal.slice(0, maxTerminal)].map((r) => {
    const isSummary = "branches" in r;
    const activeBranches =
      isSummary && r.status === "waiting_human"
        ? r.branches
            .filter((b) => b.status !== "dropped")
            .map((b) => ({
              branchKey: b.branchKey,
              label: b.label,
              snapshotId: b.snapshotId,
              status: b.status,
              changedFiles: b.writeSet.map((w) => w.path),
            }))
        : undefined;
    const derived = isSummary ? r.derivedFrom : null;
    return {
      workflowRunId: r.id,
      title: r.title,
      presetId: r.presetId,
      status: r.status,
      stoppedByUser: r.stoppedByUser,
      ...(derived
        ? {
            derivedFromSnapshotId: derived.snapshotId,
            derivedFromBranchKey: derived.branchKey,
          }
        : {}),
      ...(activeBranches && activeBranches.length > 0 ? { branches: activeBranches } : {}),
    };
  });
}

export function listTopicsSummary(
  store: SessionStore,
  workflows?: WorkflowStore,
): TopicSummaryView[] {
  return store.transaction(() => {
    const topics = store.listTopics();
    return topics.map((topic) => {
      const workers = store
        .listWorkerSessions(topic.id)
        .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
      const topicWorkflows = selectTopicWorkflowSummaries(
        workflows?.listSummariesByTopic(topic.id, 30) ?? [],
      );
      return {
        id: topic.id,
        title: topic.title,
        capabilityPackIds: topic.capabilityPackIds,
        autoDispatch: topic.autoDispatch,
        activeCoworkerCount: workers.length,
        maxActiveCoworkers: MAX_ACTIVE_COWORKERS,
        workers: workers.map((worker) => ({
          id: worker.id,
          name: worker.name,
          agentType: worker.agentType,
          workerState: worker.workerState,
          lastReceipt: worker.lastReceipt,
        })),
        workflows: topicWorkflows,
      };
    });
  }, "BEGIN");
}

function isAutoDispatchEligibleWorker(
  worker: WorkerSession,
  store: SessionStore,
  options: DispatchWorkerPolicyOptions | undefined,
): boolean {
  return (
    worker.sessionKind === "coworker" &&
    worker.dismissedAt === null &&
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
  agentType: AgentType | undefined;
  topicWorkers: WorkerSession[];
  activeHumanWorkerIds: ReadonlySet<string>;
  activeRunThreadIds: ReadonlySet<string>;
  options: DispatchWorkerPolicyOptions | undefined;
}):
  | { ok: true; worker: WorkerSession | null }
  | {
      ok: false;
      code:
        | "worker_not_found"
        | "cross_topic_denied"
        | "worker_human_busy"
        | "worker_running"
        | "callback_target_locked";
    } {
  const {
    store,
    topicId,
    requestedBy,
    workerSessionId,
    agentType,
    topicWorkers,
    activeHumanWorkerIds,
    activeRunThreadIds,
    options,
  } = params;
  const desiredType: AgentType = agentType ?? "general";
  if (options?.allowedCallbackWorkerIds !== undefined) {
    if (!workerSessionId || !options.allowedCallbackWorkerIds.has(workerSessionId)) {
      return { ok: false, code: "callback_target_locked" };
    }
  }
  if (workerSessionId) {
    const target = store.getWorkerSession(workerSessionId);
    if (target?.sessionKind !== "coworker" || target.dismissedAt !== null) {
      return { ok: false, code: "worker_not_found" };
    }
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
    .filter((w) => isAutoDispatchEligibleWorker(w, store, options) && w.agentType === desiredType)
    .sort((a, b) => {
      const cmp = b.updatedAt.localeCompare(a.updatedAt);
      return cmp !== 0 ? cmp : (indexMap.get(b.id) ?? 0) - (indexMap.get(a.id) ?? 0);
    });
  return { ok: true, worker: candidates[0] ?? null };
}

function resolveActivatedWorker(params: {
  store: SessionStore;
  topic: { id: string; title: string };
  targetWorker: WorkerSession | null;
  parentId: string;
  effectiveBrief: string | undefined;
  workerName: string | undefined;
  agentType: AgentType | undefined;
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
    sessionKind: "coworker",
    ...(params.agentType ? { agentType: params.agentType } : {}),
    name: params.workerName ?? params.effectiveBrief ?? `${topic.title}-Task`,
    parentThreadId: parentId,
    workerState: "running",
    ...(params.depth !== undefined ? { depth: params.depth } : {}),
    ...(params.activeSnapshotId !== undefined ? { activeSnapshotId: params.activeSnapshotId } : {}),
    ...(params.allowedPacks !== undefined ? { allowedPacks: params.allowedPacks } : {}),
  });
}

function activateDispatchedWorker(params: {
  store: SessionStore;
  snapshots?: SnapshotStore | undefined;
  topic: Topic;
  targetWorker: WorkerSession | null;
  parentId: string;
  effectivePrompt: string;
  effectiveBrief: string | undefined;
  workerName: string | undefined;
  agentType: AgentType | undefined;
  lifecycleMode: TaskLifecycleMode | undefined;
  stage: string | undefined;
  originMessageId: string | undefined;
  originText: string | undefined;
  senderKind: MessageSenderKind;
  activeSnapshotId?: string | null | undefined;
  depth?: number | undefined;
  allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  callbackLocked?: boolean | undefined;
}): DispatchWorkerResult {
  const { store, topic, parentId, effectivePrompt } = params;
  if (params.callbackLocked && !params.targetWorker) {
    return {
      accepted: false,
      code: "callback_target_locked",
      reason: "回调轮次仅允许向原 workerSessionId 追发收尾指令，禁止新建驻场同事。",
    };
  }
  if (!params.targetWorker && store.countActiveCoworkers(topic.id) >= MAX_ACTIVE_COWORKERS) {
    return {
      accepted: false,
      code: "coworker_cap_exceeded",
      reason: `当前主题在编驻场同事已达上限（${MAX_ACTIVE_COWORKERS}/${MAX_ACTIVE_COWORKERS}），请先复用现有同事或调用 dismiss_coworker 归档解雇不再使用的同事。`,
    };
  }
  const worker = resolveActivatedWorker({
    store,
    topic,
    targetWorker: params.targetWorker,
    parentId,
    effectiveBrief: params.effectiveBrief,
    workerName: params.workerName,
    agentType: params.agentType,
    activeSnapshotId: params.activeSnapshotId,
    depth: params.depth,
    allowedPacks: params.allowedPacks,
  });
  if (!worker) return { accepted: false, code: "worker_not_found" };
  store.tasks.ensure({
    taskId: worker.id,
    ...(params.lifecycleMode ? { lifecycleMode: params.lifecycleMode } : {}),
    stage: params.stage ?? null,
    originSessionId: parentId,
    originMessageId: params.originMessageId ?? null,
    originText: params.originText ?? effectivePrompt,
  });
  const dispatchedPrompt = seedWorkerFromPriorTopicScoutInTx({
    store,
    snapshots: params.snapshots,
    topic,
    targetWorker: worker,
    basePrompt: effectivePrompt,
  });
  store.appendUserMessage(worker.id, dispatchedPrompt, params.senderKind);
  return {
    accepted: true,
    workerSessionId: worker.id,
    workerState: "running",
    dispatchedPrompt,
  };
}

function clampOptionalBrief(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  return trimmed ? [...trimmed].slice(0, 30).join("") : undefined;
}

function createApprovalDispatchItem(
  store: SessionStore,
  params: {
    topicId: string;
    targetWorkerId: string | null;
    parentId: string;
    effectivePrompt: string;
    effectiveBrief: string | undefined;
    requestedBy: "secretary" | "schedule";
    lifecycleMode?: TaskLifecycleMode | undefined;
    stage?: string | undefined;
    originMessageId?: string | undefined;
    originText?: string | undefined;
    extraPayload?: Partial<ApprovalDispatchPayload> | undefined;
  },
): DispatchWorkerResult {
  const item = store.createAttentionItem({
    type: "APPROVAL_DISPATCH",
    topicId: params.topicId,
    workerSessionId: params.targetWorkerId,
    payload: {
      requestedBy: params.requestedBy,
      task: params.effectivePrompt,
      prompt: params.effectivePrompt,
      ...(params.effectiveBrief ? { brief: params.effectiveBrief } : {}),
      ...(params.lifecycleMode ? { lifecycleMode: params.lifecycleMode } : {}),
      ...(params.stage ? { stage: params.stage } : {}),
      originSessionId: params.parentId,
      ...(params.originMessageId ? { originMessageId: params.originMessageId } : {}),
      ...(params.originText ? { originText: params.originText } : {}),
      ...params.extraPayload,
    },
  });
  return {
    accepted: false,
    code: "approval_required",
    attentionItemId: item.id,
  };
}

export function dispatchWorker(
  store: SessionStore,
  input: {
    topicId: string;
    task?: string;
    prompt?: string;
    brief?: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    workerName?: string;
    agentType?: AgentType;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string;
    originSessionId?: string;
    originMessageId?: string;
    originText?: string;
    requestedBy: "secretary" | "schedule";
    approvalConfirmed?: boolean;
    skills?: readonly string[];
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
    const topicWorkers = store
      .listWorkerSessions(input.topicId)
      .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
    const activeHumanWorkerIds =
      options?.activeHumanTurnWorkerIds ?? store.listActiveHumanWorkerIds();
    const activeRunThreadIds = options?.activeRunThreadIds ?? store.listActiveRunThreadIds();
    const targetSelection = selectTargetWorkerForDispatch({
      store,
      topicId: input.topicId,
      requestedBy: input.requestedBy,
      workerSessionId: input.workerSessionId,
      agentType: input.agentType,
      topicWorkers,
      activeHumanWorkerIds,
      activeRunThreadIds,
      options,
    });
    if (!targetSelection.ok) return { accepted: false, code: targetSelection.code };
    const targetWorker = targetSelection.worker;

    if (!targetWorker && store.countActiveCoworkers(topic.id) >= MAX_ACTIVE_COWORKERS) {
      return {
        accepted: false,
        code: "coworker_cap_exceeded",
        reason: `当前主题在编驻场同事已达上限（${MAX_ACTIVE_COWORKERS}/${MAX_ACTIVE_COWORKERS}），请先复用现有同事或调用 dismiss_coworker 归档解雇不再使用的同事。`,
      };
    }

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
      const mergedExtraPayload =
        input.skills && input.skills.length > 0
          ? { skills: [...input.skills], ...input.extraPayload }
          : input.extraPayload;
      return createApprovalDispatchItem(store, {
        topicId: topic.id,
        targetWorkerId: targetWorker?.id ?? null,
        parentId,
        effectivePrompt,
        effectiveBrief,
        requestedBy: input.requestedBy,
        lifecycleMode: input.lifecycleMode,
        stage: input.stage,
        originMessageId: input.originMessageId,
        originText: input.originText,
        extraPayload: mergedExtraPayload,
      });
    }

    return activateDispatchedWorker({
      store,
      snapshots: options?.snapshots,
      topic,
      targetWorker,
      parentId,
      effectivePrompt,
      effectiveBrief,
      workerName: input.workerName,
      agentType: input.agentType,
      lifecycleMode: input.lifecycleMode,
      stage: input.stage,
      originMessageId: input.originMessageId,
      originText: input.originText,
      senderKind: input.requestedBy === "schedule" ? "workflow" : "secretary",
      activeSnapshotId: input.activeSnapshotId,
      depth: input.depth,
      allowedPacks: input.allowedPacks,
      callbackLocked: options?.allowedCallbackWorkerIds !== undefined,
    });
  });
}

export function recordWorkerReceipt(
  store: SessionStore,
  workerSessionId: string,
  rawReceipt: unknown,
  options: {
    emitAttention?: boolean;
    extraPayload?: Partial<ReceiptAttentionPayload>;
  } = {},
): {
  worker: WorkerSession;
  receipt: WorkerReceipt;
  attentionItem?: AttentionItem;
} | null {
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
    dismissWorkerAttentionTypesInTx(store, worker.id, plan.dismissTypes, "dismissed");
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
  options?: { allowPreemptHuman?: boolean },
):
  | { status: 200; workerSession: WorkerSession }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "worker_human_busy" } {
  return stopWorkerLifecycleOp(ctx, workerId, options);
}

export function dismissCoworkerOp(
  ctx: DeskRuntimeContext,
  workerId: string,
): { status: 200; workerSession: WorkerSession } | { status: 404; code: "worker_not_found" } {
  const res = teardownCoworkerLifecycleOp(ctx, {
    workerId,
    reason: "coworker_dismiss",
  });
  if (res.status !== 200) return { status: 404, code: "worker_not_found" };
  return { status: 200, workerSession: res.workerSession };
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
  if (afterCommit) ctx.store.afterCommit(() => afterCommit(fenced.value));
  return fenced.value;
}

export { steerWorkerOp } from "./session-mailbox.js";

export function touchTopicFocusLease(
  store: SessionStore,
  env: NodeJS.ProcessEnv,
  topicId: string,
  nowMs = Date.now(),
): number {
  const expiresAt = nowMs + (parsePositiveIntEnv(env.DESK_FOCUS_LEASE_MS) ?? 120_000);
  store.transaction(() => {
    store.setTopicFocusLease(topicId, expiresAt);
  });
  return expiresAt;
}

export function isTopicFocusLeaseActive(
  store: SessionStore,
  topicId: string,
  nowMs = Date.now(),
): boolean {
  return store.transaction(() => {
    const expiresAt = store.getTopicFocusLease(topicId);
    if (expiresAt === null) return false;
    if (nowMs >= expiresAt) {
      store.deleteTopicFocusLease(topicId);
      return false;
    }
    return true;
  });
}

export function dispatchWorkerOp(
  ctx: DeskRuntimeContext,
  input: Parameters<typeof dispatchWorker>[1],
): DispatchWorkerResult {
  const res = dispatchWorker(ctx.store, input, {
    activeRunThreadIds: ctx.store.transaction(() => ctx.store.listActiveRunThreadIds(), "BEGIN"),
    activeHumanTurnWorkerIds: ctx.store.transaction(
      () => ctx.store.listActiveHumanWorkerIds(),
      "BEGIN",
    ),
    focusLeaseActive: isTopicFocusLeaseActive(ctx.store, input.topicId),
    snapshots: ctx.snapshots,
  });
  if (res.accepted && input.skills && input.skills.length > 0) {
    ctx.skillSessions?.assignSkills(res.workerSessionId, input.skills);
  }
  return res;
}

export type ManageScheduleCommand =
  | {
      action: "create";
      topicId: string;
      workerSessionId?: string | null;
      kind: ScheduleKind;
      cronExpr?: string | null;
      runAt?: string | null;
      taskPrompt: string;
      workflowPresetId?: WorkflowPresetId | null;
      workflowArgs?: Record<string, unknown> | null;
      nextRunAt?: string | null;
    }
  | { action: "pause"; scheduleId: string }
  | { action: "resume"; scheduleId: string }
  | { action: "delete"; scheduleId: string }
  | { action: "list"; topicId?: string };

export function manageScheduleWithStore(
  store: SessionStore,
  schedules: ScheduleStore,
  command: ManageScheduleCommand,
):
  | { ok: true; schedule?: Schedule; schedules?: Schedule[]; deleted?: boolean }
  | {
      ok: false;
      code:
        | "schedule_not_found"
        | "topic_not_found"
        | "cross_topic_denied"
        | "schedule_already_completed";
    } {
  return store.transaction(() => {
    if (command.action === "list") {
      return { ok: true, schedules: schedules.list(command.topicId) };
    }
    if (command.action === "create") {
      const topic = store.getTopic(command.topicId);
      if (!topic) return { ok: false, code: "topic_not_found" };
      if (command.workerSessionId) {
        const worker = store.getWorkerSession(command.workerSessionId);
        if (!worker || worker.topicId !== command.topicId) {
          return { ok: false, code: "cross_topic_denied" };
        }
      }
      const nextRunAt = command.nextRunAt ?? SchedulePolicy.computeNextRunAt(command);
      const schedule = schedules.create({
        ...command,
        ...(nextRunAt !== null ? { nextRunAt } : {}),
      });
      return { ok: true, schedule };
    }
    if (command.action === "delete") {
      const deleted = schedules.delete(command.scheduleId);
      return deleted ? { ok: true, deleted: true } : { ok: false, code: "schedule_not_found" };
    }
    if (command.action === "pause") {
      const updated = schedules.updateStatus(command.scheduleId, "paused");
      return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
    }
    const existing = schedules.getById(command.scheduleId);
    if (!existing) return { ok: false, code: "schedule_not_found" };
    if (existing.status === "completed") {
      return { ok: false, code: "schedule_already_completed" };
    }
    const nowIso = new Date().toISOString();
    const nextRunAt =
      existing.kind === "recurring" && (!existing.nextRunAt || existing.nextRunAt <= nowIso)
        ? SchedulePolicy.computeNextRunAt(existing)
        : existing.nextRunAt;
    const updated = schedules.updateStatus(command.scheduleId, "active", nextRunAt);
    return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
  });
}
