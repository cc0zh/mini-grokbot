import type { RunPolicy, Schedule, ScheduleKind } from "../../shared/protocol.js";
import { deriveCapability, type ModuleStorageCapability } from "../core/capabilities.js";
import type { ModuleSql } from "../db.js";
export const SCHEDULE_TABLES = ["schedules"] as const;
export interface ScheduleStore {
  upsertSchedule(schedule: Schedule): Schedule;
  getSchedule(id: string): Schedule | null;
  listSchedules(topicId?: string): Schedule[];
  listDueSchedules(nowMs: number): Schedule[];
  deleteSchedule(id: string): void;
  activeOccurrence(id: string): string | null;
  bindOccurrence(id: string, jobId: string | null): void;
}
const SCHEDULE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL CHECK (kind IN ('once','interval','cron')),
  interval_ms INTEGER,
  cron_expr TEXT,
  time_zone TEXT,
  next_run_at INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  only_on_workspace_change INTEGER NOT NULL DEFAULT 0,
  probe_type TEXT,
  probe_config_json TEXT,
  last_workspace_digest TEXT,
  last_run_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);`;

export function initScheduleStore(cap: Pick<ScheduleStorageCap, "sql" | "applyModuleSchema">) {
  cap.applyModuleSchema(SCHEDULE_SCHEMA_SQL, SCHEDULE_TABLES);
  const scheduleCols = cap.sql.prepare("PRAGMA table_info(schedules)").all() as { name: string }[];
  const migrations: string[] = [];
  if (!scheduleCols.some((col) => col.name === "only_on_workspace_change")) {
    migrations.push(
      "ALTER TABLE schedules ADD COLUMN only_on_workspace_change INTEGER NOT NULL DEFAULT 0;",
    );
  }
  if (!scheduleCols.some((col) => col.name === "cron_expr")) {
    migrations.push("ALTER TABLE schedules ADD COLUMN cron_expr TEXT;");
  }
  if (!scheduleCols.some((col) => col.name === "time_zone")) {
    migrations.push("ALTER TABLE schedules ADD COLUMN time_zone TEXT;");
  }
  if (!scheduleCols.some((col) => col.name === "probe_type")) {
    migrations.push("ALTER TABLE schedules ADD COLUMN probe_type TEXT;");
  }
  if (!scheduleCols.some((col) => col.name === "probe_config_json")) {
    migrations.push("ALTER TABLE schedules ADD COLUMN probe_config_json TEXT;");
  }
  if (!scheduleCols.some((c) => c.name === "active_job_id")) {
    migrations.push("ALTER TABLE schedules ADD COLUMN active_job_id TEXT;");
  }
  if (migrations.length > 0) {
    cap.applyModuleSchema(migrations.join("\n"), SCHEDULE_TABLES);
  }
}
function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
function rowToSchedule(row: Record<string, unknown>): Schedule {
  const timeZone =
    row.time_zone === null || row.time_zone === undefined ? null : String(row.time_zone);
  const probeType =
    row.probe_type === null || row.probe_type === undefined ? null : String(row.probe_type);
  const probeConfig = parseJson<Record<string, unknown> | null>(
    row.probe_config_json as string | null,
    null,
  );
  return {
    id: String(row.id),
    topicId: String(row.topic_id),
    threadId: row.thread_id === null ? null : String(row.thread_id),
    title: String(row.title),
    prompt: String(row.prompt),
    policy: parseJson<RunPolicy>(row.policy_json as string, {}),
    kind: String(row.kind) as ScheduleKind,
    intervalMs: row.interval_ms === null ? null : Number(row.interval_ms),
    cronExpr: row.cron_expr === null || row.cron_expr === undefined ? null : String(row.cron_expr),
    ...(timeZone !== null ? { timeZone } : {}),
    nextRunAt: Number(row.next_run_at),
    enabled: Number(row.enabled) !== 0,
    onlyOnWorkspaceChange: Number(row.only_on_workspace_change ?? 0) !== 0,
    ...(probeType !== null ? { probeType } : {}),
    ...(probeConfig !== null ? { probeConfig } : {}),
    lastWorkspaceDigest:
      row.last_workspace_digest === null ? null : String(row.last_workspace_digest),
    lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at),
    createdAt: Number(row.created_at),
  };
}
export function createScheduleStore(raw: ModuleSql): ScheduleStore {
  const getScheduleStmt = raw.prepare("SELECT * FROM schedules WHERE id = ?");
  return {
    upsertSchedule(schedule) {
      raw
        .prepare(
          `INSERT INTO schedules (
             id, topic_id, thread_id, title, prompt, policy_json,
             kind, interval_ms, cron_expr, time_zone, next_run_at, enabled, only_on_workspace_change,
             probe_type, probe_config_json, last_workspace_digest, last_run_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             topic_id = excluded.topic_id,
             thread_id = excluded.thread_id,
             title = excluded.title,
             prompt = excluded.prompt,
             policy_json = excluded.policy_json,
             kind = excluded.kind,
             interval_ms = excluded.interval_ms,
             cron_expr = excluded.cron_expr,
             time_zone = excluded.time_zone,
             next_run_at = excluded.next_run_at,
             enabled = excluded.enabled,
             only_on_workspace_change = excluded.only_on_workspace_change,
             probe_type = excluded.probe_type,
             probe_config_json = excluded.probe_config_json,
             last_workspace_digest = excluded.last_workspace_digest,
             last_run_at = excluded.last_run_at`,
        )
        .run(
          schedule.id,
          schedule.topicId,
          schedule.threadId,
          schedule.title,
          schedule.prompt,
          JSON.stringify(schedule.policy ?? {}),
          schedule.kind,
          schedule.intervalMs,
          schedule.cronExpr ?? null,
          schedule.timeZone ?? null,
          schedule.nextRunAt,
          schedule.enabled ? 1 : 0,
          schedule.onlyOnWorkspaceChange ? 1 : 0,
          schedule.probeType ?? null,
          schedule.probeConfig ? JSON.stringify(schedule.probeConfig) : null,
          schedule.lastWorkspaceDigest,
          schedule.lastRunAt,
          schedule.createdAt,
        );
      return schedule;
    },
    getSchedule(id) {
      const row = getScheduleStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToSchedule(row) : null;
    },
    listSchedules(topicId) {
      if (topicId) {
        const rows = raw
          .prepare("SELECT * FROM schedules WHERE topic_id = ? ORDER BY next_run_at ASC")
          .all(topicId) as Record<string, unknown>[];
        return rows.map(rowToSchedule);
      }
      const rows = raw.prepare("SELECT * FROM schedules ORDER BY next_run_at ASC").all() as Record<
        string,
        unknown
      >[];
      return rows.map(rowToSchedule);
    },
    listDueSchedules(nowMs) {
      const rows = raw
        .prepare(
          "SELECT * FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC",
        )
        .all(nowMs) as Record<string, unknown>[];
      return rows.map(rowToSchedule);
    },
    deleteSchedule(id) {
      raw.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    },
    activeOccurrence(id) {
      const value = getScheduleStmt.get(id)?.active_job_id;
      return typeof value === "string" ? value : null;
    },
    bindOccurrence(id, jobId) {
      raw.prepare("UPDATE schedules SET active_job_id=? WHERE id=?").run(jobId, id);
    },
  };
}
export type ScheduleStorageCap = ModuleStorageCapability<
  "transaction" | "afterCommit" | "getTopic" | "getThread" | "upsertThread"
>;
export function scheduleData(cap: ScheduleStorageCap) {
  cap.transaction(() => initScheduleStore(cap));
  return deriveCapability(cap, createScheduleStore(cap.sql), {
    omit: ["sql", "applyModuleSchema", "trace"],
  });
}
export type ScheduleData = ReturnType<typeof scheduleData>;
