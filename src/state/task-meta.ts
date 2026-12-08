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
  type TaskStageVisit,
  type TaskTodo,
  taskMetaSchema,
  topicSchema,
  workerReceiptSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

function taskMetaFromRow(row: Row): TaskMeta {
  return taskMetaSchema.parse({
    taskId: row.task_id,
    lifecycleMode: row.lifecycle_mode,
    stage: row.stage ?? null,
    stageHistory: JSON.parse(String(row.stage_history_json ?? "[]")),
    bounceCount: Number(row.bounce_count ?? 0),
    todos: JSON.parse(String(row.todos_json ?? "[]")),
    originSessionId: row.origin_session_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    originText: String(decodeText(row.origin_text)),
    activeExecCount: Number(row.active_exec_count ?? 0),
    lastHeartbeatAt: row.last_heartbeat_at,
    undeliveredCompletion: Number(row.undelivered_completion ?? 0) === 1,
    updatedAt: row.updated_at,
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

export function getTaskMeta(db: DatabaseSync, taskId: string): TaskMeta | null {
  const row = db.prepare("SELECT * FROM task_meta WHERE task_id = ?").get(taskId);
  return row ? taskMetaFromRow(row) : null;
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
    db.prepare(
      `INSERT INTO task_meta (
         task_id, lifecycle_mode, stage, stage_history_json, bounce_count,
         todos_json, origin_session_id, origin_message_id, origin_text,
         active_exec_count, last_heartbeat_at, undelivered_completion, updated_at
       ) VALUES (?, ?, ?, ?, 0, '[]', ?, ?, ?, 0, ?, 0, ?)`,
    ).run(
      meta.taskId,
      meta.lifecycleMode,
      meta.stage,
      JSON.stringify(meta.stageHistory),
      meta.originSessionId,
      meta.originMessageId,
      encodeText(meta.originText),
      meta.lastHeartbeatAt,
      meta.updatedAt,
    );
    return meta;
  }

  const nextOriginText = input.originText ? input.originText : existing.originText;
  const row = db
    .prepare(
      `UPDATE task_meta
       SET lifecycle_mode = ?,
           origin_session_id = COALESCE(?, origin_session_id),
           origin_message_id = COALESCE(?, origin_message_id),
           origin_text = ?,
           last_heartbeat_at = ?,
           updated_at = ?
       WHERE task_id = ?
       RETURNING *`,
    )
    .get(
      input.lifecycleMode ?? existing.lifecycleMode,
      input.originSessionId ?? null,
      input.originMessageId ?? null,
      encodeText(nextOriginText),
      ts,
      ts,
      input.taskId,
    );
  return row ? taskMetaFromRow(row) : existing;
}

export function validateTaskStage(
  topicStages: readonly string[],
  stage: string | null | undefined,
):
  | { ok: true; stage: string | null | undefined }
  | { ok: false; code: "invalid_stage"; allowedStages: readonly string[] } {
  if (stage === undefined || stage === null) return { ok: true, stage };
  const trimmed = stage.trim();
  if (!trimmed) {
    return { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  }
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
    todos?: TaskTodo[];
    lifecycleMode?: TaskLifecycleMode;
    checkpointId?: string | null;
    markDone?: boolean;
  },
): TaskMeta | null {
  const existing = getTaskMeta(db, taskId);
  if (!existing) return null;
  const ts = nowIso();
  const nextHistory = existing.stageHistory.map((item) => ({ ...item }));
  let nextStage = existing.stage;
  let nextBounce = existing.bounceCount;
  const stageCheck = validateTaskStage(topicStages, patch.stage);
  const safePatchStage = stageCheck.ok ? stageCheck.stage : undefined;

  if (safePatchStage !== undefined && safePatchStage !== existing.stage) {
    const prevIdx = existing.stage ? topicStages.indexOf(existing.stage) : -1;
    const nextIdx = safePatchStage ? topicStages.indexOf(safePatchStage) : -1;
    const revisited =
      safePatchStage !== null &&
      existing.stageHistory.some((entry) => entry.stage === safePatchStage);
    const isBounce =
      patch.bounce === true || (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx) || revisited;

    const lastIdx = nextHistory.length - 1;
    const prevVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
    if (prevVisit && prevVisit.status === "active") {
      nextHistory[lastIdx] = {
        ...prevVisit,
        status: isBounce ? "bounced" : "passed",
      };
    }
    if (isBounce) nextBounce += 1;
    if (safePatchStage !== null) {
      nextHistory.push({
        stage: safePatchStage,
        enteredAt: ts,
        status: patch.markDone ? "done" : "active",
        checkpointId: patch.checkpointId ?? null,
      });
    }
    nextStage = safePatchStage;
  } else {
    if (patch.bounce === true) nextBounce += 1;
    const lastIdx = nextHistory.length - 1;
    const lastVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
    if (lastVisit) {
      nextHistory[lastIdx] = {
        ...lastVisit,
        ...(patch.markDone ? { status: "done" as const } : {}),
        ...(patch.checkpointId !== undefined ? { checkpointId: patch.checkpointId } : {}),
      };
    } else if (nextStage && patch.markDone) {
      nextHistory.push({
        stage: nextStage,
        enteredAt: ts,
        status: "done",
        checkpointId: patch.checkpointId ?? null,
      });
    }
  }

  const row = db
    .prepare(
      `UPDATE task_meta
       SET lifecycle_mode = ?,
           stage = ?,
           stage_history_json = ?,
           bounce_count = ?,
           todos_json = ?,
           last_heartbeat_at = ?,
           updated_at = ?
       WHERE task_id = ?
       RETURNING *`,
    )
    .get(
      patch.lifecycleMode ?? existing.lifecycleMode,
      nextStage,
      JSON.stringify(nextHistory),
      nextBounce,
      JSON.stringify(patch.todos ?? existing.todos),
      ts,
      ts,
      taskId,
    );
  return row ? taskMetaFromRow(row) : null;
}

export function touchTaskHeartbeat(db: DatabaseSync, taskId: string): void {
  const ts = nowIso();
  db.prepare("UPDATE task_meta SET last_heartbeat_at = ?, updated_at = ? WHERE task_id = ?").run(
    ts,
    ts,
    taskId,
  );
}

export function adjustTaskActiveExecCount(db: DatabaseSync, taskId: string, delta: number): number {
  const ts = nowIso();
  const row = db
    .prepare(
      `UPDATE task_meta
       SET active_exec_count = MAX(0, active_exec_count + ?),
           last_heartbeat_at = ?,
           updated_at = ?
       WHERE task_id = ?
       RETURNING active_exec_count`,
    )
    .get(delta, ts, ts, taskId);
  return Number(row?.active_exec_count ?? 0);
}

export function setTaskUndeliveredCompletion(
  db: DatabaseSync,
  taskId: string,
  undelivered: boolean,
): void {
  const ts = nowIso();
  db.prepare(
    "UPDATE task_meta SET undelivered_completion = ?, updated_at = ? WHERE task_id = ?",
  ).run(undelivered ? 1 : 0, ts, taskId);
}

export function listStalledTaskCandidates(
  db: DatabaseSync,
  staleBeforeIso: string,
): Array<{
  taskId: string;
  topicId: string;
  taskName: string;
  originSessionId: string | null;
  lastHeartbeatAt: string;
  activeExecCount: number;
}> {
  const rows = db
    .prepare(
      `SELECT t.id AS task_id, t.topic_id, t.name AS task_name, m.origin_session_id,
              m.last_heartbeat_at, m.active_exec_count
       FROM threads t
       JOIN task_meta m ON m.task_id = t.id
       WHERE t.session_kind = 'worker'
         AND t.worker_state = 'running'
         AND m.last_heartbeat_at < ?`,
    )
    .all(staleBeforeIso);
  return rows.map((row) => ({
    taskId: String(row.task_id),
    topicId: String(row.topic_id),
    taskName: String(row.task_name),
    originSessionId: row.origin_session_id ? String(row.origin_session_id) : null,
    lastHeartbeatAt: String(row.last_heartbeat_at),
    activeExecCount: Number(row.active_exec_count ?? 0),
  }));
}

export function listUndeliveredCompletedTasks(db: DatabaseSync): Array<{
  taskId: string;
  topicId: string;
  taskName: string;
  originSessionId: string | null;
  summary: string;
}> {
  const rows = db
    .prepare(
      `SELECT t.id AS task_id, t.topic_id, t.name AS task_name, t.last_receipt_json,
              m.origin_session_id
       FROM threads t
       JOIN task_meta m ON m.task_id = t.id
       WHERE t.session_kind = 'worker'
         AND t.worker_state = 'done'
         AND m.undelivered_completion = 1`,
    )
    .all();
  return rows.map((row) => {
    const receipt = row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null;
    return {
      taskId: String(row.task_id),
      topicId: String(row.topic_id),
      taskName: String(row.task_name),
      originSessionId: row.origin_session_id ? String(row.origin_session_id) : null,
      summary: receipt?.summary ?? "后台任务已完成（巡检补投递）。",
    };
  });
}

export function buildStageLoopView(db: DatabaseSync, topicId: string): StageLoopView | null {
  const topicRow = db.prepare("SELECT * FROM topics WHERE id = ?").get(topicId);
  if (!topicRow) return null;
  const topic = topicSchema.parse({
    id: topicRow.id,
    title: decodeText(topicRow.title),
    capabilityPackIds: JSON.parse(String(topicRow.capability_pack_ids ?? "[]")),
    autoDispatch: Number(topicRow.auto_dispatch) === 1,
    memoryDoc: decodeText(topicRow.memory_doc),
    workspacePath: topicRow.workspace_path ?? null,
    stages: JSON.parse(String(topicRow.stages_json ?? "[]")),
    archivedAt: topicRow.archived_at ?? null,
    createdAt: topicRow.created_at,
    updatedAt: topicRow.updated_at,
  });

  const workerRows = db
    .prepare(
      "SELECT * FROM threads WHERE session_kind = 'worker' AND topic_id = ? ORDER BY created_at DESC, rowid DESC",
    )
    .all(topicId);
  const metaRows = db
    .prepare(
      `SELECT m.* FROM task_meta m
       JOIN threads t ON t.id = m.task_id
       WHERE t.topic_id = ?`,
    )
    .all(topicId);
  const metaByTask = new Map(metaRows.map((row) => [String(row.task_id), taskMetaFromRow(row)]));

  const openAttentionTaskIds = new Set(
    db
      .prepare(
        "SELECT worker_session_id FROM attention_items WHERE topic_id = ? AND status = 'open' AND worker_session_id IS NOT NULL AND type != 'READY_FOR_REVIEW'",
      )
      .all(topicId)
      .map((row) => String(row.worker_session_id)),
  );

  const allCheckpoints = db
    .prepare("SELECT * FROM checkpoints WHERE topic_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(topicId)
    .map(checkpointFromRow);

  const stageCounts: Record<string, number> = {};
  for (const stage of topic.stages) {
    stageCounts[stage] = 0;
  }

  const counts: StageLoopCounts = { waitingUser: 0, inProgress: 0, bounced: 0, done: 0, total: 0 };
  const items: StageLoopItem[] = [];

  for (const w of workerRows) {
    const taskId = String(w.id);
    const workerState = String(w.worker_state);
    const meta = metaByTask.get(taskId) ?? null;
    const receipt = w.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(w.last_receipt_json)))
      : null;
    const taskCheckpoints = allCheckpoints.filter((cp) => cp.taskId === taskId);
    const rawStage = meta?.stage ?? topic.stages[0] ?? null;
    const currentStage =
      rawStage && (topic.stages.length === 0 || topic.stages.includes(rawStage))
        ? rawStage
        : (topic.stages[0] ?? null);
    const bounceCount = meta?.bounceCount ?? 0;

    let bucket: StageLoopStatusBucket = "in_progress";
    if (workerState === "waiting_user" || openAttentionTaskIds.has(taskId)) {
      bucket = "waiting_user";
      counts.waitingUser += 1;
    } else if (bounceCount > 0 && workerState !== "done") {
      bucket = "bounced";
      counts.bounced += 1;
    } else if (workerState === "done") {
      bucket = "done";
      counts.done += 1;
    } else {
      bucket = "in_progress";
      counts.inProgress += 1;
    }
    counts.total += 1;
    if (currentStage) {
      stageCounts[currentStage] = (stageCounts[currentStage] ?? 0) + 1;
    }

    const nodeByStage = new Map<string, StageLoopNode>();
    for (const visit of meta?.stageHistory ?? []) {
      if (topic.stages.length > 0 && !topic.stages.includes(visit.stage)) continue;
      const cp =
        (visit.checkpointId ? taskCheckpoints.find((c) => c.id === visit.checkpointId) : null) ??
        taskCheckpoints.filter((c) => c.stage === visit.stage).at(-1) ??
        null;
      const prev = nodeByStage.get(visit.stage);
      const files = [
        ...new Set([...(prev?.linkedFiles ?? []), ...(cp?.files.map((f) => f.path) ?? [])]),
      ];
      nodeByStage.set(visit.stage, {
        stage: visit.stage,
        status: visit.status,
        visitedCount: (prev?.visitedCount ?? 0) + 1,
        bounceCount: (prev?.bounceCount ?? 0) + (visit.status === "bounced" ? 1 : 0),
        lastEnteredAt: visit.enteredAt,
        checkpointId: cp?.id ?? visit.checkpointId ?? prev?.checkpointId ?? null,
        intentSummary: cp?.intentSummary ?? prev?.intentSummary ?? null,
        decisionNotes: cp?.decisionNotes ?? prev?.decisionNotes ?? null,
        linkedFiles: files,
      });
    }
    for (const cp of taskCheckpoints) {
      const st = cp.stage ?? currentStage;
      if (!st || nodeByStage.has(st)) continue;
      nodeByStage.set(st, {
        stage: st,
        status: workerState === "done" ? "done" : "passed",
        visitedCount: 1,
        bounceCount: 0,
        lastEnteredAt: cp.createdAt,
        checkpointId: cp.id,
        intentSummary: cp.intentSummary,
        decisionNotes: cp.decisionNotes,
        linkedFiles: cp.files.map((f) => f.path),
      });
    }

    const linkedFiles = [
      ...new Set(taskCheckpoints.flatMap((cp) => cp.files.map((file) => file.path))),
    ];
    items.push({
      taskId,
      title: String(w.name),
      lifecycleMode: meta?.lifecycleMode ?? "ephemeral",
      workerState,
      bucket,
      currentStage,
      bounceCount,
      summary: receipt?.summary ?? (meta?.originText || String(w.name)),
      originSessionId:
        meta?.originSessionId ?? (w.parent_thread_id ? String(w.parent_thread_id) : null),
      originMessageId: meta?.originMessageId ?? null,
      originText: meta?.originText ?? "",
      createdAt: String(w.created_at),
      updatedAt: String(w.updated_at),
      nodes: [...nodeByStage.values()],
      linkedFiles,
      checkpoints: taskCheckpoints,
    });
  }

  return {
    projectId: topic.id,
    projectTitle: topic.title,
    workspacePath: topic.workspacePath,
    stages: topic.stages,
    counts,
    stageCounts,
    items,
  };
}
