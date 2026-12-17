import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { type AgentType, agentTypeSchema } from "../contracts/agent-primitives.js";
import type { StageLoopView } from "../contracts/desk-views.js";
import { type Topic, workerReceiptSchema } from "../contracts/domain.js";
import {
  type Checkpoint,
  checkpointSchema,
  type StageLoopCounts,
  type StageLoopItem,
  type StageLoopNode,
  type StageLoopStatusBucket,
  type StageSubagentMode,
  type StageSubagentSummary,
  type TaskMeta,
} from "../contracts/workspace-schemas.js";
import { ReceiptStore } from "./receipt-store.js";
import { parseRawThreadMeta, parseTaskMetaFromThreadRow, topicFromRow } from "./row-mappers.js";
import { decodeText, stmt } from "./sql-primitives.js";
import { WorkflowStore } from "./workflow-store.js";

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

function indexStageLoopLookups(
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
  const cpRows = queryRows(
    "SELECT * FROM checkpoints ORDER BY created_at ASC, rowid ASC",
    "SELECT * FROM checkpoints WHERE topic_id = ? ORDER BY created_at ASC, rowid ASC",
  );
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
  db: DatabaseSync,
  row: Row,
  snapshotId: string | null,
): StageSubagentMode {
  const rawMeta = parseRawThreadMeta(row);
  if (rawMeta.subagentMode === "scout" || rawMeta.subagentMode === "subworker") {
    return rawMeta.subagentMode;
  }
  const agentType = String(row.agent_type ?? "");
  if (agentType === "scout" || agentType === "reviewer") return "scout";
  if (snapshotId) {
    const snap = stmt(db, "SELECT sandbox_mode FROM snapshots WHERE id = ?").get(snapshotId);
    if (snap?.sandbox_mode === "cow_isolated") return "subworker";
    if (snap?.sandbox_mode === "readonly_shared") return "scout";
  }
  const latestSnap = stmt(
    db,
    "SELECT sandbox_mode FROM snapshots WHERE owner_thread_id = ? ORDER BY created_at DESC LIMIT 1",
  ).get(String(row.id));
  return latestSnap?.sandbox_mode === "cow_isolated" ? "subworker" : "scout";
}

export function buildSubagentSummariesForParent(
  db: DatabaseSync,
  parentThreadId: string,
  workspacePath: string | null = null,
  fallbackBlobDir: string | null = null,
): StageSubagentSummary[] {
  const childRows = stmt(
    db,
    `SELECT * FROM threads
     WHERE session_kind = 'subagent' AND workflow_run_id IS NULL AND parent_thread_id = ?
     ORDER BY created_at ASC, rowid ASC`,
  ).all(parentThreadId);
  return (
    buildSubagentsByParent(db, childRows, workspacePath, fallbackBlobDir).get(parentThreadId) ?? []
  );
}

function buildSubagentsByParent(
  db: DatabaseSync,
  childRows: readonly Row[],
  workspacePath: string | null = null,
  fallbackBlobDir: string | null = null,
): Map<string, StageSubagentSummary[]> {
  const byParent = new Map<string, StageSubagentSummary[]>();
  for (const row of childRows) {
    const parentId = row.parent_thread_id ? String(row.parent_thread_id) : "";
    if (!parentId) continue;
    const threadId = String(row.id);
    const snapshotId = row.active_snapshot_id ? String(row.active_snapshot_id) : null;
    const receipt = row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null;
    const parsedAgentType = agentTypeSchema.safeParse(row.agent_type);
    const agentType: AgentType = parsedAgentType.success ? parsedAgentType.data : "worker";
    const toolReceipts = ReceiptStore.listTurnReceipts(db, {
      threadId,
      workspacePath,
      fallbackBlobDir,
      limit: 24,
    });
    const lastAssistant = stmt(
      db,
      "SELECT thinking_text FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
    ).get(threadId);
    const rawThinking =
      lastAssistant?.thinking_text !== null && lastAssistant?.thinking_text !== undefined
        ? decodeText(lastAssistant.thinking_text)
        : "";
    const entry: StageSubagentSummary = {
      threadId,
      name: String(row.name),
      agentType,
      mode: resolveSubagentMode(db, row, snapshotId),
      status: String(row.worker_state ?? "idle"),
      snapshotId,
      summary: receipt?.summary ?? "",
      blocker: receipt?.blocker ?? null,
      thinkingText: rawThinking.length > 0 ? rawThinking : null,
      receiptIds: toolReceipts.slice(0, 12).map((r) => r.receiptId),
      toolReceipts,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
    const bucket = byParent.get(parentId);
    if (bucket) bucket.push(entry);
    else byParent.set(parentId, [entry]);
  }
  return byParent;
}

function buildStageLoopItem(input: {
  w: Row;
  wTopic: Topic;
  lookups: ReturnType<typeof indexStageLoopLookups>;
  counts: StageLoopCounts;
  stageCounts: Record<string, number>;
  combinedStages: string[];
  nowMs: number;
  subagents: StageSubagentSummary[];
}): StageLoopItem {
  const { w, wTopic, lookups, counts, stageCounts, combinedStages, nowMs } = input;
  const taskId = String(w.id);
  const workerState = String(w.worker_state);
  const meta = parseTaskMetaFromThreadRow(w);
  const receipt = w.last_receipt_json
    ? workerReceiptSchema.parse(JSON.parse(String(w.last_receipt_json)))
    : null;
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

  const updatedAtStr = String(w.updated_at);
  const isTrulyClosed = workerState === "done" && !pendingReviewAttentionId;
  const staleHours = computeStaleHours(updatedAtStr, isTrulyClosed, nowMs);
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
    title: String(w.name),
    lifecycleMode: meta?.lifecycleMode ?? "ephemeral",
    workerState,
    bucket,
    reviewState,
    pendingReviewAttentionId,
    staleHours,
    currentStage,
    bounceCount,
    summary: receipt?.summary ?? (meta?.originText || String(w.name)),
    originSessionId:
      meta?.originSessionId ?? (w.parent_thread_id ? String(w.parent_thread_id) : null),
    originMessageId: meta?.originMessageId ?? null,
    originText: meta?.originText ?? "",
    createdAt: String(w.created_at),
    updatedAt: updatedAtStr,
    nodes: [...nodeByStage.values()],
    linkedFiles: [...new Set(taskCheckpoints.flatMap((cp) => cp.files.map((f) => f.path)))],
    checkpoints: taskCheckpoints,
    subagents: input.subagents,
  };
}

export function buildStageLoopView(db: DatabaseSync, topicId: string): StageLoopView | null {
  const isGlobal = topicId === "__all__";
  const topicRows = isGlobal
    ? stmt(db, "SELECT * FROM topics WHERE archived_at IS NULL ORDER BY updated_at DESC").all()
    : stmt(db, "SELECT * FROM topics WHERE id = ?").all(topicId);
  if (!isGlobal && topicRows.length === 0) return null;

  const topics = topicRows.map(topicFromRow);
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const combinedStages: string[] = [];
  const queryRows = (allSql: string, scopedSql: string) =>
    isGlobal ? stmt(db, allSql).all() : stmt(db, scopedSql).all(topicId);

  const coworkerRows = queryRows(
    "SELECT t.*, COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count FROM threads t WHERE t.session_kind = 'coworker' AND t.dismissed_at IS NULL ORDER BY t.created_at DESC, t.rowid DESC",
    "SELECT t.*, COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count FROM threads t WHERE t.session_kind = 'coworker' AND t.dismissed_at IS NULL AND t.topic_id = ? ORDER BY t.created_at DESC, t.rowid DESC",
  ).filter((r) => topicById.has(String(r.topic_id)));

  const childRows = queryRows(
    "SELECT t.* FROM threads t WHERE t.session_kind = 'subagent' AND t.workflow_run_id IS NULL ORDER BY t.created_at ASC, t.rowid ASC",
    "SELECT t.* FROM threads t WHERE t.session_kind = 'subagent' AND t.workflow_run_id IS NULL AND t.topic_id = ? ORDER BY t.created_at ASC, t.rowid ASC",
  ).filter((r) => topicById.has(String(r.topic_id)));

  const lookups = indexStageLoopLookups(queryRows, topicById);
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
    db,
    childRows,
    isGlobal ? null : (topics[0]?.workspacePath ?? null),
    null,
  );

  for (const w of coworkerRows) {
    const wTopic = topicById.get(String(w.topic_id));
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
        subagents: subagentsByParent.get(String(w.id)) ?? [],
      }),
    );
  }

  const workflowRuns = WorkflowStore.listSummariesByTopic(db, topicId);

  return {
    projectId: isGlobal ? "__all__" : (topics[0]?.id ?? topicId),
    projectTitle: isGlobal ? "全部项目" : (topics[0]?.title ?? "项目"),
    workspacePath: isGlobal ? null : (topics[0]?.workspacePath ?? null),
    stages: combinedStages,
    counts,
    stageCounts,
    items,
    workflowRuns,
  };
}
