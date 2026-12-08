import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  attentionItemSchema,
  type CapabilityPackId,
  type Run,
  runSchema,
  type Schedule,
  type ScheduleKind,
  type ScheduleStatus,
  type SecretarySession,
  scheduleSchema,
  secretarySessionSchema,
  type Topic,
  topicSchema,
  V1_CAPABILITY_PACK_IDS,
  type WorkerSession,
  workerReceiptSchema,
  workerSessionSchema,
} from "../contracts/index.js";
import { migrateTopicMemoryDocIfNeeded } from "./memory.js";
import { decodeText, encodeText } from "./storage-text.js";

export type Row = Record<string, SQLOutputValue>;
export const nowIso = () => new Date().toISOString();

export function createTopicRow(
  db: DatabaseSync,
  input: {
    id?: string;
    title: string;
    capabilityPackIds?: readonly CapabilityPackId[];
    autoDispatch?: boolean;
    memoryDoc?: string;
    workspacePath?: string | null;
    stages?: readonly string[];
  },
): Topic {
  const ts = nowIso();
  const topic = topicSchema.parse({
    id: input.id ?? randomUUID(),
    title: input.title,
    capabilityPackIds: [...(input.capabilityPackIds ?? V1_CAPABILITY_PACK_IDS)],
    autoDispatch: input.autoDispatch ?? false,
    memoryDoc: "",
    workspacePath: input.workspacePath ?? null,
    stages: [...(input.stages ?? [])],
    archivedAt: null,
    createdAt: ts,
    updatedAt: ts,
  });
  db.prepare(
    `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, memory_doc, workspace_path, stages_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    topic.id,
    encodeText(topic.title),
    JSON.stringify(topic.capabilityPackIds),
    topic.autoDispatch ? 1 : 0,
    encodeText(topic.memoryDoc),
    topic.workspacePath,
    JSON.stringify(topic.stages),
    topic.createdAt,
    topic.updatedAt,
  );
  if (input.memoryDoc?.trim()) {
    migrateTopicMemoryDocIfNeeded(db, {
      topicId: topic.id,
      memoryDoc: input.memoryDoc,
      createdAt: topic.createdAt,
    });
  }
  return topic;
}

export function topicFromRow(row: Row): Topic {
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

export function updateTopicRow(
  db: DatabaseSync,
  topicId: string,
  patch: {
    title?: string;
    memoryDoc?: string;
    workspacePath?: string | null;
    stages?: string[];
    archived?: boolean;
  },
): Topic | null {
  const existingRow = db.prepare("SELECT * FROM topics WHERE id = ?").get(topicId);
  if (!existingRow) return null;
  const existing = topicFromRow(existingRow);
  const ts = nowIso();
  const nextTitle = patch.title ?? existing.title;
  const nextMemoryDoc = patch.memoryDoc ?? existing.memoryDoc;
  const nextWorkspacePath =
    patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath;
  const nextStages = patch.stages ?? existing.stages;
  const nextArchivedAt =
    patch.archived === true
      ? (existing.archivedAt ?? ts)
      : patch.archived === false
        ? null
        : existing.archivedAt;
  const row = db
    .prepare(
      `UPDATE topics
       SET title = ?, memory_doc = ?, workspace_path = ?, stages_json = ?, archived_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    )
    .get(
      encodeText(nextTitle),
      encodeText(nextMemoryDoc),
      nextWorkspacePath,
      JSON.stringify(nextStages),
      nextArchivedAt,
      ts,
      topicId,
    );
  return row ? topicFromRow(row) : null;
}

export function workerFromRow(row: Row): WorkerSession {
  return workerSessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "worker",
    topicId: row.topic_id,
    parentThreadId: row.parent_thread_id ?? null,
    workerState: row.worker_state,
    lastReceipt: row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null,
    taskMeta: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export function secretaryFromRow(row: Row): SecretarySession {
  return secretarySessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "secretary",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    handoffSummary:
      row.handoff_summary !== null && row.handoff_summary !== undefined
        ? String(decodeText(row.handoff_summary))
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export function attentionFromRow(row: Row): AttentionItem {
  return attentionItemSchema.parse({
    id: row.id,
    type: row.type,
    status: row.status,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    payload: JSON.parse(String(row.payload_json ?? "{}")),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  });
}

export function scheduleFromRow(row: Row): Schedule {
  return scheduleSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    kind: row.kind,
    cronExpr: row.cron_expr ?? null,
    runAt: row.run_at ?? null,
    taskPrompt: decodeText(row.task_prompt),
    status: row.status,
    lastDigestHash: row.last_digest_hash ?? null,
    lastRunAt: row.last_run_at ?? null,
    nextRunAt: row.next_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export function createAttentionItemRow(
  db: DatabaseSync,
  input: {
    type: AttentionItemType;
    topicId: string;
    workerSessionId?: string | null;
    payload?: Record<string, unknown>;
  },
): AttentionItem {
  const ts = nowIso();
  const item = attentionItemSchema.parse({
    id: randomUUID(),
    type: input.type,
    status: "open",
    topicId: input.topicId,
    workerSessionId: input.workerSessionId ?? null,
    payload: input.payload ?? {},
    createdAt: ts,
    updatedAt: ts,
    resolvedAt: null,
  });
  db.prepare(
    `INSERT INTO attention_items (id, type, status, topic_id, worker_session_id, payload_json, created_at, updated_at, resolved_at)
     VALUES (?, ?, 'open', ?, ?, ?, ?, ?, NULL)`,
  ).run(
    item.id,
    item.type,
    item.topicId,
    item.workerSessionId,
    JSON.stringify(item.payload),
    ts,
    ts,
  );
  return item;
}

export function listAttentionItemRows(
  db: DatabaseSync,
  filter?: { status?: AttentionItemStatus; topicId?: string },
): AttentionItem[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter?.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter?.topicId) {
    clauses.push("topic_id = ?");
    params.push(filter.topicId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return db
    .prepare(`SELECT * FROM attention_items ${where} ORDER BY created_at DESC, rowid DESC`)
    .all(...params)
    .map(attentionFromRow);
}

export function createScheduleRow(
  db: DatabaseSync,
  input: {
    topicId: string;
    workerSessionId?: string | null;
    kind: ScheduleKind;
    cronExpr?: string | null;
    runAt?: string | null;
    taskPrompt: string;
    nextRunAt?: string | null;
  },
): Schedule {
  const ts = nowIso();
  const schedule = scheduleSchema.parse({
    id: randomUUID(),
    topicId: input.topicId,
    workerSessionId: input.workerSessionId ?? null,
    kind: input.kind,
    cronExpr: input.cronExpr ?? null,
    runAt: input.runAt ?? null,
    taskPrompt: input.taskPrompt,
    status: "active",
    lastDigestHash: null,
    lastRunAt: null,
    nextRunAt: input.nextRunAt ?? input.runAt ?? null,
    createdAt: ts,
    updatedAt: ts,
  });
  db.prepare(
    `INSERT INTO schedules (id, topic_id, worker_session_id, kind, cron_expr, run_at, task_prompt, status, last_digest_hash, last_run_at, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
  ).run(
    schedule.id,
    schedule.topicId,
    schedule.workerSessionId,
    schedule.kind,
    schedule.cronExpr,
    schedule.runAt,
    encodeText(schedule.taskPrompt),
    schedule.status,
    schedule.nextRunAt,
    ts,
    ts,
  );
  return schedule;
}

export function recordScheduleRunRow(
  db: DatabaseSync,
  id: string,
  input: {
    digestHash: string;
    ranAt?: string;
    markCompleted?: boolean;
    nextRunAt?: string | null;
  },
): Schedule | null {
  const ts = input.ranAt ?? nowIso();
  const nextStatus = input.markCompleted ? "completed" : undefined;
  const resolvedNextRunAt = input.markCompleted ? null : input.nextRunAt;
  if (nextStatus && resolvedNextRunAt !== undefined) {
    const row = db
      .prepare(
        `UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, status = ?, next_run_at = ?, updated_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(input.digestHash, ts, nextStatus, resolvedNextRunAt, ts, id);
    return row ? scheduleFromRow(row) : null;
  }
  if (nextStatus) {
    const row = db
      .prepare(
        `UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, status = ?, updated_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(input.digestHash, ts, nextStatus, ts, id);
    return row ? scheduleFromRow(row) : null;
  }
  if (resolvedNextRunAt !== undefined) {
    const row = db
      .prepare(
        `UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, next_run_at = ?, updated_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(input.digestHash, ts, resolvedNextRunAt, ts, id);
    return row ? scheduleFromRow(row) : null;
  }
  const row = db
    .prepare(
      `UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    )
    .get(input.digestHash, ts, ts, id);
  return row ? scheduleFromRow(row) : null;
}

export function updateScheduleStatusRow(
  db: DatabaseSync,
  id: string,
  status: ScheduleStatus,
  nextRunAt?: string | null,
): Schedule | null {
  const ts = nowIso();
  const row =
    nextRunAt !== undefined
      ? db
          .prepare(
            "UPDATE schedules SET status = ?, next_run_at = ?, updated_at = ? WHERE id = ? RETURNING *",
          )
          .get(status, nextRunAt, ts, id)
      : db
          .prepare("UPDATE schedules SET status = ?, updated_at = ? WHERE id = ? RETURNING *")
          .get(status, ts, id);
  return row ? scheduleFromRow(row) : null;
}

export function listDueSchedulesRows(db: DatabaseSync, nowIsoStr: string): Schedule[] {
  return db
    .prepare(
      `SELECT s.* FROM schedules s
       INNER JOIN topics t ON t.id = s.topic_id
       WHERE s.status = 'active'
         AND t.archived_at IS NULL
         AND s.next_run_at IS NOT NULL
         AND s.next_run_at <= ?
       ORDER BY s.next_run_at ASC, s.rowid ASC`,
    )
    .all(nowIsoStr)
    .map(scheduleFromRow);
}

export function listOrphanRunningWorkersRows(db: DatabaseSync): Array<{
  worker: WorkerSession;
  topicTitle: string;
  activeRunIds: string[];
  lastUserTask: string;
}> {
  const rows = db
    .prepare(
      `SELECT t.*, tp.title AS topic_title
       FROM threads t
       LEFT JOIN topics tp ON tp.id = t.topic_id
       WHERE t.session_kind = 'worker'
         AND (
           t.worker_state = 'running'
           OR EXISTS (SELECT 1 FROM runs r WHERE r.thread_id = t.id AND r.status = 'running')
         )
       ORDER BY t.rowid`,
    )
    .all();
  return rows.map((row) => {
    const worker = workerFromRow(row);
    const activeRunIds = db
      .prepare("SELECT id FROM runs WHERE thread_id = ? AND status = 'running'")
      .all(worker.id)
      .map((r) => String(r.id));
    const latestUser = db
      .prepare(
        "SELECT text FROM messages WHERE thread_id = ? AND bot_id IS NULL ORDER BY position DESC LIMIT 1",
      )
      .get(worker.id);
    const decodedTitle = row.topic_title != null ? decodeText(row.topic_title) : null;
    const decodedTask = latestUser?.text != null ? decodeText(latestUser.text) : null;
    return {
      worker,
      topicTitle: typeof decodedTitle === "string" && decodedTitle ? decodedTitle : worker.topicId,
      activeRunIds,
      lastUserTask: typeof decodedTask === "string" ? decodedTask : "",
    };
  });
}

export function resolveAttentionItemRow(
  db: DatabaseSync,
  id: string,
  status: "resolved" | "dismissed",
): AttentionItem | null {
  const ts = nowIso();
  const row = db
    .prepare(
      `UPDATE attention_items SET status = ?, updated_at = ?, resolved_at = ?
       WHERE id = ? RETURNING *`,
    )
    .get(status, ts, ts, id);
  return row ? attentionFromRow(row) : null;
}

export function findOpenAttentionForWorkerRow(
  db: DatabaseSync,
  workerSessionId: string,
  type: AttentionItemType,
  blocker?: string,
): AttentionItem | null {
  const items = db
    .prepare(
      `SELECT * FROM attention_items
       WHERE worker_session_id = ? AND type = ? AND status = 'open'
       ORDER BY rowid DESC`,
    )
    .all(workerSessionId, type)
    .map(attentionFromRow);
  if (!blocker) return items[0] ?? null;
  return items.find((item) => item.payload.blocker === blocker) ?? null;
}

export function resolveOpenAttentionForWorkerRow(
  db: DatabaseSync,
  workerSessionId: string,
  type: AttentionItemType,
  status: "resolved" | "dismissed",
): number {
  const ts = nowIso();
  const res = db
    .prepare(
      `UPDATE attention_items SET status = ?, updated_at = ?, resolved_at = ?
       WHERE worker_session_id = ? AND type = ? AND status = 'open'`,
    )
    .run(status, ts, ts, workerSessionId, type);
  return Number(res.changes);
}

export function getLatestRunRow(db: DatabaseSync, threadId: string): Run | null {
  const row = db
    .prepare("SELECT * FROM runs WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(threadId);
  if (!row) return null;
  const botIds = db
    .prepare("SELECT bot_id FROM run_bots WHERE thread_id = ? AND run_id = ? ORDER BY position")
    .all(threadId, String(row.id))
    .map((item) => String(item.bot_id));
  return runSchema.parse(
    row.status === "running"
      ? {
          id: row.id,
          inputMessageId: row.input_message_id,
          botIds,
          startedAt: row.started_at,
          status: "running",
          activeBotId: row.active_bot_id,
          handoffChainId: row.handoff_chain_id,
          hop: Number(row.hop),
        }
      : row.status === "completed"
        ? {
            id: row.id,
            inputMessageId: row.input_message_id,
            botIds,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            status: "completed",
            handoffChainId: row.handoff_chain_id,
            hop: Number(row.hop),
          }
        : {
            id: row.id,
            inputMessageId: row.input_message_id,
            botIds,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            reason: row.failure_code,
            status: "failed",
            handoffChainId: row.handoff_chain_id,
            hop: Number(row.hop),
          },
  );
}
