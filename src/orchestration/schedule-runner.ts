import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AttentionItemType,
  DeskCreateScheduleBody,
  DeskRunScheduleResponse,
  DeskUpdateReason,
  Schedule,
  ScheduleKind,
} from "../contracts/index.js";
import { AttentionPolicy, SchedulePolicy } from "../governance/execution-policies.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import { listActiveExperienceIndexForPrompt, listActiveRulesForPrompt } from "../state/memory.js";
import { getTopicFocusLease } from "../state/runtime-state.js";
import { dispatchWorker } from "./desk-actions.js";

export type ScheduleEvaluationResult =
  | {
      executed: false;
      reason:
        | "schedule_not_found"
        | "schedule_not_active"
        | "worker_human_busy"
        | "focus_lease_active";
      attentionCreated: false;
    }
  | {
      executed: true;
      changed: false;
      digestHash: string;
      attentionCreated: false;
    }
  | {
      executed: true;
      changed: true;
      digestHash: string;
      attentionCreated: false;
      workerSessionId?: string;
    }
  | {
      executed: true;
      changed: true;
      digestHash: string;
      attentionCreated: true;
      attentionItemId: string;
      workerSessionId?: string;
    };

export type ManageScheduleCommand =
  | {
      action: "create";
      topicId: string;
      workerSessionId?: string | null;
      kind: ScheduleKind;
      cronExpr?: string | null;
      runAt?: string | null;
      taskPrompt: string;
      nextRunAt?: string | null;
    }
  | { action: "pause"; scheduleId: string }
  | { action: "resume"; scheduleId: string }
  | { action: "delete"; scheduleId: string }
  | { action: "list"; topicId?: string };

export interface EvaluateScheduleInput {
  scheduleId: string;
  digestInput: string;
  wakeupType?: AttentionItemType;
  nextRunAt?: string | null;
  payload?: Record<string, unknown>;
}

const sha256Hex = (input: string) => createHash("sha256").update(input).digest("hex");

const EVERY_PATTERN = /^every:(\d+)(s|m|h)$/i;
const DAILY_PATTERN = /^daily:(\d{1,2}):(\d{2})$/i;
const CRON_DAILY_PATTERN = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

export function parseRecurringCadence(
  cronExpr: string,
):
  | { type: "interval"; intervalMs: number }
  | { type: "daily"; hour: number; minute: number }
  | null {
  const trimmed = cronExpr.trim();
  const everyMatch = EVERY_PATTERN.exec(trimmed);
  if (everyMatch) {
    const count = Number.parseInt(everyMatch[1] ?? "0", 10);
    const unit = (everyMatch[2] ?? "").toLowerCase();
    if (!Number.isFinite(count) || count < 1) return null;
    if (unit === "s" && count <= 86_400) return { type: "interval", intervalMs: count * 1_000 };
    if (unit === "m" && count <= 1_440) return { type: "interval", intervalMs: count * 60_000 };
    if (unit === "h" && count <= 168) return { type: "interval", intervalMs: count * 3_600_000 };
    return null;
  }

  const dailyMatch = DAILY_PATTERN.exec(trimmed);
  if (dailyMatch) {
    const hour = Number.parseInt(dailyMatch[1] ?? "-1", 10);
    const minute = Number.parseInt(dailyMatch[2] ?? "-1", 10);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { type: "daily", hour, minute };
    }
    return null;
  }

  const cronMatch = CRON_DAILY_PATTERN.exec(trimmed);
  if (cronMatch) {
    const minute = Number.parseInt(cronMatch[1] ?? "-1", 10);
    const hour = Number.parseInt(cronMatch[2] ?? "-1", 10);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { type: "daily", hour, minute };
    }
  }
  return null;
}

export function computeNextRunAt(
  input: {
    kind: ScheduleKind;
    cronExpr?: string | null | undefined;
    runAt?: string | null | undefined;
  },
  fromMs = Date.now(),
): string | null {
  if (input.kind === "once") {
    if (!input.runAt) return null;
    const ms = Date.parse(input.runAt);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  if (!input.cronExpr) return null;
  const parsed = parseRecurringCadence(input.cronExpr);
  if (!parsed) return null;
  if (parsed.type === "interval") {
    return new Date(fromMs + parsed.intervalMs).toISOString();
  }
  const candidate = new Date(fromMs);
  candidate.setSeconds(0, 0);
  candidate.setHours(parsed.hour, parsed.minute, 0, 0);
  if (candidate.getTime() <= fromMs) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

export function buildScheduleDigestInput(
  db: DatabaseSync,
  store: CommandDeskStore,
  schedule: Schedule,
): string {
  return store.transaction(() => {
    const topic = store.getTopic(schedule.topicId);
    const workers = store.listWorkerSessions(schedule.topicId);
    const rules = listActiveRulesForPrompt(db, schedule.topicId);
    const experiences = listActiveExperienceIndexForPrompt(db, schedule.topicId, 8);
    return JSON.stringify({
      topicId: schedule.topicId,
      topicTitle: topic?.title ?? "",
      memoryRuleSummaries: [...rules.globalRules, ...rules.topicRules].map((r) => r.summary),
      memoryExperienceSummaries: experiences.map((item) => item.summary),
      taskPrompt: schedule.taskPrompt,
      workerReceipts: workers
        .filter((w) => w.lastReceipt !== null)
        .map((w) => ({ id: w.id, state: w.workerState, receipt: w.lastReceipt?.summary ?? null })),
    });
  }, "BEGIN");
}

export class ScheduleRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private closed = false;

  constructor(
    private readonly options: {
      pollIntervalMs: number;
      onTick: () => void;
    },
  ) {}

  start(): void {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.pollIntervalMs).unref();
  }

  tick(): void {
    if (this.closed || this.running) return;
    this.running = true;
    try {
      this.options.onTick();
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      console.error(JSON.stringify({ type: "schedule_runner_error", message }));
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export type ScheduleEmitFn = (
  reason: DeskUpdateReason,
  refs: {
    topicId?: string | null;
    attentionItemId?: string | null;
  },
) => void;

export function manageSchedule(
  store: CommandDeskStore,
  command: ManageScheduleCommand,
):
  | { ok: true; schedule?: Schedule; schedules?: Schedule[]; deleted?: boolean }
  | {
      ok: false;
      code:
        | "schedule_not_found"
        | "topic_not_found"
        | "cross_topic_denied"
        | "schedule_already_completed";
    } {
  return store.transaction(() => {
    if (command.action === "list") {
      return { ok: true, schedules: store.listSchedules(command.topicId) };
    }
    if (command.action === "create") {
      const topic = store.getTopic(command.topicId);
      if (!topic) return { ok: false, code: "topic_not_found" };
      if (command.workerSessionId) {
        const worker = store.getWorkerSession(command.workerSessionId);
        if (!worker || worker.topicId !== command.topicId) {
          return { ok: false, code: "cross_topic_denied" };
        }
      }
      const nextRunAt = command.nextRunAt ?? computeNextRunAt(command);
      const schedule = store.createSchedule({
        ...command,
        ...(nextRunAt !== null ? { nextRunAt } : {}),
      });
      return { ok: true, schedule };
    }
    if (command.action === "delete") {
      const deleted = store.deleteSchedule(command.scheduleId);
      return deleted ? { ok: true, deleted: true } : { ok: false, code: "schedule_not_found" };
    }
    if (command.action === "pause") {
      const updated = store.updateScheduleStatus(command.scheduleId, "paused");
      return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
    }
    const existing = store.getSchedule(command.scheduleId);
    if (!existing) return { ok: false, code: "schedule_not_found" };
    if (existing.status === "completed") {
      return { ok: false, code: "schedule_already_completed" };
    }
    const nowIso = new Date().toISOString();
    const nextRunAt =
      existing.kind === "recurring" && (!existing.nextRunAt || existing.nextRunAt <= nowIso)
        ? computeNextRunAt(existing)
        : existing.nextRunAt;
    const updated = store.updateScheduleStatus(command.scheduleId, "active", nextRunAt);
    return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
  });
}

export function evaluateSchedule(
  db: DatabaseSync,
  store: CommandDeskStore,
  input: EvaluateScheduleInput,
): ScheduleEvaluationResult {
  return store.transaction(() => {
    const schedule = store.getSchedule(input.scheduleId);
    if (!schedule) {
      return { executed: false, reason: "schedule_not_found", attentionCreated: false };
    }
    const topic = store.getTopic(schedule.topicId);
    const topicWorkers = store.listWorkerSessions(schedule.topicId);
    const digestHash = sha256Hex(input.digestInput);
    const nowMs = Date.now();
    const focusLeaseExpiresAtMs = getTopicFocusLease(db, schedule.topicId);
    const activeHumanWorkerIds = store.listActiveHumanWorkerIds();
    const activeRunThreadIds = store.listActiveRunThreadIds();

    const decision = SchedulePolicy.evaluateTick({
      schedule,
      topic: topic ? { id: topic.id, autoDispatch: topic.autoDispatch } : null,
      topicWorkers,
      digestHash,
      nowMs,
      focusLeaseExpiresAtMs,
      activeHumanTurnWorkerIds: activeHumanWorkerIds,
      activeRunThreadIds,
      ...(input.wakeupType ? { wakeupType: input.wakeupType } : {}),
    });

    if (decision.action === "skip") {
      return { executed: false, reason: decision.reason, attentionCreated: false };
    }
    if (decision.action === "backoff") {
      store.updateScheduleStatus(schedule.id, "active", decision.nextRunAt);
      return { executed: false, reason: decision.reason, attentionCreated: false };
    }

    const ranAt = new Date(nowMs).toISOString();
    const runRecord = {
      digestHash,
      ranAt,
      markCompleted: decision.markCompleted,
      ...(input.nextRunAt !== undefined
        ? { nextRunAt: input.nextRunAt }
        : decision.nextRunAt !== null
          ? { nextRunAt: decision.nextRunAt }
          : {}),
    };
    if (decision.action === "noop") {
      store.recordScheduleRun(schedule.id, runRecord);
      return { executed: true, changed: false, digestHash, attentionCreated: false };
    }

    store.recordScheduleRun(schedule.id, runRecord);
    let dispatchedWorkerSessionId: string | undefined;
    if (decision.dispatchMode === "auto_dispatch" && !decision.targetWorkerBusy) {
      const dispatched = dispatchWorker(
        db,
        store,
        {
          topicId: schedule.topicId,
          task: schedule.taskPrompt,
          prompt: schedule.taskPrompt,
          ...(schedule.workerSessionId ? { workerSessionId: schedule.workerSessionId } : {}),
          requestedBy: "schedule",
          approvalConfirmed: true,
        },
        { activeHumanTurnWorkerIds: activeHumanWorkerIds, activeRunThreadIds },
      );
      if (dispatched.accepted) dispatchedWorkerSessionId = dispatched.workerSessionId;
    }

    const attnPlan = AttentionPolicy.decideMutations({
      kind: "schedule_digest_changed",
      autoDispatch: Boolean(topic?.autoDispatch),
      ...(input.wakeupType ? { wakeupType: input.wakeupType } : {}),
      payload: {
        scheduleId: schedule.id,
        digestHash,
        taskPrompt: schedule.taskPrompt,
        prompt: schedule.taskPrompt,
        task: schedule.taskPrompt,
        ...(dispatchedWorkerSessionId ? { pendingCompletion: true } : {}),
        ...input.payload,
      },
    });
    if (!attnPlan.create) {
      return {
        executed: true,
        changed: true,
        digestHash,
        attentionCreated: false,
        ...(dispatchedWorkerSessionId ? { workerSessionId: dispatchedWorkerSessionId } : {}),
      };
    }
    const item = store.createAttentionItem({
      type: attnPlan.create.type,
      topicId: schedule.topicId,
      workerSessionId: dispatchedWorkerSessionId ?? schedule.workerSessionId,
      payload: attnPlan.create.payload,
    });
    return {
      executed: true,
      changed: true,
      digestHash,
      attentionCreated: true,
      attentionItemId: item.id,
      ...(dispatchedWorkerSessionId ? { workerSessionId: dispatchedWorkerSessionId } : {}),
    };
  });
}

export function createScheduleOp(
  store: CommandDeskStore,
  emitUpdate: ScheduleEmitFn,
  body: DeskCreateScheduleBody,
):
  | { status: 201; data: Schedule }
  | { status: 404; code: "topic_not_found" }
  | { status: 409; code: "invalid_schedule_cadence" | "cross_topic_denied" } {
  const nextRunAt = computeNextRunAt(body);
  if (!nextRunAt) {
    return { status: 409, code: "invalid_schedule_cadence" };
  }
  const res = manageSchedule(store, {
    action: "create",
    topicId: body.topicId,
    workerSessionId: body.workerSessionId ?? null,
    kind: body.kind,
    cronExpr: body.cronExpr ?? null,
    runAt: body.runAt ?? null,
    taskPrompt: body.taskPrompt,
    nextRunAt,
  });
  if (!res.ok) {
    return res.code === "cross_topic_denied"
      ? { status: 409, code: "cross_topic_denied" }
      : { status: 404, code: "topic_not_found" };
  }
  if (!res.schedule) {
    return { status: 404, code: "topic_not_found" };
  }
  emitUpdate("schedule_updated", { topicId: res.schedule.topicId });
  return { status: 201, data: res.schedule };
}

export function updateScheduleOp(
  store: CommandDeskStore,
  emitUpdate: ScheduleEmitFn,
  scheduleId: string,
  action: "pause" | "resume",
):
  | { status: 200; data: Schedule }
  | { status: 404; code: "schedule_not_found" }
  | { status: 409; code: "schedule_already_completed" } {
  const res = manageSchedule(store, { action, scheduleId });
  if (!res.ok) {
    return res.code === "schedule_already_completed"
      ? { status: 409, code: "schedule_already_completed" }
      : { status: 404, code: "schedule_not_found" };
  }
  if (!res.schedule) {
    return { status: 404, code: "schedule_not_found" };
  }
  emitUpdate("schedule_updated", { topicId: res.schedule.topicId });
  return { status: 200, data: res.schedule };
}

export function deleteScheduleOp(
  store: CommandDeskStore,
  emitUpdate: ScheduleEmitFn,
  scheduleId: string,
):
  | { status: 200; data: { deleted: true; scheduleId: string } }
  | { status: 404; code: "schedule_not_found" } {
  const existing = store.transaction(() => store.getSchedule(scheduleId), "BEGIN");
  if (!existing) return { status: 404, code: "schedule_not_found" };
  const res = manageSchedule(store, { action: "delete", scheduleId });
  if (!res.ok) return { status: 404, code: "schedule_not_found" };
  emitUpdate("schedule_updated", { topicId: existing.topicId });
  return { status: 200, data: { deleted: true, scheduleId } };
}

export function runScheduleNowOp(
  db: DatabaseSync,
  store: CommandDeskStore,
  emitUpdate: ScheduleEmitFn,
  evaluateWithLease: (
    input: EvaluateScheduleInput,
    nowMs?: number,
  ) =>
    | ScheduleEvaluationResult
    | { executed: false; reason: "focus_lease_active"; attentionCreated: false },
  scheduleId: string,
  options: {
    digestInput?: string;
    nowMs?: number;
    onLaunchWorker?: (workerSessionId: string, taskPrompt: string) => void;
  } = {},
): { status: 200; data: DeskRunScheduleResponse } | { status: 404; code: "schedule_not_found" } {
  const schedule = store.transaction(() => store.getSchedule(scheduleId), "BEGIN");
  if (!schedule) return { status: 404, code: "schedule_not_found" };
  const nowMs = options.nowMs ?? Date.now();
  const digestInput = options.digestInput ?? buildScheduleDigestInput(db, store, schedule);
  const nextRunAt = schedule.kind === "once" ? null : computeNextRunAt(schedule, nowMs);
  const evalRes = evaluateWithLease(
    {
      scheduleId,
      digestInput,
      nextRunAt,
      payload: { taskPrompt: schedule.taskPrompt, kind: schedule.kind },
    },
    nowMs,
  );
  const latest = store.transaction(() => store.getSchedule(scheduleId), "BEGIN") ?? schedule;
  if (evalRes.executed) {
    emitUpdate("schedule_updated", { topicId: schedule.topicId });
    if (evalRes.attentionCreated) {
      emitUpdate("attention_updated", {
        topicId: schedule.topicId,
        attentionItemId: evalRes.attentionItemId,
      });
      if ("workerSessionId" in evalRes && evalRes.workerSessionId) {
        options.onLaunchWorker?.(evalRes.workerSessionId, schedule.taskPrompt);
      }
    }
  }
  return {
    status: 200,
    data: {
      schedule: latest,
      executed: evalRes.executed,
      ...(evalRes.executed ? { changed: evalRes.changed } : { reason: evalRes.reason }),
      attentionCreated: evalRes.attentionCreated,
      ...(evalRes.executed && evalRes.attentionCreated
        ? { attentionItemId: evalRes.attentionItemId }
        : {}),
    },
  };
}
