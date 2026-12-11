import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type Checkpoint,
  checkpointSchema,
  type StageLoopCounts,
  type StageLoopItem,
  type StageLoopNode,
  type StageLoopStatusBucket,
  type StageLoopView,
  type StageSubagentMode,
  type StageSubagentSummary,
  type TaskMeta,
  type Topic,
  topicSchema,
  workerReceiptSchema,
} from "../contracts/index.js";
import { parseTaskMetaFromThreadRow } from "./row-mappers.js";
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

function parseTopicRow(row: Row): Topic {
  return topicSchema.parse({
    id: row.id,
    title: decodeText(row.title),
    capabilityPackIds: JSON.parse(String(row.capability_pack_ids ?? "[]")),
    autoDispatch: Number(row.auto_dispatch) === 1,
    memoryDoc: "",
    workspacePath: row.workspace_path ?? null,
    stages: JSON.parse(String(row.stages_json ?? "[]")),
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function indexStageLoopLookups(
  queryRows: (allSql: string, scopedSql: string) => Row[],
  topicById: Map<string, Topic>,
) {
  const openBlockingTaskIds = new Set<string>();
  const openReviewByTaskId = new Map<string, string>();
  const openRows = queryRows(
    "SELECT id, type, worker_session_id, topic_id FROM attention_items WHERE status = 'open' AND worker_session_id IS NOT NULL ORDER BY created_at DESC",
    "SELECT id, type, worker_session_id, topic_id FROM attention_items WHERE topic_id = ? AND status = 'open' AND worker_session_id IS NOT NULL ORDER BY created_at DESC",
  );
  for (const r of openRows) {
    const wid = String(r.worker_session_id);
    if (String(r.type) === "READY_FOR_REVIEW") {
      if (!openReviewByTaskId.has(wid)) openReviewByTaskId.set(wid, String(r.id));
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

  return { openBlockingTaskIds, openReviewByTaskId, lastClosedReviewByTaskId, checkpointsByTaskId };
}

function classifyWorkerStatus(input: {
  workerState: string;
  bounceCount: number;
  pendingReviewAttentionId: string | null;
  hasOpenBlocking: boolean;
  lastClosedReview: string | undefined;
  counts: StageLoopCounts;
}): { reviewState: StageLoopItem["reviewState"]; bucket: StageLoopStatusBucket } {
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
  if (workerState === "waiting_user" || hasOpenBlocking || pendingReviewAttentionId !== null) {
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
    nextNotes.push({ at: visit.enteredAt, status: visit.status, note: visit.note.trim() });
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
  topicStages: readonly string[];
  meta: TaskMeta | null;
  taskCheckpoints: readonly Checkpoint[];
  currentStage: string | null;
  isTrulyClosed: boolean;
}): Map<string, StageLoopNode> {
  const { topicStages, meta, taskCheckpoints, currentStage, isTrulyClosed } = input;
  const nodeByStage = new Map<string, StageLoopNode>();
  for (const visit of meta?.stageHistory ?? []) {
    if (topicStages.length > 0 && !topicStages.includes(visit.stage)) continue;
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

function buildSubagentsByParent(
  db: DatabaseSync,
  childRows: readonly Row[],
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
    const receiptRows = stmt(
      db,
      "SELECT receipt_id FROM tool_receipts WHERE thread_id = ? ORDER BY created_at DESC, seq DESC LIMIT 12",
    ).all(threadId);
    const entry: StageSubagentSummary = {
      threadId,
      name: String(row.name),
      mode: resolveSubagentMode(db, row, snapshotId),
      status: String(row.worker_state ?? "idle"),
      snapshotId,
      summary: receipt?.summary ?? "",
      blocker: receipt?.blocker ?? null,
      receiptIds: receiptRows.map((r) => String(r.receipt_id)),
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
  const rawStage = meta?.stage ?? wTopic.stages[0] ?? null;
  const currentStage =
    rawStage && (wTopic.stages.length === 0 || wTopic.stages.includes(rawStage))
      ? rawStage
      : (wTopic.stages[0] ?? null);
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
    topicStages: wTopic.stages,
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

  const topics = topicRows.map(parseTopicRow);
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const combinedStages = [...new Set(topics.flatMap((t) => t.stages))];
  const queryRows = (allSql: string, scopedSql: string) =>
    isGlobal ? stmt(db, allSql).all() : stmt(db, scopedSql).all(topicId);

  const workerRows = queryRows(
    "SELECT t.*, COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count FROM threads t WHERE t.session_kind = 'worker' ORDER BY t.created_at DESC, t.rowid DESC",
    "SELECT t.*, COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count FROM threads t WHERE t.session_kind = 'worker' AND t.topic_id = ? ORDER BY t.created_at DESC, t.rowid DESC",
  ).filter((r) => topicById.has(String(r.topic_id)));

  const lookups = indexStageLoopLookups(queryRows, topicById);
  const stageCounts: Record<string, number> = Object.fromEntries(combinedStages.map((s) => [s, 0]));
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

  const topLevelWorkers: Row[] = [];
  const childWorkers: Row[] = [];
  for (const w of workerRows) {
    if (Number(w.depth ?? 1) >= 2) childWorkers.push(w);
    else topLevelWorkers.push(w);
  }
  const subagentsByParent = buildSubagentsByParent(db, childWorkers);

  for (const w of topLevelWorkers) {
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
