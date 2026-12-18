import { randomUUID } from "node:crypto";
import {
  type DeskCreateScheduleBody,
  type Schedule,
  type ScheduleChange,
  type ScheduleStatus,
  scheduleKindSchema,
  scheduleSchema,
  scheduleStatusSchema,
} from "../../shared/schedule-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import {
  decodeText,
  encodeText,
  nowIso,
  type Row,
  sqlEnumList,
  stmt,
} from "../infra/sql-primitives.js";
import {
  getSqliteExecutor,
  registerSchemaDdl,
  type SqliteExecutor,
  type SqliteExecutorTarget,
} from "../infra/sqlite-executor.js";
import type { SessionStore } from "../session/session-store.js";
import { SchedulePolicy } from "./schedule-digest-policy.js";

const scheduleKinds = sqlEnumList(scheduleKindSchema.options);
const scheduleStatuses = sqlEnumList(scheduleStatusSchema.options);

export const SCHEDULE_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    worker_session_id TEXT REFERENCES threads(id),
    kind TEXT NOT NULL CHECK (kind IN (${scheduleKinds})),
    cron_expr TEXT,
    run_at TEXT,
    task_prompt TEXT NOT NULL CHECK (length(trim(task_prompt)) > 0 AND instr(task_prompt, char(0)) = 0),
    workflow_preset_id TEXT,
    workflow_args_json TEXT CHECK (workflow_args_json IS NULL OR json_type(workflow_args_json) = 'object'),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${scheduleStatuses})),
    last_digest_hash TEXT,
    last_run_at TEXT,
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (kind = 'once' AND run_at IS NOT NULL AND cron_expr IS NULL)
      OR (kind = 'recurring' AND cron_expr IS NOT NULL AND length(trim(cron_expr)) > 0)
    )
  ) STRICT;

  CREATE INDEX IF NOT EXISTS schedules_by_topic_status ON schedules(topic_id, status);
  CREATE INDEX IF NOT EXISTS schedules_by_status_next_run ON schedules(status, next_run_at);
`;

registerSchemaDdl("schedules", SCHEDULE_SCHEMA_DDL);

export const scheduleFromRow = (row: Row): Schedule =>
  scheduleSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    kind: row.kind,
    cronExpr: row.cron_expr ?? null,
    runAt: row.run_at ?? null,
    taskPrompt: decodeText(row.task_prompt),
    workflowPresetId: row.workflow_preset_id ?? null,
    workflowArgs: row.workflow_args_json ? JSON.parse(String(row.workflow_args_json)) : null,
    status: row.status,
    lastDigestHash: row.last_digest_hash ?? null,
    lastRunAt: row.last_run_at ?? null,
    nextRunAt: row.next_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export class ScheduleStore {
  constructor(readonly executor: SqliteExecutor) {
    this.executor.ensureModuleDdl("schedules", SCHEDULE_SCHEMA_DDL);
  }

  private get db() {
    return this.executor.db;
  }

  create(
    input: DeskCreateScheduleBody & {
      nextRunAt?: string | null;
    },
  ): Schedule {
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

  getById(id: string): Schedule | null {
    const row = stmt(this.db, "SELECT * FROM schedules WHERE id = ?").get(id);
    return row ? scheduleFromRow(row) : null;
  }

  list(topicId?: string): Schedule[] {
    const rows = topicId
      ? stmt(this.db, "SELECT * FROM schedules WHERE topic_id = ? ORDER BY rowid").all(topicId)
      : stmt(this.db, "SELECT * FROM schedules ORDER BY rowid").all();
    return rows.map(scheduleFromRow);
  }

  listDue(nowIsoStr: string): Schedule[] {
    return stmt(
      this.db,
      "SELECT * FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
    )
      .all(nowIsoStr)
      .map(scheduleFromRow);
  }

  updateStatus(id: string, status: ScheduleStatus, nextRunAt?: string | null): Schedule | null {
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

  delete(id: string): boolean {
    return this.executor.transaction(() => {
      const hasWfRuns = stmt(
        this.db,
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'workflow_runs'",
      ).get();
      if (hasWfRuns) {
        stmt(this.db, "UPDATE workflow_runs SET schedule_id = NULL WHERE schedule_id = ?").run(id);
      }
      return Number(stmt(this.db, "DELETE FROM schedules WHERE id = ?").run(id).changes) > 0;
    });
  }

  recordRun(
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

  bindWorkerSession(id: string, workerSessionId: string): Schedule | null {
    const ts = nowIso();
    const row = stmt(
      this.db,
      "UPDATE schedules SET worker_session_id = ?, updated_at = ? WHERE id = ? RETURNING *",
    ).get(workerSessionId, ts, id);
    return row ? scheduleFromRow(row) : null;
  }

  change(
    ctx: {
      store: Pick<SessionStore, "getTopic" | "getWorkerSession" | "executor">;
      emitUpdate: DeskEventBus["emitUpdate"];
    },
    command: ScheduleChange,
  ):
    | { status: 201; data: Schedule }
    | { status: 200; data: Schedule | { deleted: true; scheduleId: string } }
    | { status: 404; code: "topic_not_found" | "schedule_not_found" }
    | {
        status: 409;
        code: "invalid_schedule_cadence" | "cross_topic_denied" | "schedule_already_completed";
      } {
    if (ctx.store.executor !== this.executor)
      throw new Error("schedule and session must share a transaction");
    const notify = (topicId: string) =>
      this.executor.afterCommit(() => ctx.emitUpdate("schedule_updated", { topicId }));
    return this.executor.transaction(() => {
      if (command.action === "create") {
        const nextRunAt = SchedulePolicy.computeNextRunAt(command);
        if (!nextRunAt) return { status: 409, code: "invalid_schedule_cadence" };
        if (!ctx.store.getTopic(command.topicId)) return { status: 404, code: "topic_not_found" };
        if (
          command.workerSessionId &&
          ctx.store.getWorkerSession(command.workerSessionId)?.topicId !== command.topicId
        ) {
          return { status: 409, code: "cross_topic_denied" };
        }
        const schedule = this.create({
          ...command,
          taskPrompt: command.taskPrompt ?? `定时触发工作流：${command.workflowPresetId}`,
          nextRunAt,
        });
        notify(schedule.topicId);
        return { status: 201, data: schedule };
      }
      const current = this.getById(command.scheduleId);
      if (!current) return { status: 404, code: "schedule_not_found" };
      if (command.action === "delete") {
        if (!this.delete(current.id)) return { status: 404, code: "schedule_not_found" };
        notify(current.topicId);
        return { status: 200, data: { deleted: true, scheduleId: current.id } };
      }
      if (current.status === "completed")
        return { status: 409, code: "schedule_already_completed" };
      const resume = command.action === "resume";
      const now = Date.now();
      const nextRunAt =
        resume &&
        current.kind === "recurring" &&
        (!current.nextRunAt || Date.parse(current.nextRunAt) <= now)
          ? SchedulePolicy.computeNextRunAt(current, now)
          : current.nextRunAt;
      const updated = this.updateStatus(current.id, resume ? "active" : "paused", nextRunAt);
      if (!updated) return { status: 404, code: "schedule_not_found" };
      notify(current.topicId);
      return { status: 200, data: updated };
    });
  }
}

export function getScheduleStore(target: SqliteExecutorTarget): ScheduleStore {
  return new ScheduleStore(getSqliteExecutor(target));
}
