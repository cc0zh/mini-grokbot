import type { SseEvent } from "../../shared/protocol.js";
import type {
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStepState,
  WorkflowTemplate,
} from "../../shared/workflow.js";
import { grant } from "../core/capabilities.js";
import { cancelPendingDecision } from "../core/decisions.js";
import type { KernelDb } from "../db.js";

import type { Advance } from "./transitions.js";
export const WORKFLOW_RUNS_TABLE = "workflow_runs";
export const WORKFLOW_TABLES = ["workflows", WORKFLOW_RUNS_TABLE] as const;

const WORKFLOW_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  trace_id TEXT,
  template_name TEXT NOT NULL,
  template_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','waiting_decision','completed','failed','canceled')),
  current_step_id TEXT,
  decision_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
  steps_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_workflow_runs_topic ON workflow_runs(topic_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status ON workflow_runs(status);
`;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToWorkflowRun(row: Record<string, unknown>): WorkflowRun {
  const traceId = row.trace_id === null || row.trace_id === undefined ? null : String(row.trace_id);
  return {
    id: String(row.id),
    topicId: String(row.topic_id),
    threadId: row.thread_id === null ? null : String(row.thread_id),
    ...(traceId ? { traceId } : {}),
    templateName: String(row.template_name),
    template: parseJson<WorkflowTemplate>(row.template_json as string, {
      name: String(row.template_name),
      steps: [],
    }),
    status: String(row.status) as WorkflowRunStatus,
    currentStepId: row.current_step_id === null ? null : String(row.current_step_id),
    decisionId: row.decision_id === null ? null : String(row.decision_id),
    steps: parseJson<WorkflowStepState[]>(row.steps_json as string, []),
    error: row.error === null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  };
}

/**
 * Registers and initializes the workflow module's SQLite schema on the shared KernelDb.
 */
export function initWorkflowDb(db: KernelDb): void {
  db.applyModuleSchema(WORKFLOW_SCHEMA_SQL, [WORKFLOW_RUNS_TABLE]);
  const cols = db.raw.prepare("PRAGMA table_info(workflow_runs)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "advance_json"))
    db.raw.exec("ALTER TABLE workflow_runs ADD COLUMN advance_json TEXT");
  if (!cols.some((c) => c.name === "trace_id")) {
    db.raw.exec("ALTER TABLE workflow_runs ADD COLUMN trace_id TEXT;");
  }
}

export interface WorkflowStore {
  init(): void;
  upsertRun(run: WorkflowRun, next?: Advance): WorkflowRun;
  pendingAdvance(id: string): Advance | null;
  getRun(id: string): WorkflowRun | null;
  listRuns(filter?: { topicId?: string; status?: WorkflowRunStatus }): WorkflowRun[];
  deleteRun(id: string): void;
}

/**
 * Persistence adapter for `workflow_runs`. Links to kernel `threadId` and `decisionId`
 * without duplicating thread/message/decision state.
 */
export function createWorkflowStore(db: KernelDb): WorkflowStore {
  let initialized = false;
  const ensureInit = () => {
    if (initialized) return;
    db.transaction(() => initWorkflowDb(db));
    initialized = true;
  };

  return {
    init() {
      ensureInit();
    },

    pendingAdvance(id) {
      ensureInit();
      const value = db.raw
        .prepare("SELECT advance_json FROM workflow_runs WHERE id=?")
        .get(id)?.advance_json;
      return typeof value === "string" ? parseJson<Advance | null>(value, null) : null;
    },
    upsertRun(run: WorkflowRun, next?: Advance): WorkflowRun {
      ensureInit();
      db.raw
        .prepare(
          `INSERT INTO workflow_runs (
             id, topic_id, thread_id, trace_id, template_name, template_json,
             status, current_step_id, decision_id, steps_json, error,
             created_at, updated_at, finished_at,advance_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             topic_id = excluded.topic_id,
             thread_id = excluded.thread_id,
             trace_id = COALESCE(excluded.trace_id, workflow_runs.trace_id),
             template_name = excluded.template_name,
             template_json = excluded.template_json,
             status = excluded.status,
             current_step_id = excluded.current_step_id,
             decision_id = excluded.decision_id,
             steps_json = excluded.steps_json,
             error = excluded.error,
             updated_at = excluded.updated_at,
             advance_json=excluded.advance_json, finished_at = excluded.finished_at`,
        )
        .run(
          run.id,
          run.topicId,
          run.threadId,
          run.traceId ?? null,
          run.templateName,
          JSON.stringify(run.template),
          run.status,
          run.currentStepId,
          run.decisionId,
          JSON.stringify(run.steps),
          run.error,
          run.createdAt,
          run.updatedAt,
          run.finishedAt,
          next ? JSON.stringify(next) : null,
        );
      return run;
    },

    getRun(id: string): WorkflowRun | null {
      ensureInit();
      const row = db.raw.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(id) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToWorkflowRun(row) : null;
    },

    listRuns(filter?: { topicId?: string; status?: WorkflowRunStatus }): WorkflowRun[] {
      ensureInit();
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter?.topicId) {
        clauses.push("topic_id = ?");
        params.push(filter.topicId);
      }
      if (filter?.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db.raw
        .prepare(`SELECT * FROM workflow_runs ${where} ORDER BY created_at DESC`)
        .all(...params) as Record<string, unknown>[];
      return rows.map(rowToWorkflowRun);
    },

    deleteRun(id: string): void {
      ensureInit();
      db.raw.prepare("DELETE FROM workflow_runs WHERE id = ?").run(id);
    },
  };
}
// Only the storage adapter sees the host connection. Business code receives
// the repository and operations required to drive its own gates.
export function workflowData(
  db: KernelDb,
  cancel?: (id: string, reason: string) => void,
  emit?: (event: SseEvent) => void,
) {
  return {
    ...grant(
      db,
      "getTopic",
      "getThread",
      "upsertThread",
      "getDecision",
      "transaction",
      "afterCommit",
    ),
    trace: { record: db.trace.record },
    store: createWorkflowStore(db),
    requestGate(input: Parameters<KernelDb["upsertDecision"]>[0]) {
      if (
        input.owner.kind !== "workflow" ||
        input.status !== "pending" ||
        input.runId !== null ||
        db.getDecision(input.id)
      )
        throw Error("Invalid new gate");
      return db.upsertDecision(input);
    },
    cancelDecision(id: string, reason: string, now: number) {
      if (cancel) cancel(id, reason);
      else cancelPendingDecision(db, id, reason, now, emit);
    },
    recoverStandalone(now: number) {
      if (!cancel) db.expireDecisions(now);
    },
  };
}
export type WorkflowData = ReturnType<typeof workflowData>;
