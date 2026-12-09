import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type Checkpoint,
  checkpointSchema,
  type StageLoopCounts,
  type StageLoopItem,
  type StageLoopNode,
  type StageLoopStatusBucket,
  type StageLoopView,
  type TaskLifecycleMode,
  type TaskMeta,
  type TaskRewoundMessageGroup,
  type TaskStageVisit,
  type TaskTodo,
  taskMetaSchema,
  topicSchema,
  workerReceiptSchema,
} from "../contracts/index.js";
import { decodeText, stmt } from "./storage-text.js";

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

interface StoredTaskMetaJson {
  initialized?: boolean;
  lifecycleMode?: TaskLifecycleMode;
  stage?: string | null;
  stageHistory?: TaskStageVisit[];
  bounceCount?: number;
  todos?: TaskTodo[];
  originSessionId?: string | null;
  originMessageId?: string | null;
  originText?: string;
  activeExecCount?: number;
  rewoundMessageGroups?: TaskRewoundMessageGroup[];
}

export function isMessageExcludedByRewind(
  messageId: string,
  groups: readonly TaskRewoundMessageGroup[] | undefined,
): boolean {
  if (!groups || groups.length === 0) return false;
  return groups.some((g) => g.excludedMessageIds.includes(messageId));
}

export function parseTaskMetaFromThreadRow(row: Row): TaskMeta | null {
  let raw: StoredTaskMetaJson = {};
  try {
    raw = JSON.parse(String(row.meta_json ?? "{}")) as StoredTaskMetaJson;
  } catch {
    return null;
  }
  if (!raw.initialized) return null;
  const ts = String(row.updated_at ?? nowIso());
  return taskMetaSchema.parse({
    taskId: String(row.id),
    lifecycleMode: raw.lifecycleMode ?? "ephemeral",
    stage: raw.stage ?? null,
    stageHistory: Array.isArray(raw.stageHistory) ? raw.stageHistory : [],
    bounceCount: Number(raw.bounceCount ?? 0),
    todos: Array.isArray(raw.todos) ? raw.todos : [],
    originSessionId: raw.originSessionId ?? null,
    originMessageId: raw.originMessageId ?? null,
    originText: typeof raw.originText === "string" ? raw.originText : "",
    activeExecCount: Number(raw.activeExecCount ?? 0),
    lastHeartbeatAt: String(row.last_heartbeat_at ?? ts),
    undeliveredCompletion: Number(row.undelivered_completion ?? 0) === 1,
    rewoundMessageGroups: Array.isArray(raw.rewoundMessageGroups) ? raw.rewoundMessageGroups : [],
    updatedAt: ts,
  });
}

function writeTaskMeta(db: DatabaseSync, meta: TaskMeta): void {
  const payload: StoredTaskMetaJson = {
    initialized: true,
    lifecycleMode: meta.lifecycleMode,
    stage: meta.stage,
    stageHistory: meta.stageHistory,
    bounceCount: meta.bounceCount,
    todos: meta.todos,
    originSessionId: meta.originSessionId,
    originMessageId: meta.originMessageId,
    originText: meta.originText,
    activeExecCount: meta.activeExecCount,
    rewoundMessageGroups: meta.rewoundMessageGroups,
  };
  stmt(
    db,
    `UPDATE threads
     SET meta_json = ?, last_heartbeat_at = ?, undelivered_completion = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    JSON.stringify(payload),
    meta.lastHeartbeatAt,
    meta.undeliveredCompletion ? 1 : 0,
    meta.updatedAt,
    meta.taskId,
  );
}

export function getTaskMeta(db: DatabaseSync, taskId: string): TaskMeta | null {
  const row = stmt(
    db,
    "SELECT id, meta_json, last_heartbeat_at, undelivered_completion, updated_at FROM threads WHERE id = ?",
  ).get(taskId);
  return row ? parseTaskMetaFromThreadRow(row) : null;
}

export function ensureTaskMeta(
  db: DatabaseSync,
  input: {
    taskId: string;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string | null;
    originSessionId?: string | null;
    originMessageId?: string | null;
    originText?: string;
  },
): TaskMeta {
  const existing = getTaskMeta(db, input.taskId);
  const ts = nowIso();
  if (!existing) {
    const stageHistory: TaskStageVisit[] = input.stage
      ? [{ stage: input.stage, enteredAt: ts, status: "active", checkpointId: null }]
      : [];
    const meta = taskMetaSchema.parse({
      taskId: input.taskId,
      lifecycleMode: input.lifecycleMode ?? "ephemeral",
      stage: input.stage ?? null,
      stageHistory,
      bounceCount: 0,
      todos: [],
      originSessionId: input.originSessionId ?? null,
      originMessageId: input.originMessageId ?? null,
      originText: input.originText ?? "",
      activeExecCount: 0,
      lastHeartbeatAt: ts,
      undeliveredCompletion: false,
      updatedAt: ts,
    });
    writeTaskMeta(db, meta);
    return meta;
  }
  const updated = taskMetaSchema.parse({
    ...existing,
    lifecycleMode: input.lifecycleMode ?? existing.lifecycleMode,
    originSessionId: input.originSessionId ?? existing.originSessionId,
    originMessageId: input.originMessageId ?? existing.originMessageId,
    originText: input.originText ? input.originText : existing.originText,
    lastHeartbeatAt: ts,
    updatedAt: ts,
  });
  writeTaskMeta(db, updated);
  return updated;
}

export function validateTaskStage(
  topicStages: readonly string[],
  stage: string | null | undefined,
):
  | { ok: true; stage: string | null | undefined }
  | { ok: false; code: "invalid_stage"; allowedStages: readonly string[] } {
  if (stage === undefined || stage === null) return { ok: true, stage };
  const trimmed = stage.trim();
  if (!trimmed) return { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  if (topicStages.length > 0) {
    return topicStages.includes(trimmed)
      ? { ok: true, stage: trimmed }
      : { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  }
  if ([...trimmed].length > 16 || /[\s，,。；;：:（）()[\]|]/.test(trimmed)) {
    return { ok: false, code: "invalid_stage", allowedStages: [] };
  }
  return { ok: true, stage: trimmed };
}

export function updateTaskMeta(
  db: DatabaseSync,
  topicStages: readonly string[],
  taskId: string,
  patch: {
    stage?: string | null;
    bounce?: boolean;
    note?: string;
    todos?: TaskTodo[];
    lifecycleMode?: TaskLifecycleMode;
    checkpointId?: string | null;
    markDone?: boolean;
    addRewoundGroup?: TaskRewoundMessageGroup;
    restoreMessageIds?: readonly string[];
  },
): TaskMeta | null {
  const existing = getTaskMeta(db, taskId);
  if (!existing) return null;
  const ts = nowIso();
  const cleanNote = patch.note?.trim().slice(0, 300) || undefined;
  const nextHistory = existing.stageHistory.map((item) => ({ ...item }));
  let nextStage = existing.stage;
  let nextBounce = existing.bounceCount;
  const stageCheck = validateTaskStage(topicStages, patch.stage);
  const safePatchStage = stageCheck.ok ? stageCheck.stage : undefined;

  if (safePatchStage !== undefined && safePatchStage !== existing.stage) {
    const prevIdx = existing.stage ? topicStages.indexOf(existing.stage) : -1;
    const nextIdx = safePatchStage ? topicStages.indexOf(safePatchStage) : -1;
    const revisited =
      safePatchStage !== null && existing.stageHistory.some((e) => e.stage === safePatchStage);
    const isBounce =
      patch.bounce === true || (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx) || revisited;
    const lastIdx = nextHistory.length - 1;
    const prevVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
    if (prevVisit && prevVisit.status === "active") {
      nextHistory[lastIdx] = { ...prevVisit, status: isBounce ? "bounced" : "passed" };
    }
    if (isBounce) nextBounce += 1;
    if (safePatchStage !== null) {
      nextHistory.push({
        stage: safePatchStage,
        enteredAt: ts,
        status: patch.markDone ? "done" : "active",
        checkpointId: patch.checkpointId ?? null,
        ...(cleanNote ? { note: cleanNote } : {}),
      });
    }
    nextStage = safePatchStage;
  } else {
    const targetStage = nextStage ?? topicStages[0] ?? null;
    if (patch.bounce === true) {
      nextBounce += 1;
      if (targetStage) {
        nextHistory.push({
          stage: targetStage,
          enteredAt: ts,
          status: "bounced",
          checkpointId: patch.checkpointId ?? null,
          ...(cleanNote ? { note: cleanNote } : {}),
        });
      }
    } else if (cleanNote && targetStage && !patch.markDone && patch.checkpointId === undefined) {
      nextHistory.push({
        stage: targetStage,
        enteredAt: ts,
        status: "active",
        checkpointId: null,
        note: cleanNote,
      });
    } else {
      const lastIdx = nextHistory.length - 1;
      const lastVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
      if (
        lastVisit &&
        lastVisit.status !== "bounced" &&
        (!cleanNote || !lastVisit.note || lastVisit.note === cleanNote)
      ) {
        nextHistory[lastIdx] = {
          ...lastVisit,
          ...(patch.markDone ? { status: "done" as const } : {}),
          ...(patch.checkpointId !== undefined ? { checkpointId: patch.checkpointId } : {}),
          ...(cleanNote ? { note: cleanNote } : {}),
        };
      } else if (targetStage && (patch.markDone || cleanNote)) {
        nextHistory.push({
          stage: targetStage,
          enteredAt: ts,
          status: patch.markDone ? "done" : "active",
          checkpointId: patch.checkpointId ?? null,
          ...(cleanNote ? { note: cleanNote } : {}),
        });
      }
    }
  }

  const restoreSet =
    patch.restoreMessageIds && patch.restoreMessageIds.length > 0
      ? new Set(patch.restoreMessageIds)
      : null;
  const baseRewoundGroups = restoreSet
    ? existing.rewoundMessageGroups
        .map((g) => ({
          ...g,
          excludedMessageIds: g.excludedMessageIds.filter((id) => !restoreSet.has(id)),
        }))
        .filter((g) => g.excludedMessageIds.length > 0)
    : existing.rewoundMessageGroups;
  const nextRewoundGroups = patch.addRewoundGroup
    ? [...baseRewoundGroups, patch.addRewoundGroup]
    : baseRewoundGroups;

  const updated = taskMetaSchema.parse({
    ...existing,
    lifecycleMode: patch.lifecycleMode ?? existing.lifecycleMode,
    stage: nextStage,
    stageHistory: nextHistory,
    bounceCount: nextBounce,
    todos: patch.todos ?? existing.todos,
    rewoundMessageGroups: nextRewoundGroups,
    lastHeartbeatAt: ts,
    updatedAt: ts,
  });
  writeTaskMeta(db, updated);
  return updated;
}

export function touchTaskHeartbeat(db: DatabaseSync, taskId: string): void {
  const ts = nowIso();
  stmt(db, "UPDATE threads SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(
    ts,
    ts,
    taskId,
  );
}

export function adjustTaskActiveExecCount(db: DatabaseSync, taskId: string, delta: number): number {
  const existing = getTaskMeta(db, taskId);
  if (!existing) return 0;
  const next = Math.max(0, existing.activeExecCount + delta);
  const ts = nowIso();
  writeTaskMeta(db, { ...existing, activeExecCount: next, lastHeartbeatAt: ts, updatedAt: ts });
  return next;
}

export function setTaskUndeliveredCompletion(
  db: DatabaseSync,
  taskId: string,
  undelivered: boolean,
): void {
  stmt(db, "UPDATE threads SET undelivered_completion = ?, updated_at = ? WHERE id = ?").run(
    undelivered ? 1 : 0,
    nowIso(),
    taskId,
  );
}

export function listStalledTaskCandidates(db: DatabaseSync, staleBeforeIso: string) {
  const rows = stmt(
    db,
    `SELECT id, topic_id, name, meta_json, last_heartbeat_at, undelivered_completion, updated_at
     FROM threads
     WHERE session_kind = 'worker' AND worker_state = 'running' AND last_heartbeat_at IS NOT NULL AND last_heartbeat_at < ?`,
  ).all(staleBeforeIso);
  return rows.map((row) => {
    const meta = parseTaskMetaFromThreadRow(row);
    return {
      taskId: String(row.id),
      topicId: String(row.topic_id),
      taskName: String(row.name),
      originSessionId: meta?.originSessionId ?? null,
      lastHeartbeatAt: String(row.last_heartbeat_at),
      activeExecCount: meta?.activeExecCount ?? 0,
    };
  });
}

export function listUndeliveredCompletedTasks(db: DatabaseSync) {
  const rows = stmt(
    db,
    `SELECT id, topic_id, name, last_receipt_json, meta_json, last_heartbeat_at, undelivered_completion, updated_at
     FROM threads
     WHERE session_kind = 'worker' AND worker_state = 'done' AND undelivered_completion = 1`,
  ).all();
  return rows.map((row) => {
    const meta = parseTaskMetaFromThreadRow(row);
    const receipt = row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null;
    return {
      taskId: String(row.id),
      topicId: String(row.topic_id),
      taskName: String(row.name),
      originSessionId: meta?.originSessionId ?? null,
      summary: receipt?.summary ?? "后台任务已完成（巡检补投递）。",
    };
  });
}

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

function parseTopicRow(row: Row) {
  return topicSchema.parse({
    id: row.id,
    title: decodeText(row.title),
    capabilityPackIds: JSON.parse(String(row.capability_pack_ids ?? "[]")),
    autoDispatch: Number(row.auto_dispatch) === 1,
    memoryDoc: decodeText(row.memory_doc),
    workspacePath: row.workspace_path ?? null,
    stages: JSON.parse(String(row.stages_json ?? "[]")),
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export function buildStageLoopView(db: DatabaseSync, topicId: string): StageLoopView | null {
  const isGlobal = topicId === "__all__";
  const topicRows = isGlobal
    ? stmt(db, "SELECT * FROM topics WHERE archived_at IS NULL ORDER BY updated_at DESC").all()
    : stmt(db, "SELECT * FROM topics WHERE id = ?").all(topicId);
  if (!isGlobal && topicRows.length === 0) return null;

  const topics = topicRows.map(parseTopicRow);
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const combinedStages: string[] = [];
  for (const t of topics) {
    for (const st of t.stages) {
      if (!combinedStages.includes(st)) combinedStages.push(st);
    }
  }

  const queryRows = (allSql: string, scopedSql: string) =>
    isGlobal ? stmt(db, allSql).all() : stmt(db, scopedSql).all(topicId);

  const workerRows = queryRows(
    "SELECT * FROM threads WHERE session_kind = 'worker' ORDER BY created_at DESC, rowid DESC",
    "SELECT * FROM threads WHERE session_kind = 'worker' AND topic_id = ? ORDER BY created_at DESC, rowid DESC",
  ).filter((r) => topicById.has(String(r.topic_id)));

  const openAttentionRows = queryRows(
    "SELECT id, type, worker_session_id, topic_id FROM attention_items WHERE status = 'open' AND worker_session_id IS NOT NULL ORDER BY created_at DESC",
    "SELECT id, type, worker_session_id, topic_id FROM attention_items WHERE topic_id = ? AND status = 'open' AND worker_session_id IS NOT NULL ORDER BY created_at DESC",
  );

  const openBlockingTaskIds = new Set<string>();
  const openReviewByTaskId = new Map<string, string>();
  for (const r of openAttentionRows) {
    const wid = String(r.worker_session_id);
    if (String(r.type) === "READY_FOR_REVIEW") {
      if (!openReviewByTaskId.has(wid)) openReviewByTaskId.set(wid, String(r.id));
    } else {
      openBlockingTaskIds.add(wid);
    }
  }

  const resolvedReviewRows = queryRows(
    "SELECT worker_session_id, status FROM attention_items WHERE type = 'READY_FOR_REVIEW' AND status != 'open' AND worker_session_id IS NOT NULL ORDER BY updated_at DESC",
    "SELECT worker_session_id, status FROM attention_items WHERE topic_id = ? AND type = 'READY_FOR_REVIEW' AND status != 'open' AND worker_session_id IS NOT NULL ORDER BY updated_at DESC",
  );
  const lastClosedReviewByTaskId = new Map<string, string>();
  for (const r of resolvedReviewRows) {
    const wid = String(r.worker_session_id);
    if (!lastClosedReviewByTaskId.has(wid)) lastClosedReviewByTaskId.set(wid, String(r.status));
  }

  const checkpointsByTaskId = new Map<string, Checkpoint[]>();
  for (const row of queryRows(
    "SELECT * FROM checkpoints ORDER BY created_at ASC, rowid ASC",
    "SELECT * FROM checkpoints WHERE topic_id = ? ORDER BY created_at ASC, rowid ASC",
  )) {
    const cp = checkpointFromRow(row);
    if (!cp.taskId || !topicById.has(cp.topicId)) continue;
    const list = checkpointsByTaskId.get(cp.taskId);
    if (list) list.push(cp);
    else checkpointsByTaskId.set(cp.taskId, [cp]);
  }

  const stageCounts: Record<string, number> = {};
  for (const s of combinedStages) stageCounts[s] = 0;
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

  for (const w of workerRows) {
    const taskId = String(w.id);
    const wTopic = topicById.get(String(w.topic_id));
    if (!wTopic) continue;
    const workerState = String(w.worker_state);
    const meta = parseTaskMetaFromThreadRow(w);
    const receipt = w.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(w.last_receipt_json)))
      : null;
    const taskCheckpoints = checkpointsByTaskId.get(taskId) ?? [];
    const rawStage = meta?.stage ?? wTopic.stages[0] ?? null;
    const currentStage =
      rawStage && (wTopic.stages.length === 0 || wTopic.stages.includes(rawStage))
        ? rawStage
        : (wTopic.stages[0] ?? null);
    const bounceCount = meta?.bounceCount ?? 0;
    const pendingReviewAttentionId = openReviewByTaskId.get(taskId) ?? null;

    let reviewState: StageLoopItem["reviewState"] = "none";
    if (pendingReviewAttentionId) {
      reviewState = "pending_review";
      counts.pendingReview += 1;
    } else if (workerState === "done") {
      reviewState = lastClosedReviewByTaskId.get(taskId) === "resolved" ? "approved" : "none";
    } else if (bounceCount > 0 && lastClosedReviewByTaskId.get(taskId) === "dismissed") {
      reviewState = "rejected";
    }

    let bucket: StageLoopStatusBucket = "in_progress";
    if (
      workerState === "waiting_user" ||
      openBlockingTaskIds.has(taskId) ||
      pendingReviewAttentionId !== null
    ) {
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
    counts.total += 1;
    if (currentStage) stageCounts[currentStage] = (stageCounts[currentStage] ?? 0) + 1;

    const updatedAtStr = String(w.updated_at);
    const updatedMs = Date.parse(updatedAtStr);
    const isTrulyClosed = workerState === "done" && !pendingReviewAttentionId;
    const staleHours =
      isTrulyClosed || !Number.isFinite(updatedMs)
        ? 0
        : Math.max(0, Math.floor((nowMs - updatedMs) / 3_600_000));

    const nodeByStage = new Map<string, StageLoopNode>();
    for (const visit of meta?.stageHistory ?? []) {
      if (wTopic.stages.length > 0 && !wTopic.stages.includes(visit.stage)) continue;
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
    for (const cp of taskCheckpoints) {
      const st = cp.stage ?? currentStage;
      if (!st || nodeByStage.has(st)) continue;
      const stageStatus = workerState === "done" && !pendingReviewAttentionId ? "done" : "passed";
      nodeByStage.set(st, {
        stage: st,
        status: stageStatus,
        visitedCount: 1,
        bounceCount: 0,
        lastEnteredAt: cp.createdAt,
        checkpointId: cp.id,
        intentSummary: cp.intentSummary,
        decisionNotes: cp.decisionNotes,
        linkedFiles: cp.files.map((f) => f.path),
        notes: [
          {
            at: cp.createdAt,
            status: stageStatus,
            note: cp.intentSummary,
          },
        ],
      });
    }

    for (const st of nodeByStage.keys()) {
      if (!combinedStages.includes(st)) {
        combinedStages.push(st);
        stageCounts[st] = stageCounts[st] ?? 0;
      }
    }
    if (currentStage && !combinedStages.includes(currentStage)) {
      combinedStages.push(currentStage);
      stageCounts[currentStage] = stageCounts[currentStage] ?? 0;
    }

    items.push({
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
    });
  }

  return {
    projectId: isGlobal ? "__all__" : (topics[0]?.id ?? topicId),
    projectTitle: isGlobal ? "全部项目" : (topics[0]?.title ?? "项目"),
    workspacePath: isGlobal ? null : (topics[0]?.workspacePath ?? null),
    stages: combinedStages,
    counts,
    stageCounts,
    items,
  };
}
