import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CAPABILITY_PACK_IDS, type CapabilityPackId } from "../contracts/agent-primitives.js";
import {
  type AttentionCreateInput,
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  attentionItemSchema,
  type Schedule,
  type ScheduleKind,
  type ScheduleStatus,
  scheduleSchema,
  type Topic,
  topicSchema,
} from "../contracts/domain.js";
import { seedInitialTopicMemory } from "./memory.js";
import { attentionFromRow, nowIso, scheduleFromRow, topicFromRow } from "./row-mappers.js";
import { encodeText, stmt } from "./sql-primitives.js";

export class TopicStore {
  constructor(private readonly db: DatabaseSync) {}

  createTopic(input: {
    id?: string;
    title: string;
    capabilityPackIds?: readonly CapabilityPackId[];
    autoDispatch?: boolean;
    memoryDoc?: string;
    workspacePath?: string | null;
  }): Topic {
    const ts = nowIso();
    const topic = topicSchema.parse({
      id: input.id ?? randomUUID(),
      title: input.title,
      capabilityPackIds: [...(input.capabilityPackIds ?? CAPABILITY_PACK_IDS)],
      autoDispatch: input.autoDispatch ?? false,
      memoryDoc: "",
      workspacePath: input.workspacePath ?? null,
      archivedAt: null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, workspace_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      topic.id,
      encodeText(topic.title),
      JSON.stringify(topic.capabilityPackIds),
      topic.autoDispatch ? 1 : 0,
      topic.workspacePath,
      topic.createdAt,
      topic.updatedAt,
    );
    if (input.memoryDoc?.trim()) {
      seedInitialTopicMemory(this.db, {
        topicId: topic.id,
        memoryDoc: input.memoryDoc,
        createdAt: topic.createdAt,
      });
    }
    return topic;
  }

  getTopic(topicId: string): Topic | null {
    const row = stmt(this.db, "SELECT * FROM topics WHERE id = ?").get(topicId);
    return row ? topicFromRow(row) : null;
  }

  listTopics(): Topic[] {
    return stmt(this.db, "SELECT * FROM topics ORDER BY rowid").all().map(topicFromRow);
  }

  updateTopic(
    topicId: string,
    patch: {
      title?: string;
      autoDispatch?: boolean;
      capabilityPackIds?: readonly CapabilityPackId[];
      memoryDoc?: string;
      workspacePath?: string | null;
      archived?: boolean;
    },
  ): Topic | null {
    const existing = this.getTopic(topicId);
    if (!existing) return null;
    const ts = nowIso();
    const nextArchivedAt =
      patch.archived === true
        ? (existing.archivedAt ?? ts)
        : patch.archived === false
          ? null
          : existing.archivedAt;
    const nextAutoDispatch = patch.autoDispatch ?? existing.autoDispatch;
    const nextCapabilityPackIds = patch.capabilityPackIds
      ? [...patch.capabilityPackIds]
      : existing.capabilityPackIds;
    if (patch.memoryDoc?.trim()) {
      seedInitialTopicMemory(this.db, {
        topicId,
        memoryDoc: patch.memoryDoc,
        createdAt: ts,
      });
    }
    const row = stmt(
      this.db,
      `UPDATE topics
       SET title = ?, auto_dispatch = ?, capability_pack_ids = ?, workspace_path = ?, archived_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      encodeText(patch.title ?? existing.title),
      nextAutoDispatch ? 1 : 0,
      JSON.stringify(nextCapabilityPackIds),
      patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath,
      nextArchivedAt,
      ts,
      topicId,
    );
    return row ? topicFromRow(row) : null;
  }

  getTopicFocusLease(topicId: string): number | null {
    const row = stmt(this.db, "SELECT focus_expires_at_ms FROM topics WHERE id = ?").get(topicId);
    return row && row.focus_expires_at_ms != null ? Number(row.focus_expires_at_ms) : null;
  }

  setTopicFocusLease(topicId: string, expiresAtMs: number): void {
    stmt(this.db, "UPDATE topics SET focus_expires_at_ms = ? WHERE id = ?").run(
      Math.trunc(expiresAtMs),
      topicId,
    );
  }

  deleteTopicFocusLease(topicId: string): void {
    stmt(this.db, "UPDATE topics SET focus_expires_at_ms = NULL WHERE id = ?").run(topicId);
  }

  getAttentionItem(id: string): AttentionItem | null {
    const row = stmt(this.db, "SELECT * FROM attention_items WHERE id = ?").get(id);
    return row ? attentionFromRow(row) : null;
  }

  createAttentionItem(input: AttentionCreateInput): AttentionItem {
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
      this.db,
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

  listAttentionItems(filter?: { status?: AttentionItemStatus; topicId?: string }): AttentionItem[] {
    if (filter?.status && filter?.topicId) {
      return stmt(
        this.db,
        "SELECT * FROM attention_items WHERE status = ? AND topic_id = ? ORDER BY created_at DESC, rowid DESC",
      )
        .all(filter.status, filter.topicId)
        .map(attentionFromRow);
    }
    if (filter?.status) {
      return stmt(
        this.db,
        "SELECT * FROM attention_items WHERE status = ? ORDER BY created_at DESC, rowid DESC",
      )
        .all(filter.status)
        .map(attentionFromRow);
    }
    if (filter?.topicId) {
      return stmt(
        this.db,
        "SELECT * FROM attention_items WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC",
      )
        .all(filter.topicId)
        .map(attentionFromRow);
    }
    return stmt(this.db, "SELECT * FROM attention_items ORDER BY created_at DESC, rowid DESC")
      .all()
      .map(attentionFromRow);
  }

  resolveAttentionItem(id: string, status: "resolved" | "dismissed"): AttentionItem | null {
    const ts = nowIso();
    const row = stmt(
      this.db,
      "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'open' RETURNING *",
    ).get(status, ts, ts, id);
    return row ? attentionFromRow(row) : null;
  }

  findOpenAttentionForWorker(
    workerSessionId: string,
    type: AttentionItemType,
    blocker?: string,
  ): AttentionItem | null {
    const rows = stmt(
      this.db,
      "SELECT * FROM attention_items WHERE worker_session_id = ? AND type = ? AND status = 'open' ORDER BY created_at DESC",
    )
      .all(workerSessionId, type)
      .map(attentionFromRow);
    if (!blocker) return rows[0] ?? null;
    return (
      rows.find((item) => item.type !== "APPROVAL_DISPATCH" && item.payload.blocker === blocker) ??
      null
    );
  }

  resolveOpenAttentionForWorker(
    workerSessionId: string,
    type: AttentionItemType,
    status: "resolved" | "dismissed",
  ): number {
    const ts = nowIso();
    const res = stmt(
      this.db,
      "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE worker_session_id = ? AND type = ? AND status = 'open'",
    ).run(status, ts, ts, workerSessionId, type);
    return Number(res.changes);
  }

  createSchedule(input: {
    topicId: string;
    workerSessionId?: string | null;
    kind: ScheduleKind;
    cronExpr?: string | null;
    runAt?: string | null;
    taskPrompt?: string;
    workflowPresetId?: string | null;
    workflowArgs?: Record<string, unknown> | null;
    nextRunAt?: string | null;
  }): Schedule {
    const ts = nowIso();
    const effectivePrompt =
      input.taskPrompt?.trim() ||
      (input.workflowPresetId ? `定时工作流：${input.workflowPresetId}` : "");
    const schedule = scheduleSchema.parse({
      id: randomUUID(),
      topicId: input.topicId,
      workerSessionId: input.workerSessionId ?? null,
      kind: input.kind,
      cronExpr: input.cronExpr ?? null,
      runAt: input.runAt ?? null,
      taskPrompt: effectivePrompt,
      workflowPresetId: input.workflowPresetId ?? null,
      workflowArgs: input.workflowArgs ?? null,
      status: "active",
      lastDigestHash: null,
      lastRunAt: null,
      nextRunAt: input.nextRunAt ?? (input.kind === "once" ? (input.runAt ?? null) : null),
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO schedules (
         id, topic_id, worker_session_id, kind, cron_expr, run_at, task_prompt,
         workflow_preset_id, workflow_args_json, status, last_digest_hash, last_run_at, next_run_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, ?, ?)`,
    ).run(
      schedule.id,
      schedule.topicId,
      schedule.workerSessionId,
      schedule.kind,
      schedule.cronExpr,
      schedule.runAt,
      encodeText(schedule.taskPrompt),
      schedule.workflowPresetId,
      schedule.workflowArgs ? JSON.stringify(schedule.workflowArgs) : null,
      schedule.nextRunAt,
      ts,
      ts,
    );
    return schedule;
  }

  getSchedule(id: string): Schedule | null {
    const row = stmt(this.db, "SELECT * FROM schedules WHERE id = ?").get(id);
    return row ? scheduleFromRow(row) : null;
  }

  listSchedules(topicId?: string): Schedule[] {
    const rows = topicId
      ? stmt(this.db, "SELECT * FROM schedules WHERE topic_id = ? ORDER BY rowid").all(topicId)
      : stmt(this.db, "SELECT * FROM schedules ORDER BY rowid").all();
    return rows.map(scheduleFromRow);
  }

  listDueSchedules(nowIsoStr: string): Schedule[] {
    return stmt(
      this.db,
      "SELECT * FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
    )
      .all(nowIsoStr)
      .map(scheduleFromRow);
  }

  updateScheduleStatus(
    id: string,
    status: ScheduleStatus,
    nextRunAt?: string | null,
  ): Schedule | null {
    const ts = nowIso();
    const row =
      nextRunAt !== undefined
        ? stmt(
            this.db,
            "UPDATE schedules SET status = ?, next_run_at = ?, updated_at = ? WHERE id = ? RETURNING *",
          ).get(status, nextRunAt, ts, id)
        : stmt(
            this.db,
            "UPDATE schedules SET status = ?, updated_at = ? WHERE id = ? RETURNING *",
          ).get(status, ts, id);
    return row ? scheduleFromRow(row) : null;
  }

  deleteSchedule(id: string): boolean {
    return Number(stmt(this.db, "DELETE FROM schedules WHERE id = ?").run(id).changes) > 0;
  }

  recordScheduleRun(
    id: string,
    input: {
      digestHash: string;
      ranAt?: string;
      markCompleted?: boolean;
      nextRunAt?: string | null;
    },
  ): Schedule | null {
    const ts = input.ranAt ?? nowIso();
    const nextStatus = input.markCompleted ? "completed" : "active";
    const nextRun = input.markCompleted ? null : (input.nextRunAt ?? null);
    const row = stmt(
      this.db,
      "UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, next_run_at = ?, status = ?, updated_at = ? WHERE id = ? RETURNING *",
    ).get(input.digestHash, ts, nextRun, nextStatus, ts, id);
    return row ? scheduleFromRow(row) : null;
  }

  bindScheduleWorkerSession(id: string, workerSessionId: string): Schedule | null {
    const ts = nowIso();
    const row = stmt(
      this.db,
      "UPDATE schedules SET worker_session_id = ?, updated_at = ? WHERE id = ? RETURNING *",
    ).get(workerSessionId, ts, id);
    return row ? scheduleFromRow(row) : null;
  }
}
