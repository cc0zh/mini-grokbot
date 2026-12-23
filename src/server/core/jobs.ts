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

export function createExecutionJobStore(
  rawDb: SqliteDatabaseLike,
  clock: Clock = systemClock,
): ExecutionJobStore {
  rawDb.exec(EXECUTION_JOBS_SCHEMA_SQL);

  const insertStmt = rawDb.prepare(
    `INSERT INTO execution_jobs (
       id, trace_id, parent_job_id, idempotency_key, kind, target_thread_id,
       payload_json, status, run_id, decision_id, outcome_json, error,
       created_at, updated_at, finished_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

export type JobHandler = (ctx: JobHandlerContext) => Promise<JobHandlerResult> | JobHandlerResult;

export interface SubmitJobRequest {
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
  scheduleDrain(): void;
  waitForJob(jobId: string): Promise<ExecutionJob | null>;
  waitForIdle(): Promise<void>;
  inspect(id: string): ExecutionJob | null;
  list(filter?: ExecutionJobListFilter): ExecutionJob[];
  cancel(id: string, reason?: string): ExecutionJob | null;
  waitingFor(decisionId: string): ExecutionJob | null;
  settleWaiting(decisionId: string, status: "completed" | "canceled"): void;
  recover(nowMs?: number): JobRecoveryReport;
  onJobSettled(listener: (job: ExecutionJob) => void): () => void;
  close(): Promise<void>;
}

const DEFAULT_MAX_CONCURRENCY = 4;

interface ActiveExecution {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
  const clock = deps.clock ?? systemClock;
  const store = deps.store ?? (deps.rawDb ? createExecutionJobStore(deps.rawDb, clock) : undefined);
  if (!store) {
    throw new Error("createJobRunner requires either `store` or `rawDb`");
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
  // A continuation completes its source. An independent child never does.
  const settleSource = (
    source: ExecutionJob,
    status: "completed" | "failed" | "canceled",
    error: string | null,
    outcome: ExecutionJob["outcome"],
  ) => {
    const now = clock.nowMs();
    const result = store.transitionStatus(source.id, ["waiting_decision"], {
      status,
      error,
      outcome,
      updatedAt: now,
      finishedAt: now,
    });
    if (result)
      publish(() => {
        emitEvent(`job.${status}`, result);
        notifySettled(result);
      });
  };
  const notifySettled = (job: ExecutionJob): void => {
    if (
      job.parentJobId &&
      job.payload.continuationOf === job.parentJobId &&
      isTerminalExecutionJobStatus(job.status)
    ) {
      const source = store.get(job.parentJobId);
      if (source?.status === "waiting_decision" && source.decisionId === job.payload.decisionId)
        settleSource(source, job.status, job.error, job.outcome);
    }
    resolveJobWaiters(job.id, job);
    for (const listener of [...settledListeners]) {
      try {
        listener(job);
      } catch {
        // Isolate subscriber exceptions so all listeners observe settlement.
      }
    }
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
    if (controller.signal.aborted) return;

    const handler = handlers.get(startedJob.kind);
    if (!handler) {
      const now = Math.trunc(clock.nowMs());
      const failed = store.transitionStatus(startedJob.id, ["running"], {
        status: "failed",
        error: `No handler registered for job kind "${startedJob.kind}"`,
        updatedAt: now,
        finishedAt: now,
      });
      if (failed) {
        emitEvent("job.failed", failed);
        notifySettled(failed);
      }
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
      const result = await handler({
        job: startedJob,
        signal: controller.signal,
        updateBinding,
      });

      const now = Math.trunc(clock.nowMs());
      const terminal = isTerminalExecutionJobStatus(result.status);
      const transitioned = store.transitionStatus(startedJob.id, ["running"], {
        status: result.status,
        ...(result.runId !== undefined ? { runId: result.runId } : {}),
        ...(result.decisionId !== undefined ? { decisionId: result.decisionId } : {}),
        ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        updatedAt: now,
        ...(terminal ? { finishedAt: now } : {}),
      });

      // CAS miss means the job was already canceled or recovered out of `running`.
      if (!transitioned) return;

      if (transitioned.status === "completed") {
        emitEvent("job.completed", transitioned);
        notifySettled(transitioned);
      } else if (transitioned.status === "failed") {
        emitEvent("job.failed", transitioned);
        notifySettled(transitioned);
      } else if (transitioned.status === "canceled") {
        emitEvent("job.canceled", transitioned);
        notifySettled(transitioned);
      } else if (transitioned.status === "waiting_decision") {
        resolveJobWaiters(transitioned.id, transitioned);
      }
    } catch (err) {
      const now = Math.trunc(clock.nowMs());
      const message = err instanceof Error ? err.message : String(err);
      const failed = store.transitionStatus(startedJob.id, ["running"], {
        status: "failed",
        error: message,
        updatedAt: now,
        finishedAt: now,
      });
      if (failed) {
        emitEvent("job.failed", failed);
        notifySettled(failed);
      }
    }
  };

  const drain = (): void => {
    if (closed) {
      maybeNotifyIdle();
      return;
    }

    while (!closed && activeRuns.size < maxConcurrency) {
      const candidate = store.list({ status: "queued", limit: 1 })[0];
      if (!candidate) break;

      const startedJob = store.transitionStatus(candidate.id, ["queued"], {
        status: "running",
        updatedAt: Math.trunc(clock.nowMs()),
      });
      if (!startedJob) continue;

      const controller = new AbortController();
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
        activeRuns.delete(startedJob.id);
        if (!closed && store.list({ status: "queued", limit: 1 }).length > 0) {
          scheduleDrain();
        }
        maybeNotifyIdle();
      });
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
    settleWaiting(decisionId, status) {
      const job = waitingFor(decisionId);
      if (job) settleSource(job, status, null, job.outcome);
    },
    cancel(id, reason) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = store.get(id);
        if (!current) return null;
        if (isTerminalExecutionJobStatus(current.status)) {
          return current;
        }

        const now = Math.trunc(clock.nowMs());
        const cancelPatch: ExecutionJobPatch = {
          status: "canceled",
          ...(reason !== undefined ? { error: reason } : {}),
          updatedAt: now,
          finishedAt: now,
        };

        if (current.status === "queued") {
          const canceled = store.transitionStatus(id, ["queued"], cancelPatch);
          if (!canceled) continue;
          emitEvent("job.canceled", canceled);
          notifySettled(canceled);
          return canceled;
        }

        if (current.status === "running") {
          const canceled = store.transitionStatus(id, ["running"], cancelPatch);
          if (!canceled) continue;
          const active = activeRuns.get(id);
          if (active && !active.controller.signal.aborted) {
            active.controller.abort(reason ?? "canceled");
          }
          if (deps.onCancelRunning) {
            try {
              deps.onCancelRunning(canceled);
            } catch {
              // Cancellation hook errors must not block job settlement delivery.
            }
          }
          emitEvent("job.canceled", canceled);
          notifySettled(canceled);
          return canceled;
        }

        if (current.status === "waiting_decision") {
          return atomic(() => {
            const canceled = store.transitionStatus(id, ["waiting_decision"], cancelPatch);
            if (!canceled) return store.get(id);
            if (canceled.decisionId) deps.onCancelWaitingDecision?.(canceled.decisionId, canceled);
            for (const child of store.list({ parentJobId: id })) {
              if (
                child.payload.continuationOf === id &&
                !isTerminalExecutionJobStatus(child.status)
              )
                this.cancel(child.id, reason);
            }
            publish(() => {
              emitEvent("job.canceled", canceled);
              notifySettled(canceled);
            });
            return canceled;
          });
        }
      }

      return store.get(id);
    },

    recover(nowMs) {
      const now = Math.trunc(nowMs ?? clock.nowMs());
      const interruptedRunningIds: string[] = [];
      const settledWaitingDecisionIds: string[] = [];
      const preservedWaitingDecisionIds: string[] = [];
      const queuedReplayIds: string[] = [];

      const runningJobs = store.list({ status: "running" });
      for (const job of runningJobs) {
        const recovered = store.transitionStatus(job.id, ["running"], {
          status: "failed",
          error: job.payload.approval ? "effect_outcome_unknown" : "interrupted_by_restart",
          updatedAt: now,
          finishedAt: now,
        });
        if (recovered) {
          interruptedRunningIds.push(recovered.id);
          emitEvent("job.recovered", recovered);
          notifySettled(recovered);
        }
      }

      const waitingJobs = store.list({ status: "waiting_decision" });
      for (const job of waitingJobs) {
        if (!job.decisionId) {
          const failed = store.transitionStatus(job.id, ["waiting_decision"], {
            status: "failed",
            error: "decision_missing",
            updatedAt: now,
            finishedAt: now,
          });
          if (failed) {
            settledWaitingDecisionIds.push(failed.id);
            emitEvent("job.recovered", failed);
            notifySettled(failed);
          }
          continue;
        }

        if (!deps.inspectDecisionStatus) {
          preservedWaitingDecisionIds.push(job.id);
          continue;
        }

        const decisionStatus = deps.inspectDecisionStatus(job.decisionId);
        if (decisionStatus === "resolved") {
          const successor =
            store.list({ parentJobId: job.id }).find((j) => j.payload.continuationOf === job.id) ??
            store.getByIdempotencyKey("decision_continue:" + job.decisionId);
          if (successor && !isTerminalExecutionJobStatus(successor.status))
            preservedWaitingDecisionIds.push(job.id);
          else {
            settleSource(
              job,
              successor?.status === "failed"
                ? "failed"
                : successor?.status === "canceled"
                  ? "canceled"
                  : "completed",
              successor?.error ?? null,
              successor?.outcome ?? job.outcome,
            );
            settledWaitingDecisionIds.push(job.id);
          }
        } else if (decisionStatus === "canceled") {
          const canceled = store.transitionStatus(job.id, ["waiting_decision"], {
            status: "canceled",
            error: "decision_canceled",
            updatedAt: now,
            finishedAt: now,
          });
          if (canceled) {
            settledWaitingDecisionIds.push(canceled.id);
            emitEvent("job.recovered", canceled);
            notifySettled(canceled);
          }
        } else if (decisionStatus === "expired") {
          const failed = store.transitionStatus(job.id, ["waiting_decision"], {
            status: "failed",
            error: "decision_expired",
            updatedAt: now,
            finishedAt: now,
          });
          if (failed) {
            settledWaitingDecisionIds.push(failed.id);
            emitEvent("job.recovered", failed);
            notifySettled(failed);
          }
        } else if (decisionStatus === null) {
          const failed = store.transitionStatus(job.id, ["waiting_decision"], {
            status: "failed",
            error: "decision_missing",
            updatedAt: now,
            finishedAt: now,
          });
          if (failed) {
            settledWaitingDecisionIds.push(failed.id);
            emitEvent("job.recovered", failed);
            notifySettled(failed);
          }
        } else {
          preservedWaitingDecisionIds.push(job.id);
        }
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
