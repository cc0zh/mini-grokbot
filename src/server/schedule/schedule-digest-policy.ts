import type { AttentionItemType } from "../../shared/attention-protocol.js";
import type { ScheduleKind, ScheduleStatus } from "../../shared/schedule-protocol.js";
import type { WorkerState } from "../../shared/session-protocol.js";
export interface ScheduleDigestPolicyInput {
  readonly schedule: {
    readonly topicId: string;
    readonly workerSessionId: string | null;
    readonly taskPrompt: string;
    readonly workflowPresetId?: string | null | undefined;
    readonly workflowArgs?: Record<string, unknown> | null | undefined;
    readonly nextRunAt?: string | null | undefined;
    readonly updatedAt: string;
  };
  readonly topicTitle: string;
  readonly rules: ReadonlyArray<{
    readonly source: string;
    readonly summary: string;
  }>;
  readonly experiences: ReadonlyArray<{
    readonly source: string;
    readonly summary: string;
  }>;
  readonly workers: ReadonlyArray<{
    readonly id: string;
    readonly workerState: WorkerState;
    readonly lastReceipt: { readonly summary: string } | null;
  }>;
  readonly workspaceDigest?: string | null | undefined;
  readonly externalDigests?: Readonly<Record<string, string | null | undefined>> | null | undefined;
}

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function normalizeExternalDigests(
  raw: Readonly<Record<string, string | null | undefined>> | null | undefined,
): ReadonlyArray<readonly [string, string]> | undefined {
  if (!raw) return undefined;
  const validRawEntries: Array<readonly [rawKey: string, trimmedKey: string, trimmedVal: string]> =
    [];
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawVal !== "string") continue;
    const trimmedKey = rawKey.trim();
    const trimmedVal = rawVal.trim();
    if (trimmedKey.length === 0 || trimmedVal.length === 0) continue;
    validRawEntries.push([rawKey, trimmedKey, trimmedVal]);
  }
  if (validRawEntries.length === 0) return undefined;
  validRawEntries.sort((a, b) => compareUtf16CodeUnits(a[0], b[0]));
  const converged = new Map<string, string>();
  for (const [, trimmedKey, trimmedVal] of validRawEntries) {
    converged.set(trimmedKey, trimmedVal);
  }
  return [...converged.entries()].sort((a, b) => compareUtf16CodeUnits(a[0], b[0]));
}

/**
 * Builds deterministic digest input for schedule dedupe while excluding
 * self-produced patrol receipts and agent-inferred memories.
 */
export function serializeScheduleDigestInput(input: ScheduleDigestPolicyInput): string {
  const externalDigests = normalizeExternalDigests(input.externalDigests);
  return JSON.stringify({
    topicId: input.schedule.topicId,
    topicTitle: input.topicTitle,
    memoryRuleSummaries: input.rules.filter((r) => r.source === "owner").map((r) => r.summary),
    memoryExperienceSummaries: input.experiences
      .filter((item) => item.source === "owner")
      .map((item) => item.summary),
    taskPrompt: input.schedule.taskPrompt,
    ...(input.workspaceDigest ? { workspaceDigest: input.workspaceDigest } : {}),
    ...(externalDigests ? { externalDigests } : {}),
    ...(input.schedule.workflowPresetId
      ? {
          workflowPresetId: input.schedule.workflowPresetId,
          workflowArgs: input.schedule.workflowArgs,
          scheduledSlot: input.schedule.nextRunAt ?? input.schedule.updatedAt,
        }
      : {}),
    workerReceipts: input.workers
      .filter((w) => w.lastReceipt !== null && w.id !== input.schedule.workerSessionId)
      .map((w) => ({
        id: w.id,
        state: w.workerState,
        receipt: w.lastReceipt?.summary ?? null,
      })),
  });
}

/* -------------------------------------------------------------------------- */
/* 4. SchedulePolicy                                                          */
/* -------------------------------------------------------------------------- */

const EVERY_PATTERN = /^every:(\d+)(s|m|h)$/i;
const DAILY_PATTERN = /^daily:(\d{1,2}):(\d{2})$/i;
const CRON_DAILY_PATTERN = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;
const DEFAULT_FOCUS_LEASE_BACKOFF_MS = 30_000;

type ScheduleCadence =
  | { type: "interval"; intervalMs: number }
  | { type: "daily"; hour: number; minute: number };

const INTERVAL_UNIT_LIMITS: Readonly<Record<string, { ms: number; max: number }>> = {
  s: { ms: 1_000, max: 86_400 },
  m: { ms: 60_000, max: 1_440 },
  h: { ms: 3_600_000, max: 168 },
};

function parseIntervalCadence(trimmed: string): ScheduleCadence | null {
  const match = EVERY_PATTERN.exec(trimmed);
  if (!match) return null;
  const count = Number.parseInt(match[1] ?? "0", 10);
  const spec = INTERVAL_UNIT_LIMITS[(match[2] ?? "").toLowerCase()];
  if (!spec || !Number.isFinite(count) || count < 1 || count > spec.max) return null;
  return { type: "interval", intervalMs: count * spec.ms };
}

function parseDailyHourMinute(
  hourRaw: string | undefined,
  minRaw: string | undefined,
): ScheduleCadence | null {
  const hour = Number.parseInt(hourRaw ?? "-1", 10);
  const minute = Number.parseInt(minRaw ?? "-1", 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { type: "daily", hour, minute };
}

function parseCadence(cronExpr: string): ScheduleCadence | null {
  const trimmed = cronExpr.trim();
  const interval = parseIntervalCadence(trimmed);
  if (interval) return interval;
  const dailyMatch = DAILY_PATTERN.exec(trimmed);
  if (dailyMatch) return parseDailyHourMinute(dailyMatch[1], dailyMatch[2]);
  const cronMatch = CRON_DAILY_PATTERN.exec(trimmed);
  return cronMatch ? parseDailyHourMinute(cronMatch[2], cronMatch[1]) : null;
}

function computeNextRunAt(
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
  const parsed = parseCadence(input.cronExpr);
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

function isFocusLeaseActive(
  focusLeaseExpiresAtMs: number | null | undefined,
  nowMs = Date.now(),
): boolean {
  return (
    focusLeaseExpiresAtMs !== null &&
    focusLeaseExpiresAtMs !== undefined &&
    nowMs < focusLeaseExpiresAtMs
  );
}

type ScheduleDecision =
  | { action: "skip"; reason: "schedule_not_active" | "worker_human_busy" }
  | { action: "backoff"; reason: "focus_lease_active"; nextRunAt: string }
  | {
      action: "noop";
      digestHash: string;
      markCompleted: boolean;
      nextRunAt: string | null;
    }
  | {
      action: "fire";
      digestHash: string;
      markCompleted: boolean;
      nextRunAt: string | null;
      dispatchMode: "auto_dispatch" | "require_approval" | "attention_only";
      attentionType: AttentionItemType | null;
      targetWorkerBusy: boolean;
    };

function isWorkerHumanPreempted(
  worker: { id: string; workerState: WorkerState },
  activeHumanTurnWorkerIds?: ReadonlySet<string>,
): boolean {
  return Boolean(activeHumanTurnWorkerIds?.has(worker.id));
}

function resolveScheduleDispatchMode(
  autoDispatch: boolean,
  wakeupType?: AttentionItemType,
): {
  dispatchMode: "auto_dispatch" | "require_approval" | "attention_only";
  attentionType: AttentionItemType | null;
} {
  if (wakeupType && wakeupType !== "READY_FOR_REVIEW") {
    return { dispatchMode: "attention_only", attentionType: wakeupType };
  }
  if (autoDispatch) {
    return { dispatchMode: "auto_dispatch", attentionType: null };
  }
  return {
    dispatchMode: "require_approval",
    attentionType: "APPROVAL_DISPATCH",
  };
}

function evaluateScheduleTick(input: {
  schedule: {
    id: string;
    topicId: string;
    workerSessionId: string | null;
    kind: ScheduleKind;
    cronExpr?: string | null | undefined;
    runAt?: string | null | undefined;
    status: ScheduleStatus;
    lastDigestHash: string | null;
  };
  topic: { id: string; autoDispatch: boolean } | null;
  topicWorkers: readonly { id: string; workerState: WorkerState }[];
  digestHash: string;
  nowMs?: number;
  focusLeaseExpiresAtMs?: number | null | undefined;
  focusLeaseBackoffMs?: number;
  activeHumanTurnWorkerIds?: ReadonlySet<string> | undefined;
  activeRunThreadIds?: ReadonlySet<string> | undefined;
  wakeupType?: AttentionItemType | undefined;
}): ScheduleDecision {
  const nowMs = input.nowMs ?? Date.now();
  const { schedule } = input;
  if (schedule.status !== "active") {
    return { action: "skip", reason: "schedule_not_active" };
  }
  if (isFocusLeaseActive(input.focusLeaseExpiresAtMs, nowMs)) {
    const leaseFloor = input.focusLeaseExpiresAtMs ?? nowMs;
    const backoffAt = Math.max(
      leaseFloor,
      nowMs + (input.focusLeaseBackoffMs ?? DEFAULT_FOCUS_LEASE_BACKOFF_MS),
    );
    return {
      action: "backoff",
      reason: "focus_lease_active",
      nextRunAt: new Date(backoffAt).toISOString(),
    };
  }
  const relevantWorkers = schedule.workerSessionId
    ? input.topicWorkers.filter((w) => w.id === schedule.workerSessionId)
    : input.topicWorkers;
  if (relevantWorkers.some((w) => isWorkerHumanPreempted(w, input.activeHumanTurnWorkerIds))) {
    return { action: "skip", reason: "worker_human_busy" };
  }

  const nextRunAt = computeNextRunAt(schedule, nowMs);
  const markCompleted = schedule.kind === "once";
  if (schedule.lastDigestHash === input.digestHash) {
    return {
      action: "noop",
      digestHash: input.digestHash,
      markCompleted,
      nextRunAt,
    };
  }

  const { dispatchMode, attentionType } = resolveScheduleDispatchMode(
    Boolean(input.topic?.autoDispatch),
    input.wakeupType,
  );
  const targetWorkerBusy = schedule.workerSessionId
    ? Boolean(input.activeRunThreadIds?.has(schedule.workerSessionId)) ||
      relevantWorkers.some((w) => w.workerState === "running")
    : false;

  return {
    action: "fire",
    digestHash: input.digestHash,
    markCompleted,
    nextRunAt,
    dispatchMode,
    attentionType,
    targetWorkerBusy,
  };
}

export const SchedulePolicy = Object.freeze({
  parseCadence,
  computeNextRunAt,
  isFocusLeaseActive,
  resolveDispatchMode: resolveScheduleDispatchMode,
  evaluateTick: evaluateScheduleTick,
  serializeDigestInput: serializeScheduleDigestInput,
});
