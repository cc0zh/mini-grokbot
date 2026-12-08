import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  attentionItemSchema,
  type Schedule,
  type ScheduleKind,
  type ScheduleStatus,
  scheduleSchema,
} from "../contracts/index.js";
import { attentionFromRow, nowIso, scheduleFromRow } from "./row-mappers.js";
import { encodeText, stmt } from "./storage-text.js";

export function createAttentionRow(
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
  stmt(
    db,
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

export function listAttentionRows(
  db: DatabaseSync,
  filter?: { status?: AttentionItemStatus; topicId?: string },
): AttentionItem[] {
  if (filter?.status && filter?.topicId) {
    return stmt(
      db,
      "SELECT * FROM attention_items WHERE status = ? AND topic_id = ? ORDER BY created_at DESC, rowid DESC",
    )
      .all(filter.status, filter.topicId)
      .map(attentionFromRow);
  }
  if (filter?.status) {
    return stmt(
      db,
      "SELECT * FROM attention_items WHERE status = ? ORDER BY created_at DESC, rowid DESC",
    )
      .all(filter.status)
      .map(attentionFromRow);
  }
  if (filter?.topicId) {
    return stmt(
      db,
      "SELECT * FROM attention_items WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC",
    )
      .all(filter.topicId)
      .map(attentionFromRow);
  }
  return stmt(db, "SELECT * FROM attention_items ORDER BY created_at DESC, rowid DESC")
    .all()
    .map(attentionFromRow);
}

export function resolveAttentionRow(
  db: DatabaseSync,
  id: string,
  status: "resolved" | "dismissed",
): AttentionItem | null {
  const ts = nowIso();
  const row = stmt(
    db,
    "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'open' RETURNING *",
  ).get(status, ts, ts, id);
  return row ? attentionFromRow(row) : null;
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
    nextRunAt: input.nextRunAt ?? (input.kind === "once" ? (input.runAt ?? null) : null),
    createdAt: ts,
    updatedAt: ts,
  });
  stmt(
    db,
    `INSERT INTO schedules (id, topic_id, worker_session_id, kind, cron_expr, run_at, task_prompt, status, last_digest_hash, last_run_at, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, ?, ?)`,
  ).run(
    schedule.id,
    schedule.topicId,
    schedule.workerSessionId,
    schedule.kind,
    schedule.cronExpr,
    schedule.runAt,
    encodeText(schedule.taskPrompt),
    schedule.nextRunAt,
    ts,
    ts,
  );
  return schedule;
}

export function updateScheduleRow(
  db: DatabaseSync,
  id: string,
  status: ScheduleStatus,
  nextRunAt?: string | null,
): Schedule | null {
  const ts = nowIso();
  const row =
    nextRunAt !== undefined
      ? stmt(
          db,
          "UPDATE schedules SET status = ?, next_run_at = ?, updated_at = ? WHERE id = ? RETURNING *",
        ).get(status, nextRunAt, ts, id)
      : stmt(db, "UPDATE schedules SET status = ?, updated_at = ? WHERE id = ? RETURNING *").get(
          status,
          ts,
          id,
        );
  return row ? scheduleFromRow(row) : null;
}

export function recordScheduleRunRow(
  db: DatabaseSync,
  id: string,
  input: { digestHash: string; ranAt?: string; markCompleted?: boolean; nextRunAt?: string | null },
): Schedule | null {
  const ts = input.ranAt ?? nowIso();
  const nextStatus = input.markCompleted ? "completed" : "active";
  const nextRun = input.markCompleted ? null : (input.nextRunAt ?? null);
  const row = stmt(
    db,
    "UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, next_run_at = ?, status = ?, updated_at = ? WHERE id = ? RETURNING *",
  ).get(input.digestHash, ts, nextRun, nextStatus, ts, id);
  return row ? scheduleFromRow(row) : null;
}
