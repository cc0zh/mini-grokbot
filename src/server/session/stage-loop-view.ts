import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type {
  StageLoopCounts,
  StageLoopItem,
  StageLoopNode,
  StageLoopStatusBucket,
  StageLoopView,
  StageSubagentMode,
  StageSubagentSummary,
} from "../../shared/http.js";
import type { TaskMeta, Topic, WorkerSession } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import { type Checkpoint, checkpointSchema } from "../../shared/workspace-protocol.js";
import { decodeText, stmt } from "../infra/sql-primitives.js";
import type { SessionStore } from "./session-store.js";

type Row = Record<string, SQLOutputValue>;

function checkpointFromRow(row: Row): Checkpoint {
  return checkpointSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    taskId: row.task_id ?? null,
    parentSessionId: row.parent_session_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    stage: row.stage ?? null,
    kind: row.kind,
    intentSummary: String(decodeText(row.intent_summary)),
    decisionNotes: String(decodeText(row.decision_notes)),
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
      if (hasWorkflowRunIdInPayloadJson(r.payload_json)) openBlockingTaskIds.add(wid);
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

export function buildStageLoopView(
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
