import { randomUUID } from "node:crypto";
import type { DecisionRecordStatus } from "../../shared/decisions.js";
import {
  type ExecutionJob,
  type ExecutionJobEvent,
  type ExecutionJobEventType,
  type ExecutionJobStatus,
  isTerminalExecutionJobStatus,
} from "../../shared/jobs.js";
import { type Clock, systemClock } from "../infra/timers.js";

export const EXECUTION_JOBS_TABLE = "execution_jobs";

export const EXECUTION_JOBS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_jobs (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_job_id TEXT,
  idempotency_key TEXT UNIQUE,
  kind TEXT NOT NULL,
  target_thread_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_decision','completed','failed','canceled')),
  run_id TEXT,
  decision_id TEXT,
  outcome_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_execution_jobs_status_created ON execution_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_execution_jobs_trace ON execution_jobs(trace_id);
CREATE INDEX IF NOT EXISTS idx_execution_jobs_decision ON execution_jobs(decision_id,status);
CREATE INDEX IF NOT EXISTS idx_execution_jobs_parent ON execution_jobs(parent_job_id);
`;

export type SqliteInputValue = null | number | bigint | string | ArrayBufferView;

export interface SqliteStatementLike {
  run(...anonymousParameters: SqliteInputValue[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  get(...anonymousParameters: SqliteInputValue[]): Record<string, unknown> | undefined;
  all(...anonymousParameters: SqliteInputValue[]): Record<string, unknown>[];
}

export interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
}

export interface InsertExecutionJobInput {
  readonly continuationOf?: string | null;
  readonly id?: string;
  readonly traceId: string;
  readonly parentJobId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly kind: string;
  readonly targetThreadId?: string | null;
  readonly payload?: Record<string, unknown>;
  readonly status?: ExecutionJobStatus;
  readonly runId?: string | null;
  readonly decisionId?: string | null;
  readonly outcome?: Record<string, unknown> | null;
  readonly error?: string | null;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly finishedAt?: number | null;
}

export interface InsertExecutionJobResult {
  readonly job: ExecutionJob;
  readonly deduplicated: boolean;
}

export interface ExecutionJobListFilter {
  readonly executionId?: string;
  readonly status?: ExecutionJobStatus | readonly ExecutionJobStatus[];
  readonly traceId?: string;
  readonly parentJobId?: string | null;
  readonly targetThreadId?: string | null;
  readonly decisionId?: string;
  readonly kind?: string;
  readonly limit?: number;
}

export interface ExecutionJobPatch {
  readonly status?: ExecutionJobStatus;
  readonly runId?: string | null;
  readonly decisionId?: string | null;
  readonly outcome?: Record<string, unknown> | null;
  readonly error?: string | null;
  readonly updatedAt?: number;
  readonly finishedAt?: number | null;
}

export interface ExecutionJobStore {
  insertOrGetByIdempotencyKey(input: InsertExecutionJobInput): InsertExecutionJobResult;
  get(id: string): ExecutionJob | null;
  getByIdempotencyKey(key: string): ExecutionJob | null;
  list(filter?: ExecutionJobListFilter): ExecutionJob[];
  transitionStatus(
    id: string,
    expectedStatuses: readonly ExecutionJobStatus[],
    patch: ExecutionJobPatch,
  ): ExecutionJob | null;
}

function parseJsonObject(
  raw: unknown,
  fallback: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function rowToExecutionJob(row: Record<string, unknown>): ExecutionJob {
  const payload = parseJsonObject(row.payload_json, {}) ?? {};
  const outcome =
    row.outcome_json === null || row.outcome_json === undefined
      ? null
      : parseJsonObject(row.outcome_json, null);

  return {
    id: String(row.id),
    executionId: String(row.execution_id ?? row.id),
    continuationOf: row.continuation_of ? String(row.continuation_of) : null,
    traceId: String(row.trace_id),
    parentJobId: row.parent_job_id === null ? null : String(row.parent_job_id),
    idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key),
    kind: String(row.kind),
    targetThreadId: row.target_thread_id === null ? null : String(row.target_thread_id),
    payload,
    status: String(row.status) as ExecutionJobStatus,
    runId: row.run_id === null ? null : String(row.run_id),
    decisionId: row.decision_id === null ? null : String(row.decision_id),
    outcome,
    error: row.error === null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  };
}

// v200 records used parent_job_id for both children and resumptions. Only a
// matching decision key may link two jobs into the same logical execution.
function initializeLineage(sql: SqliteDatabaseLike) {
  const columns = sql.prepare("PRAGMA table_info(execution_jobs)").all();
  if (!columns.some((c) => c.name === "execution_id")) {
    sql.exec("SAVEPOINT job_lineage");
    try {
      sql.exec(`ALTER TABLE execution_jobs ADD COLUMN execution_id TEXT;
   ALTER TABLE execution_jobs ADD COLUMN continuation_of TEXT;
   UPDATE execution_jobs AS child SET continuation_of=(
     SELECT source.id FROM execution_jobs source
     WHERE source.id=child.parent_job_id AND source.id<>child.id
       AND child.idempotency_key='decision_continue:'||source.decision_id
   );
   WITH RECURSIVE chain(id,root) AS (
     SELECT id,id FROM execution_jobs WHERE continuation_of IS NULL
     UNION ALL SELECT j.id,c.root FROM execution_jobs j JOIN chain c ON j.continuation_of=c.id
   ) UPDATE execution_jobs SET execution_id=COALESCE((SELECT root FROM chain WHERE chain.id=execution_jobs.id),id);
   RELEASE job_lineage;`);
    } catch (err) {
      sql.exec("ROLLBACK TO job_lineage; RELEASE job_lineage");
      throw err;
    }
  }
  sql.exec("CREATE INDEX IF NOT EXISTS idx_job_execution ON execution_jobs(execution_id)");
}

const allowed: Record<ExecutionJobStatus, readonly ExecutionJobStatus[]> = {
  queued: ["running", "canceled"],
  running: ["waiting_decision", "completed", "failed", "canceled"],
  waiting_decision: ["failed", "canceled", "completed"],
  completed: [],
  failed: [],
  canceled: [],
};
export function createExecutionJobStore(
  rawDb: SqliteDatabaseLike,
  clock: Clock = systemClock,
): ExecutionJobStore {
  rawDb.exec(EXECUTION_JOBS_SCHEMA_SQL);
  initializeLineage(rawDb);

  const insertStmt = rawDb.prepare(
    `INSERT INTO execution_jobs (
       id, trace_id, parent_job_id, idempotency_key, kind, target_thread_id,
       payload_json, status, run_id, decision_id, outcome_json, error,
       created_at, updated_at, finished_at, execution_id, continuation_of
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(idempotency_key) DO NOTHING`,
  );
  const getByIdStmt = rawDb.prepare("SELECT * FROM execution_jobs WHERE id = ?");
  const getByKeyStmt = rawDb.prepare("SELECT * FROM execution_jobs WHERE idempotency_key = ?");

  const get = (id: string): ExecutionJob | null => {
    const row = getByIdStmt.get(id);
    return row ? rowToExecutionJob(row) : null;
  };

  const getByIdempotencyKey = (key: string): ExecutionJob | null => {
    const row = getByKeyStmt.get(key);
    return row ? rowToExecutionJob(row) : null;
  };

  return {
    insertOrGetByIdempotencyKey(input) {
      const now = Math.trunc(clock.nowMs());
      const id = input.id ?? `job_${randomUUID()}`;
      const idempotencyKey = input.idempotencyKey ?? null;
      const createdAt = input.createdAt !== undefined ? Math.trunc(input.createdAt) : now;
      const updatedAt = input.updatedAt !== undefined ? Math.trunc(input.updatedAt) : createdAt;
      const finishedAt =
        input.finishedAt !== undefined && input.finishedAt !== null
          ? Math.trunc(input.finishedAt)
          : null;
      const status: ExecutionJobStatus = input.status ?? "queued";
      const payload = input.payload ?? {};
      const outcome = input.outcome ?? null;

      const source = input.continuationOf ? get(input.continuationOf) : null;
      if (
        input.continuationOf &&
        (!source ||
          source.id !== input.parentJobId ||
          !source.decisionId ||
          source.decisionId !== payload.decisionId ||
          idempotencyKey !== "decision_continue:" + source.decisionId)
      )
        throw Error("Invalid continuation");
      const info = insertStmt.run(
        id,
        input.traceId,
        input.parentJobId ?? null,
        idempotencyKey,
        input.kind,
        input.targetThreadId ?? null,
        JSON.stringify(payload),
        status,
        input.runId ?? null,
        input.decisionId ?? null,
        outcome === null ? null : JSON.stringify(outcome),
        input.error ?? null,
        createdAt,
        updatedAt,
        finishedAt,
        source?.executionId ?? id,
        source?.id ?? null,
      );

      if (Number(info.changes) === 0 && idempotencyKey !== null) {
        const existing = getByIdempotencyKey(idempotencyKey);
        if (existing) {
          return { job: existing, deduplicated: true };
        }
      }

      const inserted = get(id);
      if (!inserted) {
        throw new Error(`Failed to persist execution job "${id}"`);
      }
      return { job: inserted, deduplicated: false };
    },

    get,

    getByIdempotencyKey,

    list(filter) {
      const clauses: string[] = [];
      const params: SqliteInputValue[] = [];

      if (filter?.status !== undefined) {
        if (Array.isArray(filter.status)) {
          if (filter.status.length === 0) return [];
          const placeholders = filter.status.map(() => "?").join(", ");
          clauses.push(`status IN (${placeholders})`);
          for (const st of filter.status) {
            params.push(st);
          }
        } else {
          clauses.push("status = ?");
          params.push(filter.status as ExecutionJobStatus);
        }
      }
      if (filter?.traceId !== undefined) {
        clauses.push("trace_id = ?");
        params.push(filter.traceId);
      }
      if (filter?.parentJobId !== undefined) {
        if (filter.parentJobId === null) {
          clauses.push("parent_job_id IS NULL");
        } else {
          clauses.push("parent_job_id = ?");
          params.push(filter.parentJobId);
        }
      }
      if (filter?.targetThreadId !== undefined) {
        if (filter.targetThreadId === null) {
          clauses.push("target_thread_id IS NULL");
        } else {
          clauses.push("target_thread_id = ?");
          params.push(filter.targetThreadId);
        }
      }
      if (filter?.executionId !== undefined) {
        clauses.push("execution_id = ?");
        params.push(filter.executionId);
      }
      if (filter?.decisionId !== undefined) {
        clauses.push("decision_id = ?");
        params.push(filter.decisionId);
      }
      if (filter?.kind !== undefined) {
        clauses.push("kind = ?");
        params.push(filter.kind);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      let limitSql = "";
      if (filter?.limit !== undefined) {
        const safeLimit = Math.max(0, Math.trunc(filter.limit));
        if (safeLimit === 0) return [];
        limitSql = " LIMIT ?";
        params.push(safeLimit);
      }

      const rows = rawDb
        .prepare(
          `SELECT * FROM execution_jobs ${whereSql} ORDER BY created_at ASC, rowid ASC${limitSql}`,
        )
        .all(...params);
      return rows.map(rowToExecutionJob);
    },

    transitionStatus(id, expectedStatuses, patch) {
      expectedStatuses = expectedStatuses.filter((s) =>
        patch.status === undefined ? s === "running" : allowed[s].includes(patch.status),
      );
      if (expectedStatuses.length === 0) return null;

      const updatedAt = Math.trunc(patch.updatedAt ?? clock.nowMs());
      const setClauses: string[] = ["updated_at = ?"];
      const params: SqliteInputValue[] = [updatedAt];

      if (patch.status !== undefined) {
        setClauses.push("status = ?");
        params.push(patch.status);
      }
      if (patch.runId !== undefined) {
        setClauses.push("run_id = ?");
        params.push(patch.runId);
      }
      if (patch.decisionId !== undefined) {
        setClauses.push("decision_id = ?");
        params.push(patch.decisionId);
      }
      if (patch.outcome !== undefined) {
        setClauses.push("outcome_json = ?");
        params.push(patch.outcome === null ? null : JSON.stringify(patch.outcome));
      }
      if (patch.error !== undefined) {
        setClauses.push("error = ?");
        params.push(patch.error);
      }
      if (patch.finishedAt !== undefined) {
        setClauses.push("finished_at = ?");
        params.push(patch.finishedAt === null ? null : Math.trunc(patch.finishedAt));
      }

      const placeholders = expectedStatuses.map(() => "?").join(", ");
      const info = rawDb
        .prepare(
          `UPDATE execution_jobs
           SET ${setClauses.join(", ")}
           WHERE id = ? AND status IN (${placeholders})`,
        )
        .run(...params, id, ...expectedStatuses);

      if (Number(info.changes) === 0) return null;
      return get(id);
    },
  };
}

export interface JobBindingPatch {
  readonly runId?: string | null;
  readonly decisionId?: string | null;
}

export interface JobHandlerContext {
  readonly approvedInput?: () => Promise<string | undefined>;
  readonly job: ExecutionJob;
  readonly signal: AbortSignal;
  readonly updateBinding: (patch: JobBindingPatch) => ExecutionJob | null;
}

export interface JobHandlerResult {
  readonly status: "completed" | "waiting_decision" | "failed" | "canceled";
  readonly runId?: string | null;
  readonly decisionId?: string | null;
  readonly outcome?: Record<string, unknown> | null;
  readonly error?: string | null;
}

export interface JobLifecycleContext {
  readonly job: ExecutionJob;
  readonly now: number;
  readonly reason: string;
}

export type JobHandlerFn = (ctx: JobHandlerContext) => Promise<JobHandlerResult> | JobHandlerResult;

export interface JobHandlerObject {
  readonly run: JobHandlerFn;
  readonly onInterruptedInTx?: (ctx: JobLifecycleContext) => void;
  readonly onCanceledInTx?: (ctx: JobLifecycleContext) => void;
}

export type JobHandler = JobHandlerFn | JobHandlerObject;

export interface SubmitJobRequest {
  readonly continuationOf?: string | null;
  readonly id?: string;
  readonly traceId?: string;
  readonly parentJobId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly kind: string;
  readonly targetThreadId?: string | null;
  readonly payload?: Record<string, unknown>;
  /**
   * When true, inserts the queued job without enqueuing an immediate drain tick.
   * Callers inside an active SQLite transaction should pass true and invoke
   * `scheduleDrain()` right after COMMIT.
   */
  readonly deferSchedule?: boolean;
}

export interface SubmitJobResult {
  readonly job: ExecutionJob;
  readonly deduplicated: boolean;
}

export interface JobRecoveryReport {
  readonly interruptedRunningIds: readonly string[];
  readonly settledWaitingDecisionIds: readonly string[];
  readonly preservedWaitingDecisionIds: readonly string[];
  readonly queuedReplayIds: readonly string[];
}

export interface JobRunnerDeps {
  readonly store?: ExecutionJobStore;
  readonly rawDb?: SqliteDatabaseLike;
  readonly db?: { readonly raw: SqliteDatabaseLike };
  readonly clock?: Clock;
  readonly maxConcurrency?: number;
  readonly idGenerator?: () => string;
  readonly onCancelRunning?: (job: ExecutionJob) => void;
  readonly onCancelWaitingDecision?: (decisionId: string, job: ExecutionJob) => void;
  readonly transaction?: <T>(fn: () => T) => T;
  readonly afterCommit?: (fn: () => void) => void;
  readonly inspectDecisionStatus?: (decisionId: string) => DecisionRecordStatus | null;
  readonly onJobEvent?: (evt: ExecutionJobEvent) => void;
}

export interface JobRunner {
  registerHandler(kind: string, handler: JobHandler): void;
  submit(req: SubmitJobRequest): SubmitJobResult;
  runChild(req: SubmitJobRequest, parent: AbortSignal): Promise<ExecutionJob>;
  scheduleDrain(): void;
  waitForJob(jobId: string): Promise<ExecutionJob | null>;
  waitForIdle(): Promise<void>;
  inspect(id: string): ExecutionJob | null;
  list(filter?: ExecutionJobListFilter): ExecutionJob[];
  cancel(id: string, reason?: string): ExecutionJob | null;
  waitingFor(decisionId: string): ExecutionJob | null;
  settleWaiting(decisionId: string, status: "completed" | "canceled", reason?: string): void;
  recover(nowMs?: number): JobRecoveryReport;
  onJobSettled(listener: (job: ExecutionJob) => void): () => void;
  close(): Promise<void>;
}

export interface ScopedJobSubmissionPort {
  submit(req: SubmitJobRequest): SubmitJobResult;
  waitForJob(jobId: string): Promise<ExecutionJob | null>;
}

export function createScopedJobPort(
  moduleId: string,
  getJobs: () => Pick<JobRunner, "submit" | "waitForJob">,
): ScopedJobSubmissionPort {
  const tag = moduleId.trim();
  if (!tag) throw Error("Module id must be non-empty");
  const prefix = `${tag}.`;
  return Object.freeze({
    submit(req: SubmitJobRequest): SubmitJobResult {
      if (!req.kind.startsWith(prefix)) {
        throw Error(
          `Module "${tag}" cannot submit job kind "${req.kind}" (must start with "${prefix}")`,
        );
      }
      return getJobs().submit(req);
    },
    waitForJob(jobId: string): Promise<ExecutionJob | null> {
      return getJobs().waitForJob(jobId);
    },
  });
}

const DEFAULT_MAX_CONCURRENCY = 4;

interface ActiveExecution {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
  const clock = deps.clock ?? systemClock;
  const rawDb = deps.rawDb ?? deps.db?.raw;
  const store = deps.store ?? (rawDb ? createExecutionJobStore(rawDb, clock) : undefined);
  if (!store) {
    throw new Error("createJobRunner requires either `store`, `rawDb`, or `db`");
  }

  const maxConcurrency = Math.max(1, Math.trunc(deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  const idGenerator = deps.idGenerator ?? (() => `job_${randomUUID()}`);

  const handlers = new Map<string, JobHandler>();
  const activeRuns = new Map<string, ActiveExecution>();
  const settledListeners = new Set<(job: ExecutionJob) => void>();
  const jobWaiters = new Map<string, Set<(job: ExecutionJob | null) => void>>();
  const idleWaiters = new Set<() => void>();

  let drainScheduled = false;
  let closed = false;

  const resolveJobWaiters = (jobId: string, job: ExecutionJob | null): void => {
    const waiters = jobWaiters.get(jobId);
    if (!waiters) return;
    jobWaiters.delete(jobId);
    for (const resolve of waiters) {
      resolve(job);
    }
  };

  const emitEvent = (type: ExecutionJobEventType, job: ExecutionJob): void => {
    if (!deps.onJobEvent) return;
    try {
      deps.onJobEvent({ type, job });
    } catch {
      // Event observers must not disrupt execution state transitions.
    }
  };

  const atomic = deps.transaction ?? (<T>(fn: () => T) => fn());
  const publish = deps.afterCommit ?? ((fn: () => void) => fn());
  const waitingFor = (decisionId: string) =>
    store.list({ status: "waiting_decision", decisionId, limit: 1 })[0] ?? null;
  const notifySettled = (job: ExecutionJob): void => {
    resolveJobWaiters(job.id, job);
    for (const listener of [...settledListeners]) {
      try {
        listener(job);
      } catch {
        /* Observers cannot invalidate committed work. */
      }
    }
  };

  // Settle the leaf and each linked predecessor in a single commit. No
  // listener sees a completed leaf with a still-waiting logical parent.
  const finish = (
    id: string,
    from: ExecutionJobStatus,
    result: JobHandlerResult,
    now = clock.nowMs(),
    recovered = false,
  ) => {
    const status = result.status;
    if (!isTerminalExecutionJobStatus(status)) throw Error("Expected terminal status");
    return atomic(() => {
      const leaf = store.transitionStatus(id, [from], {
        ...result,
        updatedAt: now,
        finishedAt: now,
      });
      const settledIds = new Set<string>();
      let current = leaf;
      while (current) {
        const settled = current;
        settledIds.add(settled.id);
        publish(() => {
          emitEvent(recovered ? "job.recovered" : `job.${status}`, settled);
          notifySettled(settled);
        });
        if (!current.continuationOf) break;
        const source = store.get(current.continuationOf);
        if (
          !source ||
          source.executionId !== current.executionId ||
          source.decisionId !== current.payload.decisionId
        )
          break;
        current = store.transitionStatus(source.id, ["waiting_decision"], {
          status,
          error: result.error ?? null,
          outcome: result.outcome ?? null,
          updatedAt: now,
          finishedAt: now,
        });
      }
      if (
        leaf?.continuationOf &&
        typeof leaf.payload.decisionId === "string" &&
        leaf.payload.decisionId
      ) {
        for (const sibling of store.list({
          status: "waiting_decision",
          decisionId: leaf.payload.decisionId,
        })) {
          if (settledIds.has(sibling.id)) continue;
          const settledSibling = store.transitionStatus(sibling.id, ["waiting_decision"], {
            status,
            error: result.error ?? null,
            outcome: result.outcome ?? null,
            updatedAt: now,
            finishedAt: now,
          });
          if (settledSibling) {
            settledIds.add(settledSibling.id);
            publish(() => {
              emitEvent(recovered ? "job.recovered" : `job.${status}`, settledSibling);
              notifySettled(settledSibling);
            });
          }
        }
      }
      return leaf;
    });
  };
  const maybeNotifyIdle = (): void => {
    if (activeRuns.size === 0 && !drainScheduled && idleWaiters.size > 0) {
      const waiters = [...idleWaiters];
      idleWaiters.clear();
      for (const resolve of waiters) {
        resolve();
      }
    }
  };

  const executeJob = async (
    startedJob: ExecutionJob,
    controller: AbortController,
  ): Promise<void> => {
    if (controller.signal.aborted) {
      finish(startedJob.id, "running", { status: "canceled", error: "aborted" });
      return;
    }

    const handler = handlers.get(startedJob.kind);
    if (!handler) {
      finish(startedJob.id, "running", {
        status: "failed",
        error: `No handler registered for job kind "${startedJob.kind}"`,
      });
      return;
    }
    const updateBinding = (patch: JobBindingPatch): ExecutionJob | null => {
      return store.transitionStatus(startedJob.id, ["running"], {
        ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
        ...(patch.decisionId !== undefined ? { decisionId: patch.decisionId } : {}),
        updatedAt: Math.trunc(clock.nowMs()),
      });
    };

    try {
      const runFn = typeof handler === "function" ? handler : handler.run;
      const result = await runFn({
        job: startedJob,
        signal: controller.signal,
        updateBinding,
      });

      const now = Math.trunc(clock.nowMs());
      if (result.status === "waiting_decision") {
        if (!result.decisionId && !store.get(startedJob.id)?.decisionId)
          throw Error("decision_missing");
        const paused = store.transitionStatus(startedJob.id, ["running"], {
          ...result,
          updatedAt: now,
        });
        if (paused) resolveJobWaiters(paused.id, paused);
      } else finish(startedJob.id, "running", result, now);
    } catch (err) {
      finish(startedJob.id, "running", {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const start = (candidate: ExecutionJob, parent?: AbortSignal): void => {
    const startedJob = store.transitionStatus(candidate.id, ["queued"], {
      status: "running",
      updatedAt: Math.trunc(clock.nowMs()),
    });
    if (!startedJob) return;

    const controller = new AbortController();
    const abort = () => controller.abort(parent?.reason);
    parent?.addEventListener("abort", abort, { once: true });
    let executionPromise: Promise<void> = Promise.resolve();
    const entry: ActiveExecution = {
      controller,
      get promise() {
        return executionPromise;
      },
    };
    activeRuns.set(startedJob.id, entry);
    emitEvent("job.started", startedJob);

    executionPromise = executeJob(startedJob, controller).finally(() => {
      parent?.removeEventListener("abort", abort);
      activeRuns.delete(startedJob.id);
      if (!closed && store.list({ status: "queued", limit: 1 }).length > 0) {
        scheduleDrain();
      }
      maybeNotifyIdle();
    });
  };
  const drain = (): void => {
    if (closed) {
      maybeNotifyIdle();
      return;
    }

    while (!closed && activeRuns.size < maxConcurrency) {
      const candidate = store.list({ status: "queued", limit: 1 })[0];
      if (!candidate) break;

      start(candidate);
    }

    maybeNotifyIdle();
  };

  const scheduleDrain = (): void => {
    if (closed || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      drain();
    });
  };

  const notifyLifecycle = (
    hook: "onCanceledInTx" | "onInterruptedInTx",
    job: ExecutionJob,
    now: number,
    why: string,
  ) => {
    const handler = handlers.get(job.kind);
    if (handler && typeof handler !== "function") handler[hook]?.({ job, now, reason: why });
  };
  return {
    registerHandler(kind, handler) {
      handlers.set(kind, handler);
    },

    submit(req) {
      if (closed) {
        throw new Error("Cannot submit execution job to a closed JobRunner");
      }
      const traceId = req.traceId ?? `trace_${randomUUID()}`;
      const id = req.id ?? idGenerator();
      const result = store.insertOrGetByIdempotencyKey({
        id,
        traceId,
        continuationOf: req.continuationOf ?? null,
        ...(req.parentJobId !== undefined ? { parentJobId: req.parentJobId } : {}),
        ...(req.idempotencyKey !== undefined ? { idempotencyKey: req.idempotencyKey } : {}),
        kind: req.kind,
        ...(req.targetThreadId !== undefined ? { targetThreadId: req.targetThreadId } : {}),
        ...(req.payload !== undefined ? { payload: req.payload } : {}),
        status: "queued",
      });

      if (!result.deduplicated) {
        emitEvent("job.submitted", result.job);
      }
      if (!req.deferSchedule && result.job.status === "queued") {
        publish(scheduleDrain);
      }
      return result;
    },

    async runChild(req, parent) {
      parent.throwIfAborted();
      const { job } = this.submit({ ...req, deferSchedule: true });
      // Claim synchronously while a parent holds a slot. A child must never
      // enqueue behind its waiting parent when the pool is saturated.
      if (job.status === "queued") {
        if (parent.aborted) this.cancel(job.id, "parent_canceled");
        else start(job, parent);
      }
      const result = await this.waitForJob(job.id);
      if (!result) throw Error("Lost child job");
      return result;
    },
    scheduleDrain,

    waitForJob(jobId) {
      const current = store.get(jobId);
      if (!current) return Promise.resolve(null);
      if (current.status !== "queued" && current.status !== "running") {
        return Promise.resolve(current);
      }
      if (closed) {
        return Promise.resolve(current);
      }
      return new Promise<ExecutionJob | null>((resolve) => {
        const set = jobWaiters.get(jobId) ?? new Set<(job: ExecutionJob | null) => void>();
        set.add(resolve);
        jobWaiters.set(jobId, set);
      });
    },

    waitForIdle() {
      if (activeRuns.size === 0 && !drainScheduled) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleWaiters.add(resolve);
      });
    },

    inspect(id) {
      return store.get(id);
    },

    list(filter) {
      return store.list(filter);
    },

    waitingFor,
    settleWaiting(decisionId, status, reason) {
      const now = Math.trunc(clock.nowMs());
      atomic(() => {
        for (const job of store.list({ status: "waiting_decision", decisionId })) {
          const out = finish(
            job.id,
            "waiting_decision",
            {
              status,
              outcome: job.outcome,
              ...(status === "canceled" && reason !== undefined ? { error: reason } : {}),
            },
            now,
          );
          if (out && status === "canceled") {
            notifyLifecycle("onCanceledInTx", out, now, reason ?? "canceled");
          }
        }
      });
    },
    cancel(id, reason) {
      return atomic(() => {
        const current = store.get(id);
        if (!current || isTerminalExecutionJobStatus(current.status)) return current;
        const now = Math.trunc(clock.nowMs());
        const result = finish(
          id,
          current.status,
          { status: "canceled", ...(reason !== undefined ? { error: reason } : {}) },
          now,
        );
        if (!result) return store.get(id);
        notifyLifecycle("onCanceledInTx", result, now, reason ?? "canceled");
        if (current.status === "running")
          publish(() => {
            activeRuns.get(id)?.controller.abort(reason ?? "canceled");
            try {
              deps.onCancelRunning?.(result);
            } catch {
              /* notification only */
            }
          });
        if (current.status === "waiting_decision") {
          if (current.decisionId) deps.onCancelWaitingDecision?.(current.decisionId, result);
          for (const child of store.list({ parentJobId: id }))
            if (child.continuationOf === id) this.cancel(child.id, reason);
        }
        return result;
      });
    },
    recover(nowMs) {
      const now = Math.trunc(nowMs ?? clock.nowMs());
      const interruptedRunningIds: string[] = [];
      const settledWaitingDecisionIds: string[] = [];
      const preservedWaitingDecisionIds: string[] = [];
      const queuedReplayIds: string[] = [];

      for (const job of store.list({ status: "running" })) {
        const reason = job.payload.approval ? "effect_outcome_unknown" : "interrupted_by_restart";
        const settled = atomic(() => {
          const out = finish(job.id, "running", { status: "failed", error: reason }, now, true);
          if (out) notifyLifecycle("onInterruptedInTx", out, now, reason);
          return out;
        });
        if (settled) interruptedRunningIds.push(job.id);
      }
      const waiting = store.list({ status: "waiting_decision" });
      for (const job of waiting) {
        if (!deps.inspectDecisionStatus && job.decisionId) continue;
        const decision = job.decisionId ? deps.inspectDecisionStatus?.(job.decisionId) : null;
        if (decision === "pending") continue;
        if (decision === "resolved") {
          const next = store.getByIdempotencyKey("decision_continue:" + job.decisionId);
          if (next && !isTerminalExecutionJobStatus(next.status)) continue;
          finish(
            job.id,
            "waiting_decision",
            {
              status:
                next?.status === "failed"
                  ? "failed"
                  : next?.status === "canceled"
                    ? "canceled"
                    : "completed",
              error: next?.error ?? null,
              outcome: next?.outcome ?? job.outcome,
            },
            now,
            true,
          );
        } else {
          const reason = `decision_${decision ?? "missing"}`;
          atomic(() => {
            const out = finish(
              job.id,
              "waiting_decision",
              { status: decision === "canceled" ? "canceled" : "failed", error: reason },
              now,
              true,
            );
            if (out) notifyLifecycle("onCanceledInTx", out, now, reason);
            return out;
          });
        }
      }
      for (const job of waiting) {
        (store.get(job.id)?.status === "waiting_decision"
          ? preservedWaitingDecisionIds
          : settledWaitingDecisionIds
        ).push(job.id);
      }
      const queuedJobs = store.list({ status: "queued" });
      for (const job of queuedJobs) {
        queuedReplayIds.push(job.id);
      }
      if (queuedReplayIds.length > 0 && !closed) {
        scheduleDrain();
      }

      return {
        interruptedRunningIds,
        settledWaitingDecisionIds,
        preservedWaitingDecisionIds,
        queuedReplayIds,
      };
    },

    onJobSettled(listener) {
      settledListeners.add(listener);
      return () => {
        settledListeners.delete(listener);
      };
    },

    async close() {
      closed = true;
      const inflight: Promise<void>[] = [];
      for (const active of activeRuns.values()) {
        if (!active.controller.signal.aborted) {
          active.controller.abort("runner_closed");
        }
        inflight.push(active.promise);
      }
      if (inflight.length > 0) {
        await Promise.allSettled(inflight);
      }
      for (const [jobId, waiters] of [...jobWaiters.entries()]) {
        jobWaiters.delete(jobId);
        let latest: ExecutionJob | null = null;
        try {
          latest = store.get(jobId);
        } catch {
          latest = null;
        }
        for (const resolve of waiters) {
          resolve(latest);
        }
      }
      maybeNotifyIdle();
    },
  };
}
