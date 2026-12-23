import { randomUUID } from "node:crypto";
import { type ExecutionJob, isTerminalExecutionJobStatus } from "../../shared/jobs.js";
import type { RunPolicy, Schedule, ScheduleKind, SseEvent } from "../../shared/protocol.js";
import type { DurableTurns } from "../core/durable-turns.js";
import { type ExecutionTarget, executeTurn } from "../core/execution.js";
import type { KernelDb } from "../db.js";
import { type Clock, systemClock, type UnrefTimer } from "../infra/timers.js";
import { computeWorkspaceTreeSha256, readGitRefRevision } from "../workspace.js";
import { nextCronTimeMs } from "./cron.js";

export interface ScheduleProbeContext {
  readonly workspacePath: string;
  readonly schedule: Schedule;
  readonly config: Readonly<Record<string, unknown>>;
}

export type ScheduleProbeFn = (ctx: ScheduleProbeContext) => Promise<string>;

export const DEFAULT_SCHEDULE_PROBE = "workspace_tree";

const builtinScheduleProbes: Readonly<Record<string, ScheduleProbeFn>> = {
  [DEFAULT_SCHEDULE_PROBE]: async ({ workspacePath }) =>
    await computeWorkspaceTreeSha256(workspacePath),
  git_ref: async ({ workspacePath, config }) =>
    await readGitRefRevision(workspacePath, String(config.ref ?? "HEAD")),
};

const customScheduleProbes = new Map<string, ScheduleProbeFn>();

/**
 * Registers a declarative schedule change probe (configured via pure-data `probeType` + `probeConfig`).
 */
export function registerScheduleProbe(type: string, fn: ScheduleProbeFn): void {
  const key = type.trim();
  if (!key) throw new Error("Schedule probe type must be non-empty.");
  customScheduleProbes.set(key, fn);
}

export function unregisterScheduleProbe(type: string): boolean {
  return customScheduleProbes.delete(type.trim());
}

export function getScheduleProbe(type: string): ScheduleProbeFn | undefined {
  const key = type.trim();
  return customScheduleProbes.get(key) ?? builtinScheduleProbes[key];
}

export function listScheduleProbes(): string[] {
  return [
    ...new Set([...Object.keys(builtinScheduleProbes), ...customScheduleProbes.keys()]),
  ].sort();
}

export type ScheduleTurnExecutor = ExecutionTarget;

export type ScheduleData = Pick<
  KernelDb,
  | "transaction"
  | "afterCommit"
  | "getThread"
  | "getTopic"
  | "upsertThread"
  | "listSchedules"
  | "listDueSchedules"
  | "deleteSchedule"
  | "upsertSchedule"
  | "getSchedule"
  | "activeOccurrence"
  | "bindOccurrence"
>;
export interface ScheduleRunnerOptions {
  readonly db: ScheduleData;
  readonly turns?: DurableTurns;
  readonly trackInFlight?: <T>(promise: Promise<T>) => Promise<T>;
  readonly engine?: ScheduleTurnExecutor;
  readonly clock?: Clock;
  readonly tickIntervalMs?: number;
  readonly probes?: Readonly<Record<string, ScheduleProbeFn>>;
  readonly onEvent?: (event: SseEvent) => void;
}

export interface CreateScheduleInput {
  readonly topicId: string;
  readonly threadId?: string | null;
  readonly title: string;
  readonly prompt: string;
  readonly policy?: RunPolicy;
  readonly kind: ScheduleKind;
  readonly intervalMs?: number | null;
  readonly cronExpr?: string | null;
  readonly timeZone?: string | null;
  readonly nextRunAt?: number;
  readonly enabled?: boolean;
  readonly onlyOnWorkspaceChange?: boolean;
  readonly probeType?: string | null;
  readonly probeConfig?: Record<string, unknown> | null;
}

export interface ScheduleTickResult {
  readonly scheduleId: string;
  readonly triggered: boolean;
  readonly skippedReason?: "workspace_unchanged" | "topic_missing" | "disabled" | "in_flight";
  readonly digest?: string;
}

export class ScheduleManager {
  private readonly clock: Clock;
  private timer: UnrefTimer | null = null;
  private running = false;

  constructor(private readonly opts: ScheduleRunnerOptions) {
    this.clock = opts.clock ?? systemClock;
  }

  private unsubscribe: (() => void) | undefined;
  private closed = false;
  bindCompletions() {
    const turns = this.opts.turns;
    if (!turns || this.unsubscribe) return;
    this.unsubscribe = turns.subscribe((job) => this.complete(job));
    // Crash after settlement but before the module consumed its result.
    for (const s of this.opts.db.listSchedules()) {
      const id = this.opts.db.activeOccurrence(s.id);
      const job = id ? turns.inspect(id) : null;
      if (job) this.complete(job);
    }
  }
  private complete(job: ExecutionJob) {
    const metadata = job.payload.metadata as { scheduleId: string; digest: string; due: number };
    if (!metadata || !isTerminalExecutionJobStatus(job.status)) return;
    const db = this.opts.db;
    db.transaction(() => {
      const s = db.getSchedule(metadata.scheduleId);
      if (!s || db.activeOccurrence(s.id) !== job.id) return;
      const now = job.finishedAt ?? this.clock.nowMs();
      const updated = {
        ...s,
        lastRunAt: now,
        lastWorkspaceDigest: job.status === "completed" ? metadata.digest : s.lastWorkspaceDigest,
        nextRunAt: s.nextRunAt === metadata.due ? this.computeNextRunAt(s, now) : s.nextRunAt,
        enabled:
          s.kind === "once" && job.status === "completed" && s.nextRunAt === metadata.due
            ? false
            : s.enabled,
      };
      db.upsertSchedule(updated);
      db.bindOccurrence(s.id, null);
      db.afterCommit(() => this.opts.onEvent?.({ type: "schedule.upsert", schedule: updated }));
    });
  }
  start(): void {
    this.closed = false;
    this.bindCompletions();
    if (this.timer) return;
    const intervalMs = this.opts.tickIntervalMs ?? 30_000;
    this.timer = this.clock.interval(() => {
      const turn = this.tick();
      void (this.opts.trackInFlight?.(turn) ?? turn).catch((err) => {
        if (!this.closed) console.error("Schedule tick failed", err);
      });
    }, intervalMs);
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) {
      this.timer.clear();
      this.timer = null;
    }
  }

  create(input: CreateScheduleInput): Schedule {
    const now = this.clock.nowMs();
    const intervalMs =
      input.kind === "interval" ? Math.max(1_000, input.intervalMs ?? 60_000) : null;
    const cronExpr = input.kind === "cron" ? String(input.cronExpr ?? "").trim() : null;
    const timeZone = input.timeZone?.trim() || null;
    let nextRunAt: number;
    if (input.kind === "cron") {
      if (!cronExpr) throw new Error("cronExpr is required for cron schedules");
      nextRunAt = input.nextRunAt ?? nextCronTimeMs(cronExpr, now, timeZone ?? undefined);
    } else if (input.kind === "interval") {
      nextRunAt = input.nextRunAt ?? now + (intervalMs ?? 60_000);
    } else {
      nextRunAt = input.nextRunAt ?? now;
    }
    const schedule: Schedule = {
      id: `sch_${randomUUID().slice(0, 10)}`,
      topicId: input.topicId,
      threadId: input.threadId ?? null,
      title: input.title,
      prompt: input.prompt,
      policy: input.policy ?? {},
      kind: input.kind,
      intervalMs,
      cronExpr,
      timeZone,
      nextRunAt,
      enabled: input.enabled ?? true,
      onlyOnWorkspaceChange: input.onlyOnWorkspaceChange ?? false,
      ...(input.probeType ? { probeType: input.probeType.trim() } : {}),
      ...(input.probeConfig ? { probeConfig: input.probeConfig } : {}),
      lastWorkspaceDigest: null,
      lastRunAt: null,
      createdAt: now,
    };
    this.opts.db.upsertSchedule(schedule);
    this.opts.onEvent?.({ type: "schedule.upsert", schedule });
    return schedule;
  }

  update(id: string, patch: Partial<Omit<Schedule, "id" | "createdAt">>): Schedule | null {
    const current = this.opts.db.getSchedule(id);
    if (!current) return null;
    const now = this.clock.nowMs();
    const nextKind = patch.kind ?? current.kind;
    const nextCronExpr =
      nextKind === "cron" ? (patch.cronExpr ?? current.cronExpr ?? "").trim() : null;
    const nextTimeZone =
      patch.timeZone !== undefined ? patch.timeZone?.trim() || null : (current.timeZone ?? null);
    const nextIntervalMs =
      nextKind === "interval"
        ? Math.max(1_000, patch.intervalMs ?? current.intervalMs ?? 60_000)
        : null;
    let nextRunAt = patch.nextRunAt ?? current.nextRunAt;
    if (patch.nextRunAt === undefined) {
      if (
        nextKind === "cron" &&
        (patch.cronExpr !== undefined || patch.timeZone !== undefined || patch.kind === "cron")
      ) {
        if (!nextCronExpr) throw new Error("cronExpr is required for cron schedules");
        nextRunAt = nextCronTimeMs(nextCronExpr, now, nextTimeZone ?? undefined);
      } else if (
        nextKind === "interval" &&
        (patch.intervalMs !== undefined || patch.kind === "interval")
      ) {
        nextRunAt = now + (nextIntervalMs ?? 60_000);
      }
    }
    const next: Schedule = {
      ...current,
      ...patch,
      kind: nextKind,
      cronExpr: nextCronExpr,
      timeZone: nextTimeZone,
      intervalMs: nextIntervalMs,
      nextRunAt,
      id: current.id,
      createdAt: current.createdAt,
    };
    this.opts.db.upsertSchedule(next);
    this.opts.onEvent?.({ type: "schedule.upsert", schedule: next });
    return next;
  }

  delete(id: string): void {
    this.opts.db.deleteSchedule(id);
    this.opts.onEvent?.({ type: "schedule.deleted", scheduleId: id });
  }

  private computeNextRunAt(schedule: Schedule, refNowMs: number): number {
    if (schedule.kind === "interval" && schedule.intervalMs) {
      return refNowMs + schedule.intervalMs;
    }
    if (schedule.kind === "cron" && schedule.cronExpr) {
      return nextCronTimeMs(schedule.cronExpr, refNowMs, schedule.timeZone ?? undefined);
    }
    return schedule.nextRunAt;
  }

  async runNow(
    id: string,
    options?: { dedupeByDigest?: boolean; automatic?: boolean },
  ): Promise<ScheduleTickResult> {
    const schedule = this.opts.db.getSchedule(id);
    if (!schedule) return { scheduleId: id, triggered: false, skippedReason: "disabled" };

    if (this.opts.turns && this.opts.db.activeOccurrence(id))
      return { scheduleId: id, triggered: false, skippedReason: "in_flight" };
    const topic = this.opts.db.getTopic(schedule.topicId);
    if (!topic) return { scheduleId: id, triggered: false, skippedReason: "topic_missing" };

    const probeType = schedule.probeType?.trim() || DEFAULT_SCHEDULE_PROBE;
    const probeFn = this.opts.probes?.[probeType] ?? getScheduleProbe(probeType);
    if (!probeFn) {
      throw new Error(`Unknown schedule probe type: ${probeType}`);
    }
    const digest = await probeFn({
      workspacePath: topic.workspacePath,
      schedule,
      config: schedule.probeConfig ?? {},
    });
    if (this.closed || !this.opts.db.getSchedule(id))
      return { scheduleId: id, triggered: false, skippedReason: "disabled" };
    const shouldDedupe = options?.dedupeByDigest ?? schedule.onlyOnWorkspaceChange === true;
    const now = this.clock.nowMs();

    if (shouldDedupe && schedule.lastWorkspaceDigest && schedule.lastWorkspaceDigest === digest) {
      const nextSchedule: Schedule = {
        ...schedule,
        lastRunAt: now,
        nextRunAt: this.computeNextRunAt(schedule, now),
        enabled: schedule.kind === "once" ? false : schedule.enabled,
      };
      this.opts.db.upsertSchedule(nextSchedule);
      this.opts.onEvent?.({ type: "schedule.upsert", schedule: nextSchedule });
      return {
        scheduleId: id,
        triggered: false,
        skippedReason: "workspace_unchanged",
        digest,
      };
    }

    let threadId = schedule.threadId;
    if (!threadId || !this.opts.db.getThread(threadId)) {
      threadId = `th_sch_${schedule.id}`;
      this.opts.db.upsertThread({
        id: threadId,
        topicId: topic.id,
        title: schedule.title,
        defaultPolicy: schedule.policy,
        createdAt: now,
        updatedAt: now,
      });
    }

    const turns = this.opts.turns;
    if (turns) {
      const db = this.opts.db;
      const jobId = db.transaction(() => {
        const current = db.getSchedule(id);
        if (
          !current ||
          db.activeOccurrence(id) ||
          current.nextRunAt !== schedule.nextRunAt ||
          (options?.automatic && !current.enabled)
        )
          return null;
        const key = options?.automatic
          ? `${id}:${current.nextRunAt}`
          : `${id}:manual:${randomUUID()}`;
        const jobId = turns.submit(
          key,
          {
            threadId,
            workspacePath: topic.workspacePath,
            inputText: current.prompt,
            policy: current.policy,
          },
          { scheduleId: id, digest, due: current.nextRunAt },
        );
        db.upsertSchedule({ ...current, threadId });
        db.bindOccurrence(id, jobId);
        return jobId;
      });
      if (!jobId) return { scheduleId: id, triggered: false, skippedReason: "in_flight" };
      await turns.wait(jobId);
      const result = turns.inspect(jobId);
      if (result) this.complete(result);
      return { scheduleId: id, triggered: true, digest };
    }
    if (!this.opts.engine) throw Error("Missing turn capability");
    const turnRes = await executeTurn(this.opts.engine, {
      threadId,
      workspacePath: topic.workspacePath,
      inputText: schedule.prompt,
      policy: schedule.policy,
    });

    let settledOk: boolean;
    switch (turnRes.outcome.kind) {
      case "completed":
        settledOk = true;
        break;
      case "waiting_decision":
      case "canceled":
      case "failed":
        settledOk = false;
        break;
      default: {
        const _exhaustive: never = turnRes.outcome;
        throw new Error(`Unhandled ExecutionOutcome kind: ${JSON.stringify(_exhaustive)}`);
      }
    }
    const postNow = this.clock.nowMs();
    const updated: Schedule = {
      ...schedule,
      threadId,
      lastWorkspaceDigest: settledOk ? digest : schedule.lastWorkspaceDigest,
      lastRunAt: postNow,
      nextRunAt: this.computeNextRunAt(schedule, postNow),
      enabled: settledOk && schedule.kind === "once" ? false : schedule.enabled,
    };
    this.opts.db.upsertSchedule(updated);
    this.opts.onEvent?.({ type: "schedule.upsert", schedule: updated });

    return { scheduleId: id, triggered: true, digest };
  }

  async tick(): Promise<ScheduleTickResult[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const due = this.opts.db.listDueSchedules(this.clock.nowMs());
      const results: ScheduleTickResult[] = [];
      for (const s of due) {
        results.push(await this.runNow(s.id, { automatic: true }));
      }
      return results;
    } finally {
      this.running = false;
    }
  }
}
