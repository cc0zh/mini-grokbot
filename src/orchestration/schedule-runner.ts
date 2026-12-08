import type { DatabaseSync } from "node:sqlite";
import type {
  DeskCreateScheduleBody,
  DeskRunScheduleResponse,
  DeskUpdateReason,
  Schedule,
  ScheduleKind,
} from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import { listActiveExperienceIndexForPrompt, listActiveRulesForPrompt } from "../state/memory.js";
import type { CommandDeskService } from "./command-desk.js";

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

export function createScheduleOp(
  desk: CommandDeskService,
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
  const res = desk.manageSchedule({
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
  desk: CommandDeskService,
  emitUpdate: ScheduleEmitFn,
  scheduleId: string,
  action: "pause" | "resume",
):
  | { status: 200; data: Schedule }
  | { status: 404; code: "schedule_not_found" }
  | { status: 409; code: "schedule_already_completed" } {
  const res = desk.manageSchedule({ action, scheduleId });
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
  desk: CommandDeskService,
  store: CommandDeskStore,
  emitUpdate: ScheduleEmitFn,
  scheduleId: string,
):
  | { status: 200; data: { deleted: true; scheduleId: string } }
  | { status: 404; code: "schedule_not_found" } {
  const existing = store.transaction(() => store.getSchedule(scheduleId), "BEGIN");
  if (!existing) return { status: 404, code: "schedule_not_found" };
  const res = desk.manageSchedule({ action: "delete", scheduleId });
  if (!res.ok) return { status: 404, code: "schedule_not_found" };
  emitUpdate("schedule_updated", { topicId: existing.topicId });
  return { status: 200, data: { deleted: true, scheduleId } };
}

export function runScheduleNowOp(
  db: DatabaseSync,
  store: CommandDeskStore,
  emitUpdate: ScheduleEmitFn,
  evaluateWithLease: (
    input: Parameters<CommandDeskService["evaluateSchedule"]>[0],
    nowMs?: number,
  ) =>
    | ReturnType<CommandDeskService["evaluateSchedule"]>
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
