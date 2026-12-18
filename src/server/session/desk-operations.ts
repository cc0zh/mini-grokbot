import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type AgentType,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
} from "../../shared/agent-primitives.js";
import type {
  AttentionItem,
  DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type {
  CreateTopicBody,
  DeskCreateSessionBody,
  DeskResolveAttentionResponse,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  SessionHandoffResult,
  StageLoopCounts,
  StageLoopItem,
  StageLoopNode,
  StageLoopStatusBucket,
  StageLoopView,
  StageSubagentMode,
  StageSubagentSummary,
  UpdateTopicBody,
} from "../../shared/http.js";
import type {
  DeskWorkerSummary,
  MessageSenderKind,
  RunOwnerKind,
  SecretarySession,
  TaskLifecycleMode,
  TaskMeta,
  Topic,
  WorkerReceipt,
  WorkerSession,
} from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import { type Checkpoint, checkpointSchema } from "../../shared/workspace-protocol.js";
import { MAX_ACTIVE_COWORKERS } from "../infra/agent-catalog.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { decodeText, stmt } from "../infra/sql-primitives.js";
import type { MemoryStore } from "../memory/memory.js";
import { listRecentCheckpointSummariesForRelay } from "../workspace/checkpoints.js";
import type { SnapshotStore } from "../workspace/snapshots.js";
import { provisionManagedWorkspaceDir } from "../workspace/workspace-fs.js";
import { AttentionPolicy, CompactionPolicy, DispatchPolicy } from "./session-policies.js";
import { rollSessionIfNeeded } from "./session-prompts.js";
import { projectLiveAskRelayState, transitionAskRelay } from "./session-settlement.js";
import type { SkillAssignmentTracker } from "./session-skills.js";
import {
  isMessageExcludedByRewind,
  type SessionStore,
  validateTaskStage,
} from "./session-store.js";
import type {
  ApprovalDispatchPayload,
  CollectedSessionContextData,
  DeskSituationSnapshot,
  DeskUpdateTaskMetaBody,
  DispatchWorkerResult,
  RawDispatcherContextData,
  RawSessionContextData,
  RawWorkerContextData,
  SessionEnvironment,
  TopicSummaryView,
} from "./session-types.js";
import { ScoutHandoff } from "./subagent-operations.js";
import { enqueueParentNotice } from "./worker-lifecycle.js";

type TopicWorkflowSummaryItem = NonNullable<TopicSummaryView["workflows"]>[number];

type WorkflowSummaryReader = {
  listSummariesByTopic(topicId: string, limit?: number): readonly WorkflowRunSummary[];
};

type AttentionResolutionDeps = {
  readonly store: SessionStore;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  isClosed?(): boolean;
  drainMailbox?(targetThreadId?: string): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ): Promise<void>;
};

function canResumeHumanDecisionInTx(
  store: SessionStore,
  workerId: string,
  attentionId: string,
): boolean {
  const worker = store.getWorkerSession(workerId);
  if (!worker || worker.dismissedAt) return false;
  const relays = store.mailbox.listWorkerAskRelays(workerId, false);
  const target = relays.find((relay) => relay.attentionItemId === attentionId);
  if (!target) {
    return !relays.some((r) => r.status === "pending_secretary" || r.status === "escalated_human");
  }
  if (target.topicId !== worker.topicId) return false;
  const kernelState = projectLiveAskRelayState({
    workerId: worker.id,
    workerState: worker.workerState,
    currentEpoch: store.mailbox.getThreadEpoch(worker.id),
    openAttentionItems: store.listAttentionItems({ status: "open", topicId: worker.topicId }),
    targetRelay: target,
  });
  return transitionAskRelay(kernelState, {
    type: "human_resolve",
    askId: target.id,
    decision: "approve",
  }).accepted;
}

function settleHumanAttentionAskRelayInTx(
  store: SessionStore,
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  resolvedAnswer?: string,
): number {
  if (item.type !== "NEED_DECISION") return 0;
  const answered = decision === "resolve";
  return store.mailbox.settleWorkerAskRelayByAttentionItem({
    attentionItemId: item.id,
    workerSessionId: item.workerSessionId,
    status: answered ? "answered" : "canceled",
    ...(answered && resolvedAnswer ? { answer: resolvedAnswer } : {}),
  });
}

type TopicWorkflowRunView =
  | WorkflowRunSummary
  | {
      readonly id: string;
      readonly title: string;
      readonly presetId: string | null;
      readonly status: string;
      readonly stoppedByUser?: boolean | undefined;
    };

function selectTopicWorkflowSummaries(
  runs: readonly TopicWorkflowRunView[],
  maxTerminal = 4,
): TopicWorkflowSummaryItem[] {
  const active: TopicWorkflowRunView[] = [];
  const terminal: TopicWorkflowRunView[] = [];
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

function listTopicsSummary(
  store: SessionStore,
  workflows?: WorkflowSummaryReader,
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

function formatReceiptOneLiner(receipt: WorkerReceipt | null): string | null {
  if (!receipt) return null;
  const parts = [receipt.summary.replace(/\s+/g, " ").trim()];
  if (receipt.changedFiles?.length) {
    const shown = receipt.changedFiles.slice(0, 8).join(", ");
    const suffix = receipt.changedFiles.length > 8 ? ` 等${receipt.changedFiles.length}个` : "";
    parts.push(`变更文件：${shown}${suffix}`);
  }
  if (receipt.verification) parts.push(`验证结果：${receipt.verification}`);
  if (receipt.unverified) parts.push(`未验证项：${receipt.unverified}`);
  return parts.join(" | ");
}

function buildSituationSnapshot(
  store: SessionStore,
  workflows?: WorkflowSummaryReader,
): DeskSituationSnapshot {
  return store.transaction(() => {
    const topics = store.listTopics().filter((t) => !t.archivedAt);
    const openItems = store
      .listAttentionItems({ status: "open" })
      .filter(AttentionPolicy.isBlocking);
    return {
      openAttentionCount: openItems.length,
      topics: topics.map((topic) => {
        const workers = store.listWorkerSessions(topic.id);
        return {
          topicId: topic.id,
          title: topic.title,
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          activeCoworkerCount: workers.length,
          maxActiveCoworkers: MAX_ACTIVE_COWORKERS,
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            agentType: w.agentType,
            state: w.workerState,
            ...(w.lastReceipt?.verificationStatus
              ? { verificationStatus: w.lastReceipt.verificationStatus }
              : {}),
            ...(w.lastReceipt?.treeVerified !== undefined
              ? { treeVerified: w.lastReceipt.treeVerified }
              : {}),
            latestReceiptOneLiner: formatReceiptOneLiner(w.lastReceipt),
          })),
          workflows: selectTopicWorkflowSummaries(
            workflows?.listSummariesByTopic(topic.id, 30) ?? [],
          ),
        };
      }),
    };
  }, "BEGIN");
}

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
  ctx: AttentionResolutionDeps,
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
  ctx: AttentionResolutionDeps,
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
  ctx: AttentionResolutionDeps,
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

function resolveAttentionItemOp(
  ctx: AttentionResolutionDeps,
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

type Row = Record<string, unknown>;

function checkpointFromRow(row: Row): Checkpoint {
  return checkpointSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    taskId: row.task_id ?? null,
    parentSessionId: row.parent_session_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    stage: row.stage ?? null,
    kind: row.kind,
    intentSummary: String(decodeText(row.intent_summary as SQLOutputValue | undefined)),
    decisionNotes: String(decodeText(row.decision_notes as SQLOutputValue | undefined)),
    files: JSON.parse(String(row.files_json ?? "[]")),
    transcriptRelPath: row.transcript_rel_path ?? null,
    createdAt: row.created_at,
  });
}

function hasWorkflowRunIdInPayloadJson(rawJson: SQLOutputValue | undefined): boolean {
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(String(rawJson)) as { workflowRunId?: unknown };
    return typeof parsed.workflowRunId === "string" && parsed.workflowRunId.trim().length > 0;
  } catch {
    return false;
  }
}

function hasSqliteTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    stmt(db, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function indexStageLoopLookups(
  db: DatabaseSync,
  queryRows: (allSql: string, scopedSql: string) => Row[],
  topicById: Map<string, Topic>,
) {
  const openBlockingTaskIds = new Set<string>();
  const openReviewByTaskId = new Map<string, string>();
  const openRows = queryRows(
    "SELECT id, type, payload_json, worker_session_id, topic_id FROM attention_items WHERE status = 'open' AND worker_session_id IS NOT NULL ORDER BY created_at DESC",
    "SELECT id, type, payload_json, worker_session_id, topic_id FROM attention_items WHERE topic_id = ? AND status = 'open' AND worker_session_id IS NOT NULL ORDER BY created_at DESC",
  );
  for (const r of openRows) {
    const wid = String(r.worker_session_id);
    if (String(r.type) === "READY_FOR_REVIEW") {
      if (!openReviewByTaskId.has(wid)) openReviewByTaskId.set(wid, String(r.id));
      if (hasWorkflowRunIdInPayloadJson(r.payload_json as SQLOutputValue | undefined))
        openBlockingTaskIds.add(wid);
    } else {
      openBlockingTaskIds.add(wid);
    }
  }

  const lastClosedReviewByTaskId = new Map<string, string>();
  const closedRows = queryRows(
    "SELECT worker_session_id, status FROM attention_items WHERE type = 'READY_FOR_REVIEW' AND status != 'open' AND worker_session_id IS NOT NULL ORDER BY updated_at DESC",
    "SELECT worker_session_id, status FROM attention_items WHERE topic_id = ? AND type = 'READY_FOR_REVIEW' AND status != 'open' AND worker_session_id IS NOT NULL ORDER BY updated_at DESC",
  );
  for (const r of closedRows) {
    const wid = String(r.worker_session_id);
    if (!lastClosedReviewByTaskId.has(wid)) lastClosedReviewByTaskId.set(wid, String(r.status));
  }

  const checkpointsByTaskId = new Map<string, Checkpoint[]>();
  const cpRows = hasSqliteTable(db, "checkpoints")
    ? queryRows(
        "SELECT * FROM checkpoints ORDER BY created_at ASC, rowid ASC",
        "SELECT * FROM checkpoints WHERE topic_id = ? ORDER BY created_at ASC, rowid ASC",
      )
    : [];
  for (const row of cpRows) {
    const cp = checkpointFromRow(row);
    if (!cp.taskId || !topicById.has(cp.topicId)) continue;
    const list = checkpointsByTaskId.get(cp.taskId);
    if (list) list.push(cp);
    else checkpointsByTaskId.set(cp.taskId, [cp]);
  }

  return {
    openBlockingTaskIds,
    openReviewByTaskId,
    lastClosedReviewByTaskId,
    checkpointsByTaskId,
  };
}

function classifyWorkerStatus(input: {
  workerState: string;
  bounceCount: number;
  pendingReviewAttentionId: string | null;
  hasOpenBlocking: boolean;
  lastClosedReview: string | undefined;
  counts: StageLoopCounts;
}): {
  reviewState: StageLoopItem["reviewState"];
  bucket: StageLoopStatusBucket;
} {
  const {
    workerState,
    bounceCount,
    pendingReviewAttentionId,
    hasOpenBlocking,
    lastClosedReview,
    counts,
  } = input;
  let reviewState: StageLoopItem["reviewState"] = "none";
  if (pendingReviewAttentionId) {
    reviewState = "pending_review";
    counts.pendingReview += 1;
  } else if (workerState === "done") {
    reviewState = lastClosedReview === "resolved" ? "approved" : "none";
  } else if (bounceCount > 0 && lastClosedReview === "dismissed") {
    reviewState = "rejected";
  }

  let bucket: StageLoopStatusBucket = "in_progress";
  if (workerState === "waiting_user" || hasOpenBlocking) {
    bucket = "waiting_user";
    counts.waitingUser += 1;
  } else if (bounceCount > 0 && workerState !== "done") {
    bucket = "bounced";
    counts.bounced += 1;
  } else if (workerState === "done") {
    bucket = "done";
    counts.done += 1;
  } else {
    counts.inProgress += 1;
  }
  return { reviewState, bucket };
}

function mergeVisitIntoStageNode(
  nodeByStage: Map<string, StageLoopNode>,
  visit: TaskMeta["stageHistory"][number],
  taskCheckpoints: readonly Checkpoint[],
): void {
  const cp =
    (visit.checkpointId ? taskCheckpoints.find((c) => c.id === visit.checkpointId) : null) ??
    taskCheckpoints.filter((c) => c.stage === visit.stage).at(-1) ??
    null;
  const prev = nodeByStage.get(visit.stage);
  const nextNotes = [...(prev?.notes ?? [])];
  if (visit.note?.trim()) {
    nextNotes.push({
      at: visit.enteredAt,
      status: visit.status,
      note: visit.note.trim(),
    });
  }
  nodeByStage.set(visit.stage, {
    stage: visit.stage,
    status: visit.status,
    visitedCount: (prev?.visitedCount ?? 0) + 1,
    bounceCount: (prev?.bounceCount ?? 0) + (visit.status === "bounced" ? 1 : 0),
    lastEnteredAt: visit.enteredAt,
    checkpointId: cp?.id ?? visit.checkpointId ?? prev?.checkpointId ?? null,
    intentSummary: cp?.intentSummary ?? prev?.intentSummary ?? null,
    decisionNotes: cp?.decisionNotes ?? prev?.decisionNotes ?? null,
    linkedFiles: [
      ...new Set([...(prev?.linkedFiles ?? []), ...(cp?.files.map((f) => f.path) ?? [])]),
    ],
    notes: nextNotes,
  });
}

function buildWorkerStageNodes(input: {
  meta: TaskMeta | null;
  taskCheckpoints: readonly Checkpoint[];
  currentStage: string | null;
  isTrulyClosed: boolean;
}): Map<string, StageLoopNode> {
  const { meta, taskCheckpoints, currentStage, isTrulyClosed } = input;
  const nodeByStage = new Map<string, StageLoopNode>();
  for (const visit of meta?.stageHistory ?? []) {
    mergeVisitIntoStageNode(nodeByStage, visit, taskCheckpoints);
  }
  const fallbackStatus = isTrulyClosed ? "done" : "passed";
  for (const cp of taskCheckpoints) {
    const st = cp.stage ?? currentStage;
    if (!st || nodeByStage.has(st)) continue;
    nodeByStage.set(st, {
      stage: st,
      status: fallbackStatus,
      visitedCount: 1,
      bounceCount: 0,
      lastEnteredAt: cp.createdAt,
      checkpointId: cp.id,
      intentSummary: cp.intentSummary,
      decisionNotes: cp.decisionNotes,
      linkedFiles: cp.files.map((f) => f.path),
      notes: [{ at: cp.createdAt, status: fallbackStatus, note: cp.intentSummary }],
    });
  }
  return nodeByStage;
}

function computeStaleHours(updatedAtStr: string, isTrulyClosed: boolean, nowMs: number): number {
  const updatedMs = Date.parse(updatedAtStr);
  if (isTrulyClosed || !Number.isFinite(updatedMs)) return 0;
  return Math.max(0, Math.floor((nowMs - updatedMs) / 3_600_000));
}

function registerObservedStages(
  combinedStages: string[],
  stageCounts: Record<string, number>,
  nodeStages: Iterable<string>,
  currentStage: string | null,
): void {
  for (const st of [...nodeStages, ...(currentStage ? [currentStage] : [])]) {
    if (!combinedStages.includes(st)) {
      combinedStages.push(st);
      stageCounts[st] = stageCounts[st] ?? 0;
    }
  }
}

function resolveSubagentMode(
  store: SessionStore,
  db: DatabaseSync,
  child: WorkerSession,
): StageSubagentMode {
  const configuredMode = store.sessions.getExecutionConfig(child.id).subagentMode;
  if (configuredMode === "scout" || configuredMode === "subworker") {
    return configuredMode;
  }
  if (child.agentType === "scout" || child.agentType === "reviewer") return "scout";
  if (!hasSqliteTable(db, "snapshots")) return "scout";
  if (child.activeSnapshotId) {
    const snap = stmt(db, "SELECT sandbox_mode FROM snapshots WHERE id = ?").get(
      child.activeSnapshotId,
    );
    if (snap?.sandbox_mode === "cow_isolated") return "subworker";
    if (snap?.sandbox_mode === "readonly_shared") return "scout";
  }
  const latestSnap = stmt(
    db,
    "SELECT sandbox_mode FROM snapshots WHERE owner_thread_id = ? ORDER BY created_at DESC LIMIT 1",
  ).get(child.id);
  return latestSnap?.sandbox_mode === "cow_isolated" ? "subworker" : "scout";
}

function buildSubagentsByParent(
  store: SessionStore,
  db: DatabaseSync,
  children: readonly WorkerSession[],
  workspacePath: string | null,
): Map<string, StageSubagentSummary[]> {
  const byParent = new Map<string, StageSubagentSummary[]>();
  for (const child of children) {
    if (!child.parentThreadId) continue;
    const toolReceipts = store.receipts.listTurnReceipts({
      threadId: child.id,
      workspacePath,
      limit: 24,
    });
    const lastAssistant = stmt(
      db,
      "SELECT thinking_text FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
    ).get(child.id);
    const rawThinking =
      lastAssistant?.thinking_text !== null && lastAssistant?.thinking_text !== undefined
        ? decodeText(lastAssistant.thinking_text)
        : "";
    const entry: StageSubagentSummary = {
      threadId: child.id,
      name: child.name,
      agentType: child.agentType,
      mode: resolveSubagentMode(store, db, child),
      status: child.workerState,
      snapshotId: child.activeSnapshotId,
      summary: child.lastReceipt?.summary ?? "",
      blocker: child.lastReceipt?.blocker ?? null,
      thinkingText: rawThinking.length > 0 ? rawThinking : null,
      receiptIds: toolReceipts.slice(0, 12).map((r) => r.receiptId),
      toolReceipts,
      createdAt: child.createdAt,
      updatedAt: child.updatedAt,
    };
    const bucket = byParent.get(child.parentThreadId);
    if (bucket) bucket.push(entry);
    else byParent.set(child.parentThreadId, [entry]);
  }
  return byParent;
}

function buildStageLoopItem(input: {
  w: WorkerSession;
  wTopic: Topic;
  lookups: ReturnType<typeof indexStageLoopLookups>;
  counts: StageLoopCounts;
  stageCounts: Record<string, number>;
  combinedStages: string[];
  nowMs: number;
  subagents: StageSubagentSummary[];
}): StageLoopItem {
  const { w, wTopic, lookups, counts, stageCounts, combinedStages, nowMs } = input;
  const taskId = w.id;
  const workerState = w.workerState;
  const meta = w.taskMeta ?? null;
  const receipt = w.lastReceipt;
  const taskCheckpoints = lookups.checkpointsByTaskId.get(taskId) ?? [];
  const currentStage = meta?.stage ?? null;
  const bounceCount = meta?.bounceCount ?? 0;
  const pendingReviewAttentionId = lookups.openReviewByTaskId.get(taskId) ?? null;

  const { reviewState, bucket } = classifyWorkerStatus({
    workerState,
    bounceCount,
    pendingReviewAttentionId,
    hasOpenBlocking: lookups.openBlockingTaskIds.has(taskId),
    lastClosedReview: lookups.lastClosedReviewByTaskId.get(taskId),
    counts,
  });
  counts.total += 1;
  if (currentStage) stageCounts[currentStage] = (stageCounts[currentStage] ?? 0) + 1;

  const isTrulyClosed = workerState === "done" && !pendingReviewAttentionId;
  const staleHours = computeStaleHours(w.updatedAt, isTrulyClosed, nowMs);
  const nodeByStage = buildWorkerStageNodes({
    meta,
    taskCheckpoints,
    currentStage,
    isTrulyClosed,
  });
  registerObservedStages(combinedStages, stageCounts, nodeByStage.keys(), currentStage);

  return {
    taskId,
    topicId: wTopic.id,
    topicTitle: wTopic.title,
    title: w.name,
    lifecycleMode: meta?.lifecycleMode ?? "ephemeral",
    workerState,
    bucket,
    reviewState,
    pendingReviewAttentionId,
    staleHours,
    currentStage,
    bounceCount,
    summary: receipt?.summary ?? (meta?.originText || w.name),
    originSessionId: meta?.originSessionId ?? w.parentThreadId,
    originMessageId: meta?.originMessageId ?? null,
    originText: meta?.originText ?? "",
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    nodes: [...nodeByStage.values()],
    linkedFiles: [...new Set(taskCheckpoints.flatMap((cp) => cp.files.map((f) => f.path)))],
    checkpoints: taskCheckpoints,
    subagents: input.subagents,
  };
}

function buildStageLoopView(
  store: SessionStore,
  topicId: string,
  workflowRuns: readonly WorkflowRunSummary[] = [],
): StageLoopView | null {
  const db = store.executor.db;
  const isGlobal = topicId === "__all__";
  const singleTopic = isGlobal ? null : store.getTopic(topicId);
  if (!isGlobal && !singleTopic) return null;

  const topics = isGlobal
    ? store
        .listTopics()
        .filter((t) => t.archivedAt === null)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    : [singleTopic as Topic];
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const combinedStages: string[] = [];
  const queryRows = (allSql: string, scopedSql: string) =>
    isGlobal ? stmt(db, allSql).all() : stmt(db, scopedSql).all(topicId);

  const allWorkers = store
    .listWorkerSessions(isGlobal ? undefined : topicId, { includeSubagents: true })
    .filter((w) => topicById.has(w.topicId));

  const coworkerEntries = allWorkers
    .map((w, idx) => ({ w, idx }))
    .filter(({ w }) => w.sessionKind === "coworker" && w.dismissedAt === null)
    .sort((a, b) => b.w.createdAt.localeCompare(a.w.createdAt) || b.idx - a.idx);

  const childEntries = allWorkers
    .map((w, idx) => ({ w, idx }))
    .filter(({ w }) => w.sessionKind === "subagent" && w.workflowRunId === null)
    .sort((a, b) => a.w.createdAt.localeCompare(b.w.createdAt) || a.idx - b.idx)
    .map(({ w }) => w);

  const lookups = indexStageLoopLookups(db, queryRows, topicById);
  const stageCounts: Record<string, number> = {};
  const counts: StageLoopCounts = {
    waitingUser: 0,
    pendingReview: 0,
    inProgress: 0,
    bounced: 0,
    done: 0,
    total: 0,
  };
  const items: StageLoopItem[] = [];
  const nowMs = Date.now();
  const subagentsByParent = buildSubagentsByParent(
    store,
    db,
    childEntries,
    isGlobal ? null : (topics[0]?.workspacePath ?? null),
  );

  for (const { w } of coworkerEntries) {
    const wTopic = topicById.get(w.topicId);
    if (!wTopic) continue;
    items.push(
      buildStageLoopItem({
        w,
        wTopic,
        lookups,
        counts,
        stageCounts,
        combinedStages,
        nowMs,
        subagents: subagentsByParent.get(w.id) ?? [],
      }),
    );
  }

  return {
    projectId: isGlobal ? "__all__" : (topics[0]?.id ?? topicId),
    projectTitle: isGlobal ? "全部项目" : (topics[0]?.title ?? "项目"),
    workspacePath: isGlobal ? null : (topics[0]?.workspacePath ?? null),
    stages: combinedStages,
    counts,
    stageCounts,
    items,
    workflowRuns: [...workflowRuns],
  };
}

function buildTopicView(
  store: SessionStore,
  topic: Topic,
  workflows?: WorkflowSummaryReader,
): DeskTopicView {
  const workers = store
    .listWorkerSessions(topic.id)
    .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
  const workerSummaries: DeskWorkerSummary[] = workers.map((worker) => ({
    ...worker,
    activeRunId: store.getActiveRunId(worker.id),
  }));
  return {
    ...topic,
    workers: workerSummaries,
    workflowRuns: [...(workflows?.listSummariesByTopic(topic.id) ?? [])],
  };
}

function createTopicOp(
  ctx: {
    readonly defaultWorkspacesDir: string | null;
    readonly store: SessionStore;
    readonly memory?: MemoryStore | undefined;
    readonly workflows?: WorkflowSummaryReader | undefined;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  input: CreateTopicBody,
): DeskTopicView {
  const topicId = randomUUID();
  const explicitWorkspace = input.workspacePath?.trim();
  const resolvedWorkspace = explicitWorkspace
    ? explicitWorkspace
    : ctx.defaultWorkspacesDir
      ? provisionManagedWorkspaceDir(ctx.defaultWorkspacesDir, topicId, input.title)
      : null;

  const view = ctx.store.transaction(() => {
    ctx.store.ensureSecretarySession();
    const topic = ctx.store.createTopic({
      id: topicId,
      title: input.title,
      capabilityPackIds: input.capabilityPackIds ?? [...CAPABILITY_PACK_IDS],
      autoDispatch: input.autoDispatch ?? true,
      memoryDoc: input.memoryDoc ?? "",
      workspacePath: resolvedWorkspace,
    });
    if (input.memoryDoc?.trim()) {
      ctx.memory?.seedInitialTopicMemory({
        topicId: topic.id,
        memoryDoc: input.memoryDoc,
        createdAt: topic.createdAt,
      });
    }
    return buildTopicView(ctx.store, topic, ctx.workflows);
  });
  if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
  ctx.emitUpdate("topic_created", { topicId: view.id });
  return view;
}

function createCoworkerSessionOp(
  ctx: { readonly store: SessionStore; readonly emitUpdate: DeskEventBus["emitUpdate"] },
  body: DeskCreateSessionBody,
):
  | { status: 201; data: WorkerSession }
  | { status: 404; code: "topic_not_found" }
  | { status: 409; code: "coworker_cap_exceeded" } {
  const created = ctx.store.transaction<
    | { status: 201; data: WorkerSession }
    | { status: 404; code: "topic_not_found" }
    | { status: 409; code: "coworker_cap_exceeded" }
  >(() => {
    const topic = ctx.store.getTopic(body.topicId);
    if (!topic) return { status: 404, code: "topic_not_found" };
    if (ctx.store.countActiveCoworkers(topic.id) >= MAX_ACTIVE_COWORKERS) {
      return { status: 409, code: "coworker_cap_exceeded" };
    }
    const secretary = ctx.store.ensureSecretarySession();
    const activeCount = ctx.store.countActiveCoworkers(topic.id);
    const worker = ctx.store.createWorkerSession({
      topicId: topic.id,
      sessionKind: "coworker",
      ...(body.agentType ? { agentType: body.agentType } : {}),
      name: body.name?.trim() || `${topic.title}-同事#${activeCount + 1}`,
      parentThreadId: secretary.id,
      workerState: "idle",
    });
    ctx.store.tasks.ensure({
      taskId: worker.id,
      stage: null,
      originSessionId: secretary.id,
      originMessageId: null,
      originText: worker.name,
    });
    return { status: 201, data: worker };
  });
  if (created.status === 201) {
    ctx.emitUpdate("worker_updated", {
      topicId: created.data.topicId,
      threadId: created.data.id,
      workerSessionId: created.data.id,
    });
  }
  return created;
}

function handoffSessionOp(
  ctx: {
    readonly store: SessionStore;
    readonly env: SessionEnvironment | NodeJS.ProcessEnv;
    readonly memory?: MemoryStore | undefined;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  threadId: string,
  reason?: string,
):
  | { status: 200; data: SessionHandoffResult }
  | { status: 404; code: "thread_not_found" }
  | { status: 409; code: "handoff_not_supported" } {
  const kind = ctx.store.transaction(() => ctx.store.getThreadKind(threadId), "BEGIN");
  if (!kind) return { status: 404, code: "thread_not_found" };
  const rolled = rollSessionIfNeeded(ctx.store, threadId, {
    env: ctx.env,
    force: true,
    ...(reason ? { reason } : {}),
    ...(ctx.memory ? { memory: ctx.memory } : {}),
  });
  if (!rolled) return { status: 404, code: "thread_not_found" };
  if (rolled.rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled.activeSessionId,
      ...(kind !== "secretary" ? { workerSessionId: threadId } : {}),
    });
  }
  return { status: 200, data: rolled };
}

function getStageLoopViewOp(
  ctx: { readonly store: SessionStore; readonly workflows?: WorkflowSummaryReader | undefined },
  topicId: string,
): { status: 200; data: StageLoopView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(
    () =>
      buildStageLoopView(ctx.store, topicId, ctx.workflows?.listSummariesByTopic(topicId) ?? []),
    "BEGIN",
  );
  if (!view) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: view };
}

function updateTaskMetaOp(
  ctx: { readonly store: SessionStore; readonly emitUpdate: DeskEventBus["emitUpdate"] },
  taskId: string,
  body: DeskUpdateTaskMetaBody,
):
  | { status: 200; data: TaskMeta }
  | { status: 400; code: "invalid_request" }
  | { status: 404; code: "task_not_found" } {
  const res = ctx.store.transaction<
    | { status: 200; data: TaskMeta }
    | { status: 400; code: "invalid_request" }
    | { status: 404; code: "task_not_found" }
  >(() => {
    const worker = ctx.store.getWorkerSession(taskId);
    if (!worker) return { status: 404, code: "task_not_found" };
    const topic = ctx.store.getTopic(worker.topicId);
    if (!topic) return { status: 404, code: "task_not_found" };
    if (!ctx.store.tasks.get(taskId)) return { status: 404, code: "task_not_found" };
    if (body.stage !== undefined) {
      const check = validateTaskStage([], body.stage);
      if (!check.ok) return { status: 400, code: "invalid_request" };
    }
    const updated = ctx.store.tasks.update([], taskId, {
      ...(body.stage !== undefined ? { stage: body.stage } : {}),
      ...(body.bounce !== undefined ? { bounce: body.bounce } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(body.todos !== undefined ? { todos: body.todos } : {}),
      ...(body.lifecycleMode !== undefined ? { lifecycleMode: body.lifecycleMode } : {}),
    });
    return updated ? { status: 200, data: updated } : { status: 404, code: "task_not_found" };
  });
  if (res.status === 200) {
    ctx.emitUpdate("worker_updated", { threadId: taskId, workerSessionId: taskId });
  }
  return res;
}

function updateTopicOp(
  ctx: {
    readonly store: SessionStore;
    readonly memory?: MemoryStore | undefined;
    readonly workflows?: WorkflowSummaryReader | undefined;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  topicId: string,
  body: UpdateTopicBody,
): { status: 200; data: DeskTopicView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(() => {
    const updated = ctx.store.updateTopic(topicId, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.autoDispatch !== undefined ? { autoDispatch: body.autoDispatch } : {}),
      ...(body.capabilityPackIds !== undefined
        ? { capabilityPackIds: body.capabilityPackIds }
        : {}),
      ...(body.memoryDoc !== undefined ? { memoryDoc: body.memoryDoc } : {}),
      ...(body.workspacePath !== undefined ? { workspacePath: body.workspacePath } : {}),
      ...(body.archived !== undefined ? { archived: body.archived } : {}),
    });
    if (updated && body.memoryDoc?.trim()) {
      ctx.memory?.seedInitialTopicMemory({
        topicId: updated.id,
        memoryDoc: body.memoryDoc,
        createdAt: updated.updatedAt,
      });
    }
    return updated ? buildTopicView(ctx.store, updated, ctx.workflows) : null;
  });
  if (!view) return { status: 404, code: "topic_not_found" };
  if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
  ctx.emitUpdate("topic_updated", { topicId: view.id });
  return { status: 200, data: view };
}

function getDeskSnapshotOp(ctx: {
  readonly store: SessionStore;
  readonly workflows?: WorkflowSummaryReader | undefined;
  readonly schedules?: { list(): DeskSnapshot["schedules"] } | undefined;
  readonly events: DeskEventBus;
  readonly env: SessionEnvironment | NodeJS.ProcessEnv;
}): DeskSnapshot {
  return ctx.store.transaction(() => {
    const secretary: SecretarySession = ctx.store.ensureSecretarySession();
    const topics = ctx.store
      .listTopics()
      .map((topic) => buildTopicView(ctx.store, topic, ctx.workflows));
    const attentionItems = ctx.store.listAttentionItems({ status: "open" });
    return {
      secretary,
      topics,
      attentionItems,
      schedules: ctx.schedules?.list() ?? [],
      runtime: { aiMode: "live", modelId: ctx.env.OPENAI_MODEL?.trim() || null },
      supportsVision: ImagePolicy.resolveVisionSupport(ctx.env),
      eventCursor: ctx.events.cursor(),
      eventEpoch: ctx.events.eventEpoch,
    };
  }, "BEGIN");
}

function getSessionSnapshotOp(
  ctx: {
    readonly store: SessionStore;
    readonly events: DeskEventBus;
    readonly skillSessions?: SkillAssignmentTracker | undefined;
  },
  threadId: string,
): DeskSessionSnapshot | null {
  const base = ctx.store.transaction(() => {
    if (threadId === "secretary") {
      const secretary = ctx.store.ensureSecretarySession();
      return {
        plane: "control" as const,
        workspaceRoot: null,
        snapshot: {
          session: secretary,
          topic: null,
          messages: ctx.store.listMessages(secretary.id),
          runs: ctx.store.listRuns(secretary.id),
          toolReceipts: ctx.store.receipts.listTurnReceipts({
            threadId: secretary.id,
            workspacePath: null,
          }),
          subagents: [],
          attentionItems: ctx.store.listAttentionItems({ status: "open" }),
          latestRun: ctx.store.getLatestRun(secretary.id),
          eventCursor: ctx.events.cursor(),
          eventEpoch: ctx.events.eventEpoch,
        },
      };
    }
    const worker = ctx.store.getWorkerSession(threadId);
    if (!worker) return null;
    const topic = ctx.store.getTopic(worker.topicId);
    const attentionItems = ctx.store
      .listAttentionItems({ status: "open", topicId: worker.topicId })
      .filter((item) => item.workerSessionId === worker.id || item.workerSessionId === null);
    const childSubagents = ctx.store.listSubagentSessionsByParent(worker.id).map((sub) => {
      const subMsgs = ctx.store.listMessages(sub.id);
      const lastAssistant = [...subMsgs].reverse().find((m) => m.author === "assistant");
      const subReceipts = ctx.store.receipts.listTurnReceipts({
        threadId: sub.id,
        workspacePath: topic?.workspacePath ?? null,
      });
      return {
        threadId: sub.id,
        name: sub.name,
        agentType: sub.agentType,
        mode:
          sub.agentType === "scout" || sub.agentType === "reviewer"
            ? ("scout" as const)
            : ("subworker" as const),
        status: sub.workerState,
        snapshotId: sub.activeSnapshotId,
        summary: sub.lastReceipt?.summary ?? lastAssistant?.text.slice(0, 200) ?? "",
        blocker: sub.lastReceipt?.blocker ?? null,
        thinkingText: lastAssistant?.thinkingText ?? null,
        receiptIds: subReceipts.map((r) => r.receiptId),
        toolReceipts: subReceipts,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      };
    });
    return {
      plane: "data" as const,
      workspaceRoot: topic?.workspacePath ?? null,
      snapshot: {
        session: worker,
        topic,
        messages: ctx.store.listMessages(worker.id),
        runs: ctx.store.listRuns(worker.id),
        toolReceipts: ctx.store.receipts.listTurnReceipts({
          threadId: worker.id,
          workspacePath: topic?.workspacePath ?? null,
        }),
        subagents: childSubagents,
        attentionItems,
        latestRun: ctx.store.getLatestRun(worker.id),
        eventCursor: ctx.events.cursor(),
        eventEpoch: ctx.events.eventEpoch,
      },
    };
  }, "BEGIN");
  if (!base) return null;
  const availableSkills = ctx.skillSessions?.listSessionSkills
    ? [
        ...ctx.skillSessions.listSessionSkills({
          plane: base.plane,
          workspaceRoot: base.workspaceRoot,
        }),
      ]
    : [];
  return { ...base.snapshot, availableSkills };
}

const ACTIVE_WORKER_PRIORITY: Record<string, number> = {
  running: 0,
  waiting_user: 1,
  stalled: 2,
  paused: 3,
  idle: 4,
  done: 5,
};

function buildDispatcherData(
  store: SessionStore,
  env: NodeJS.ProcessEnv,
  input: {
    threadId: string;
    name: string;
    sessionKind: "secretary";
    topicId: string | null;
    topicTitle: string | null;
    activeTopicIds: ReadonlySet<string>;
    situation: DeskSituationSnapshot;
    preferredTopicId?: string;
    memory?: MemoryStore | undefined;
  },
): RawDispatcherContextData {
  const history = store.sessions.listMessagesSinceHandoffBoundary(input.threadId);
  const handoff = store.sessions.getHandoffContext(input.threadId);
  const scopedTopicId = input.preferredTopicId || input.topicId || null;
  const rules = input.memory?.listActiveRulesForPrompt(scopedTopicId);
  const topicRules = scopedTopicId
    ? (rules?.topicRules ?? [])
    : (rules?.topicRules ?? []).slice(0, 20);

  return {
    kind: "dispatcher",
    threadId: input.threadId,
    name: input.name,
    sessionKind: input.sessionKind,
    topicId: input.topicId,
    topicTitle: input.topicTitle,
    history,
    handoffSummary: handoff.handoffSummary,
    hardRules: {
      global: rules?.globalRules ?? [],
      topic: topicRules,
    },
    situation: input.situation,
    hasActiveRun: Boolean(store.getActiveRunId(input.threadId)),
    rollThresholdTokens: CompactionPolicy.resolveSessionRollThreshold(env),
  };
}

function buildWorkerData(
  store: SessionStore,
  worker: WorkerSession,
  topic: Topic,
  memory?: MemoryStore,
  snapshots?: SnapshotStore,
): RawWorkerContextData {
  const taskMeta = store.tasks.get(worker.id);
  const history = store.sessions
    .listMessagesSinceHandoffBoundary(worker.id)
    .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
  const l1 = memory
    ? memory.resolveWorkerL1(store, {
        threadId: worker.id,
        topicId: topic.id,
        workspacePath: topic.workspacePath,
        freeze: false,
      })
    : {
        hardRules: { global: [], topic: [] },
        memoryIndex: [],
        l2RemainingCount: 0,
      };
  const recentCheckpoints = snapshots
    ? listRecentCheckpointSummariesForRelay(store.executor.db, topic.id, 5)
    : [];
  return {
    kind: "worker",
    threadId: worker.id,
    name: worker.name,
    sessionKind: worker.sessionKind,
    agentType: worker.agentType,
    topic,
    worker,
    history,
    hardRules: l1.hardRules,
    memoryIndex: l1.memoryIndex,
    l2RemainingCount: l1.l2RemainingCount,
    recentCheckpoints,
    hasActiveRun: Boolean(store.getActiveRunId(worker.id)),
    isHumanTurn: store.isHumanRunning(worker.id),
  };
}

function resolveCurrentSessionContext(params: {
  store: SessionStore;
  env: NodeJS.ProcessEnv;
  threadId: string;
  secretaryId: string;
  preferredTopicId: string | undefined;
  topicMap: Map<string, Topic>;
  activeTopicIds: Set<string>;
  situation: DeskSituationSnapshot;
  memory?: MemoryStore | undefined;
  snapshots?: SnapshotStore | undefined;
}): { current: RawSessionContextData; focusTopicId: string | null } | null {
  const {
    store,
    env,
    threadId,
    secretaryId,
    preferredTopicId,
    topicMap,
    activeTopicIds,
    situation,
    memory,
    snapshots,
  } = params;
  if (threadId === "secretary") {
    return {
      focusTopicId: preferredTopicId || null,
      current: buildDispatcherData(store, env, {
        threadId: secretaryId,
        name: "常驻秘书",
        sessionKind: "secretary",
        topicId: null,
        topicTitle: null,
        activeTopicIds,
        situation,
        ...(preferredTopicId ? { preferredTopicId } : {}),
        memory,
      }),
    };
  }
  const worker = store.getWorkerSession(threadId);
  if (!worker) return null;
  const topic = topicMap.get(worker.topicId) ?? store.getTopic(worker.topicId);
  if (!topic) return null;
  return {
    focusTopicId: worker.topicId,
    current: buildWorkerData(store, worker, topic, memory, snapshots),
  };
}

function collectSessionContextData(
  store: SessionStore,
  env: NodeJS.ProcessEnv,
  threadId: string,
  preferredTopicId?: string,
  options?: {
    includePeers?: boolean;
    memory?: MemoryStore | undefined;
    snapshots?: SnapshotStore | undefined;
  },
): CollectedSessionContextData | null {
  return store.transaction(() => {
    const allTopics = store.listTopics();
    const activeTopics = allTopics.filter((t) => !t.archivedAt);
    const topicMap = new Map(allTopics.map((t) => [t.id, t]));
    const activeTopicIds = new Set(activeTopics.map((t) => t.id));
    const openItems = store.listAttentionItems({ status: "open" });

    const workersByTopic = new Map<string, WorkerSession[]>();
    for (const topic of activeTopics) {
      workersByTopic.set(
        topic.id,
        store
          .listWorkerSessions(topic.id)
          .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null),
      );
    }

    const situation: DeskSituationSnapshot = {
      openAttentionCount: openItems.length,
      topics: activeTopics.map((topic) => {
        const workers = workersByTopic.get(topic.id) ?? [];
        return {
          topicId: topic.id,
          title: topic.title,
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            state: w.workerState,
            ...(w.lastReceipt?.verificationStatus
              ? { verificationStatus: w.lastReceipt.verificationStatus }
              : {}),
            ...(w.lastReceipt?.treeVerified !== undefined
              ? { treeVerified: w.lastReceipt.treeVerified }
              : {}),
            latestReceiptOneLiner: w.lastReceipt?.summary ?? null,
          })),
        };
      }),
    };

    const secretarySession = store.ensureSecretarySession();
    const resolved = resolveCurrentSessionContext({
      store,
      env,
      threadId,
      secretaryId: secretarySession.id,
      preferredTopicId,
      topicMap,
      activeTopicIds,
      situation,
      memory: options?.memory,
      snapshots: options?.snapshots,
    });
    if (!resolved) return null;
    const { current, focusTopicId } = resolved;

    if (options?.includePeers === false) {
      return { current, peers: [] };
    }

    const peers: RawSessionContextData[] = [];
    const seenIds = new Set<string>();
    const addPeer = (item: RawSessionContextData) => {
      if (seenIds.has(item.threadId)) return;
      seenIds.add(item.threadId);
      peers.push(item);
    };

    if (current.threadId === "secretary") {
      addPeer(current);
    } else {
      addPeer(
        buildDispatcherData(store, env, {
          threadId: secretarySession.id,
          name: "常驻秘书",
          sessionKind: "secretary",
          topicId: null,
          topicTitle: null,
          activeTopicIds,
          situation,
          ...(focusTopicId ? { preferredTopicId: focusTopicId } : {}),
          memory: options?.memory,
        }),
      );
    }

    const allActiveWorkers: Array<{ worker: WorkerSession; topic: Topic }> = [];
    for (const topic of activeTopics) {
      for (const worker of workersByTopic.get(topic.id) ?? []) {
        allActiveWorkers.push({ worker, topic });
      }
    }
    allActiveWorkers.sort((a, b) => {
      const aCurrent = a.worker.id === current.threadId ? 0 : 1;
      const bCurrent = b.worker.id === current.threadId ? 0 : 1;
      if (aCurrent !== bCurrent) return aCurrent - bCurrent;
      const aFocus = focusTopicId && a.topic.id === focusTopicId ? 0 : 1;
      const bFocus = focusTopicId && b.topic.id === focusTopicId ? 0 : 1;
      if (aFocus !== bFocus) return aFocus - bFocus;
      const aPrio = ACTIVE_WORKER_PRIORITY[a.worker.workerState] ?? 9;
      const bPrio = ACTIVE_WORKER_PRIORITY[b.worker.workerState] ?? 9;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return b.worker.updatedAt.localeCompare(a.worker.updatedAt);
    });

    for (const { worker, topic } of allActiveWorkers.slice(0, 6)) {
      if (worker.id === current.threadId) {
        addPeer(current);
      } else {
        addPeer(buildWorkerData(store, worker, topic, options?.memory));
      }
    }

    if (current.sessionKind !== "secretary" && !seenIds.has(current.threadId)) {
      addPeer(current);
    }

    return { current, peers };
  }, "BEGIN");
}
type DispatchWorkerPolicyOptions = {
  activeRunThreadIds?: ReadonlySet<string> | undefined;
  activeHumanTurnWorkerIds?: ReadonlySet<string> | undefined;
  focusLeaseActive?: boolean | undefined;
  allowedCallbackWorkerIds?: ReadonlySet<string> | undefined;
  snapshots?: SnapshotStore | undefined;
};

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
  const dispatchedPrompt = ScoutHandoff.seedWorkerPrompt({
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

export function createDeskOperations(deps: {
  readonly store: SessionStore;
  readonly events: DeskEventBus;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly env: SessionEnvironment;
  readonly defaultWorkspacesDir: string | null;
  readonly memory?: MemoryStore | undefined;
  readonly workflows?: WorkflowSummaryReader | undefined;
  readonly schedules?: { list(): DeskSnapshot["schedules"] } | undefined;
  readonly snapshots?: SnapshotStore | undefined;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  isClosed?(): boolean;
  drainMailbox?(targetThreadId?: string): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ): Promise<void>;
}) {
  const {
    store,
    events,
    emitUpdate,
    env,
    defaultWorkspacesDir,
    memory,
    workflows,
    schedules,
    snapshots,
    skillSessions,
  } = deps;
  const topicCtx = { defaultWorkspacesDir, store, memory, workflows, emitUpdate };
  const handoffCtx = { store, env, memory, emitUpdate };
  const stageCtx = { store, workflows };
  const taskMetaCtx = { store, emitUpdate };
  const deskSnapCtx = { store, workflows, schedules, events, env };
  const sessionSnapCtx = { store, events, skillSessions };
  const attentionCtx: AttentionResolutionDeps = {
    store,
    emitUpdate,
    skillSessions,
    ...(deps.isClosed ? { isClosed: deps.isClosed } : {}),
    ...(deps.drainMailbox ? { drainMailbox: deps.drainMailbox } : {}),
    runGuarded: deps.runGuarded,
    spawnDelegatedTurn: deps.spawnDelegatedTurn,
  };

  return Object.freeze({
    createTopic: (input: CreateTopicBody) => createTopicOp(topicCtx, input),
    updateTopic: (input: { readonly topicId: string; readonly patch: UpdateTopicBody }) =>
      updateTopicOp(topicCtx, input.topicId, input.patch),
    updateTaskMeta: (input: { readonly taskId: string; readonly patch: DeskUpdateTaskMetaBody }) =>
      updateTaskMetaOp(taskMetaCtx, input.taskId, input.patch),
    createCoworkerSession: (input: DeskCreateSessionBody) =>
      createCoworkerSessionOp(taskMetaCtx, input),
    resolveAttentionItem: (input: {
      readonly attentionId: string;
      readonly decision: DeskResolveAttentionDecision;
      readonly note?: string | undefined;
    }) => resolveAttentionItemOp(attentionCtx, input.attentionId, input.decision, input.note),
    handoffSession: (input: { readonly threadId: string; readonly reason?: string | undefined }) =>
      handoffSessionOp(handoffCtx, input.threadId, input.reason),
    getDeskSnapshot: () => getDeskSnapshotOp(deskSnapCtx),
    getSessionSnapshot: (threadId: string) => getSessionSnapshotOp(sessionSnapCtx, threadId),
    getStageLoopView: (topicId: string) => getStageLoopViewOp(stageCtx, topicId),
    collectSessionContext: (input: {
      readonly threadId: string;
      readonly preferredTopicId?: string | undefined;
      readonly includePeers?: boolean | undefined;
    }) =>
      collectSessionContextData(store, env, input.threadId, input.preferredTopicId, {
        ...(input.includePeers !== undefined ? { includePeers: input.includePeers } : {}),
        memory,
        snapshots,
      }),
    listTopicsSummary: () => listTopicsSummary(store, workflows),
    buildSituationSnapshot: () => buildSituationSnapshot(store, workflows),
  });
}
