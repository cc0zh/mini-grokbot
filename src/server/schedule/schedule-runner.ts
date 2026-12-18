import { createHash, randomUUID } from "node:crypto";
import {
  type DeskCreateScheduleBody,
  type DeskRunScheduleResponse,
  type Schedule,
  type ScheduleChange,
  type ScheduleStatus,
  scheduleKindSchema,
  scheduleSchema,
  scheduleStatusSchema,
} from "../../shared/schedule-protocol.js";
import type { WorkflowPresetId } from "../../shared/workflow-protocol.js";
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
import { startUnrefInterval, type UnrefTimer } from "../infra/timers.js";
import type { WorkspaceManifestEntry } from "../infra/workspace-manifest.js";
import type { MemoryStore } from "../memory/memory.js";
import { dispatchWorker } from "../session/desk-operations.js";
import type { SessionStore } from "../session/session-store.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
} from "../workspace/workspace-fs.js";
import {
  type ScheduleExternalDigests,
  SchedulePolicy,
  type ScheduleProbeFn,
} from "./schedule-probes.js";

const sha256Hex = (input: string) => createHash("sha256").update(input).digest("hex");

/* -------------------------------------------------------------------------- */
/* Schedule SQLite Persistence (ScheduleStore)                                */
/* -------------------------------------------------------------------------- */

const scheduleKinds = sqlEnumList(scheduleKindSchema.options);
const scheduleStatuses = sqlEnumList(scheduleStatusSchema.options);

const SCHEDULE_SCHEMA_DDL = `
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

function scheduleFromRow(row: Row): Schedule {
  return scheduleSchema.parse({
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
}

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
    deps: {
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
    if (deps.store.executor !== this.executor) {
      throw new Error("schedule and session must share a transaction");
    }
    const notify = (topicId: string) =>
      this.executor.afterCommit(() => deps.emitUpdate("schedule_updated", { topicId }));
    return this.executor.transaction(() => {
      if (command.action === "create") {
        const nextRunAt = SchedulePolicy.computeNextRunAt(command);
        if (!nextRunAt) return { status: 409, code: "invalid_schedule_cadence" };
        if (!deps.store.getTopic(command.topicId)) return { status: 404, code: "topic_not_found" };
        if (
          command.workerSessionId &&
          deps.store.getWorkerSession(command.workerSessionId)?.topicId !== command.topicId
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
      if (current.status === "completed") {
        return { status: 409, code: "schedule_already_completed" };
      }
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

/* -------------------------------------------------------------------------- */
/* Narrow-Closure ScheduleRunner                                              */
/* -------------------------------------------------------------------------- */

type RunScheduleOptions = {
  readonly digestInput?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly externalProbe?: ScheduleProbeFn | undefined;
  readonly signal?: AbortSignal | undefined;
};

type ScheduleRunResult =
  | { status: 200; data: DeskRunScheduleResponse }
  | { status: 404; code: "schedule_not_found" };

type ScheduleRunner = {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
  runDue(options?: Omit<RunScheduleOptions, "digestInput">): Promise<void>;
  runSchedule(target: string | Schedule, options?: RunScheduleOptions): Promise<ScheduleRunResult>;
  buildDigestInput(schedule: Schedule, externalDigests?: ScheduleExternalDigests | null): string;
};

function skipped(schedule: Schedule, reason: string): ScheduleRunResult {
  return {
    status: 200,
    data: { schedule, executed: false, reason, attentionCreated: false },
  };
}

function computeScheduleWorkspaceDigest(workspacePath: string | null | undefined): string | null {
  if (!isBoundWorkspaceDir(workspacePath)) return null;
  const scanned = scanWorkspaceManifest(workspacePath);
  const filtered: Record<string, WorkspaceManifestEntry> = {};
  for (const [relPath, entry] of Object.entries(scanned)) {
    if (relPath === "RULES.md" || relPath === "MEMORY.md" || relPath.startsWith(".desk/")) {
      continue;
    }
    filtered[relPath] = entry;
  }
  return computeManifestTreeSha256(filtered);
}

function buildScheduleDigestInput(
  store: SessionStore,
  schedule: Schedule,
  externalDigests?: ScheduleExternalDigests | null,
  memory?: MemoryStore,
): string {
  const { topic, workers, rules, experiences } = store.transaction(() => {
    const t = store.getTopic(schedule.topicId);
    const w = store.listWorkerSessions(schedule.topicId);
    const r = memory?.listActiveRulesForPrompt(schedule.topicId);
    const exp =
      memory?.list({
        scope: "topic",
        topicId: schedule.topicId,
        kind: "experience",
        status: "active",
        limit: 200,
      }) ?? [];
    return {
      topic: t,
      workers: w,
      rules: { global: r?.globalRules ?? [], topic: r?.topicRules ?? [] },
      experiences: exp,
    };
  }, "BEGIN");
  const workspaceDigest = computeScheduleWorkspaceDigest(topic?.workspacePath);
  return SchedulePolicy.serializeDigestInput({
    schedule,
    topicTitle: topic?.title ?? "",
    rules: [...rules.global, ...rules.topic],
    experiences,
    workers,
    workspaceDigest,
    ...(externalDigests ? { externalDigests } : {}),
  });
}

function commitScheduleRun(
  store: SessionStore,
  schedules: ScheduleStore,
  observed: Schedule,
  digestHash: string,
  nowMs: number,
): ScheduleRunResult & { launch?: "worker" | "workflow" } {
  const schedule = schedules.getById(observed.id);
  if (!schedule) return { status: 404, code: "schedule_not_found" };
  if (schedule.status !== "active") return skipped(schedule, "schedule_not_active");
  if (
    schedule.nextRunAt !== observed.nextRunAt ||
    schedule.lastRunAt !== observed.lastRunAt ||
    schedule.lastDigestHash !== observed.lastDigestHash ||
    schedule.updatedAt !== observed.updatedAt
  ) {
    return skipped(schedule, "superseded");
  }
  const expires = store.getTopicFocusLease(schedule.topicId);
  if (expires !== null && nowMs >= expires) store.deleteTopicFocusLease(schedule.topicId);
  const topic = store.getTopic(schedule.topicId);
  const activeHumanTurnWorkerIds = store.listActiveHumanWorkerIds();
  const activeRunThreadIds = store.listActiveRunThreadIds();
  const topicWorkers = store.listWorkerSessions(schedule.topicId);
  const decision = SchedulePolicy.evaluateTick({
    schedule,
    topic,
    topicWorkers,
    digestHash,
    nowMs,
    focusLeaseExpiresAtMs: expires,
    activeHumanTurnWorkerIds,
    activeRunThreadIds,
  });
  if (decision.action === "skip") return skipped(schedule, decision.reason);
  const recorded = schedules.recordRun(schedule.id, {
    digestHash,
    ranAt: new Date(nowMs).toISOString(),
    markCompleted: decision.markCompleted,
    nextRunAt: decision.nextRunAt,
  });
  if (!recorded) throw new Error("schedule disappeared while recording run");
  const data: DeskRunScheduleResponse = {
    schedule: recorded,
    executed: true,
    changed: decision.action === "fire",
    attentionCreated: false,
  };
  if (decision.action === "noop") return { status: 200, data };
  const { topicId, taskPrompt, workerSessionId } = schedule;
  if (!topic?.autoDispatch) {
    const item = store.createAttentionItem({
      type: "APPROVAL_DISPATCH",
      topicId,
      workerSessionId,
      payload: {
        scheduleId: schedule.id,
        digestHash,
        taskPrompt,
        prompt: taskPrompt,
        task: taskPrompt,
        kind: schedule.kind,
      },
    });
    return {
      status: 200,
      data: { ...data, attentionCreated: true, attentionItemId: item.id },
    };
  }
  if (schedule.workflowPresetId) return { status: 200, data, launch: "workflow" };
  if (decision.targetWorkerBusy) return { status: 200, data };
  const bound = topicWorkers.find(
    (w) => w.id === workerSessionId && w.sessionKind === "coworker" && w.dismissedAt === null,
  );
  const dispatched = dispatchWorker(
    store,
    {
      topicId,
      task: taskPrompt,
      prompt: taskPrompt,
      ...(bound ? { workerSessionId: bound.id } : {}),
      requestedBy: "schedule",
      approvalConfirmed: true,
    },
    { activeHumanTurnWorkerIds, activeRunThreadIds },
  );
  if (!dispatched.accepted) return { status: 200, data };
  if (!bound) {
    const linked = schedules.bindWorkerSession(schedule.id, dispatched.workerSessionId);
    if (!linked) throw new Error("schedule disappeared while binding worker");
    data.schedule = linked;
  }
  return { status: 200, data, launch: "worker" };
}

export function createScheduleRunner(
  deps: {
    readonly store: SessionStore;
    readonly schedules?: ScheduleStore | undefined;
    readonly memory?: MemoryStore | undefined;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
    isClosed(): boolean;
    readonly externalProbe?: ScheduleProbeFn | undefined;
    readonly dispatchWorkflow?:
      | ((input: {
          readonly topicId: string;
          readonly presetId: WorkflowPresetId;
          readonly prompt: string;
          readonly args?: Record<string, unknown>;
          readonly triggerSource: "schedule";
          readonly scheduleId: string;
        }) => unknown)
      | undefined;
    readonly spawnScheduledWorkerTurn?:
      | ((workerSessionId: string, taskPrompt: string) => void)
      | undefined;
  },
  config: {
    readonly pollIntervalMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): ScheduleRunner {
  const { store, memory, emitUpdate, isClosed } = deps;
  const schedules = deps.schedules ?? getScheduleStore(store);
  const pollIntervalMs = config.pollIntervalMs ?? 15_000;

  let timer: UnrefTimer | null = null;
  let running = false;
  let stopped = false;

  const runSchedule = async (
    target: string | Schedule,
    options: RunScheduleOptions = {},
  ): Promise<ScheduleRunResult> => {
    const observed = typeof target === "string" ? schedules.getById(target) : target;
    if (!observed) return { status: 404, code: "schedule_not_found" };
    const effectiveSignal = options.signal ?? config.signal;
    const cancelled = () => isClosed() || Boolean(effectiveSignal?.aborted);
    if (cancelled()) return skipped(observed, "cancelled");

    const effectiveProbe = options.externalProbe ?? deps.externalProbe;
    let digests: ScheduleExternalDigests | null | undefined;
    if (options.digestInput === undefined && effectiveProbe) {
      try {
        digests = await effectiveProbe({
          schedule: observed,
          topic: store.getTopic(observed.topicId),
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        });
      } catch (error) {
        if (!cancelled()) {
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
          console.error(
            JSON.stringify({
              type: "schedule_external_probe_error",
              scheduleId: observed.id,
              message,
            }),
          );
        }
      }
      if (cancelled()) return skipped(observed, "cancelled");
    }

    const digestInput =
      options.digestInput ?? buildScheduleDigestInput(store, observed, digests, memory);
    const digestHash = sha256Hex(digestInput);
    const nowMs = options.nowMs ?? Date.now();
    const result = store.transaction(() =>
      commitScheduleRun(store, schedules, observed, digestHash, nowMs),
    );
    if (result.status !== 200 || !result.data.executed) return result;
    const { schedule, attentionItemId } = result.data;
    store.afterCommit(() => {
      if (cancelled()) return;
      emitUpdate("schedule_updated", { topicId: schedule.topicId });
      if (attentionItemId) {
        emitUpdate("attention_updated", {
          topicId: schedule.topicId,
          attentionItemId,
        });
      }
      if (cancelled()) return;
      if (result.launch === "workflow" && schedule.workflowPresetId && deps.dispatchWorkflow) {
        deps.dispatchWorkflow({
          topicId: schedule.topicId,
          presetId: schedule.workflowPresetId,
          prompt: schedule.taskPrompt,
          ...(schedule.workflowArgs ? { args: schedule.workflowArgs } : {}),
          triggerSource: "schedule",
          scheduleId: schedule.id,
        });
      } else if (
        result.launch === "worker" &&
        schedule.workerSessionId &&
        deps.spawnScheduledWorkerTurn
      ) {
        const workerId = schedule.workerSessionId;
        const spawnTurn = deps.spawnScheduledWorkerTurn;
        setImmediate(() => {
          if (!cancelled()) spawnTurn(workerId, schedule.taskPrompt);
        });
      }
    });
    return { status: 200, data: result.data };
  };

  const runDue = async (options: Omit<RunScheduleOptions, "digestInput"> = {}): Promise<void> => {
    const effectiveSignal = options.signal ?? config.signal;
    if (isClosed() || effectiveSignal?.aborted) return;
    const nowMs = options.nowMs ?? Date.now();
    for (const due of schedules.listDue(new Date(nowMs).toISOString())) {
      if (isClosed() || effectiveSignal?.aborted) return;
      await runSchedule(due, { ...options, nowMs });
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped || running || isClosed()) return;
    running = true;
    try {
      await runDue();
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      console.error(JSON.stringify({ type: "schedule_runner_error", message }));
    } finally {
      running = false;
    }
  };

  return Object.freeze({
    start() {
      if (stopped || timer) return;
      timer = startUnrefInterval(() => {
        tick().catch((error: unknown) => {
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
          console.error(JSON.stringify({ type: "schedule_runner_error", message }));
        });
      }, pollIntervalMs);
    },
    stop() {
      stopped = true;
      if (timer) {
        timer.clear();
        timer = null;
      }
    },
    tick,
    runDue,
    runSchedule,
    buildDigestInput(schedule: Schedule, externalDigests?: ScheduleExternalDigests | null): string {
      return buildScheduleDigestInput(store, schedule, externalDigests, memory);
    },
  });
}
