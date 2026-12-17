import { createHash } from "node:crypto";
import type { DeskCreateScheduleBody, DeskRunScheduleResponse } from "../contracts/desk-views.js";
import type { AttentionItemType, Schedule, ScheduleKind, Topic } from "../contracts/domain.js";
import type { DeskUpdateReason } from "../contracts/session-state.js";
import { startUnrefInterval, type UnrefTimer } from "../contracts/timers.js";
import type { WorkflowPresetId } from "../contracts/workflow-schemas.js";
import {
  AttentionPolicy,
  type ScheduleAttentionPayload,
  SchedulePolicy,
} from "../governance/execution-policies.js";
import type { DeskStore } from "../state/desk-store.js";
import { getScheduleStore } from "../state/schedule-store.js";
import type { SessionStore } from "../state/session-store.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../state/workspace-fs.js";
import { dispatchWorker, isTopicFocusLeaseActive } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { dispatchWorkflowOp } from "./workflow-runner.js";

export type ScheduleDigestMap = Readonly<Record<string, string | null | undefined>>;

export interface ScheduleProbeLike {
  probe(input: {
    readonly schedule: Schedule;
    readonly topic: Topic | null;
    readonly signal?: AbortSignal;
  }): Promise<ScheduleDigestMap | null | undefined> | ScheduleDigestMap | null | undefined;
}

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
      workflowLaunch?: {
        topicId: string;
        presetId: WorkflowPresetId;
        prompt: string;
        args?: Record<string, unknown>;
        scheduleId: string;
      };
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
      workflowPresetId?: WorkflowPresetId | null;
      workflowArgs?: Record<string, unknown> | null;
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
  payload?: Partial<ScheduleAttentionPayload>;
}

const sha256Hex = (input: string) => createHash("sha256").update(input).digest("hex");

export const parseRecurringCadence = SchedulePolicy.parseCadence;
export const computeNextRunAt = SchedulePolicy.computeNextRunAt;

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

export function buildScheduleDigestInput(
  store: DeskStore,
  schedule: Schedule,
  externalDigests?: ScheduleDigestMap | null,
): string {
  const { topic, workers, rules, experiences } = store.transaction(() => {
    const t = store.getTopic(schedule.topicId);
    const w = store.listWorkerSessions(schedule.topicId);
    const r = store.memory.listActiveRulesForPrompt(schedule.topicId);
    const exp = store.memory.list({
      scope: "topic",
      topicId: schedule.topicId,
      kind: "experience",
      status: "active",
      limit: 200,
    });
    return { topic: t, workers: w, rules: r, experiences: exp };
  }, "BEGIN");
  const workspaceDigest = computeScheduleWorkspaceDigest(topic?.workspacePath);
  return SchedulePolicy.serializeDigestInput({
    schedule,
    topicTitle: topic?.title ?? "",
    rules: [...rules.globalRules, ...rules.topicRules],
    experiences,
    workers,
    workspaceDigest,
    ...(externalDigests ? { externalDigests } : {}),
  });
}

export async function probeScheduleExternalDigestsSafe(
  externalProbe: ScheduleProbeLike | undefined,
  store: DeskStore,
  schedule: Schedule,
): Promise<ScheduleDigestMap | undefined> {
  if (!externalProbe) return undefined;
  const topic = store.transaction(() => store.getTopic(schedule.topicId), "BEGIN");
  try {
    const probed = await externalProbe.probe({ schedule, topic });
    return probed ?? undefined;
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
    console.error(
      JSON.stringify({
        type: "schedule_external_probe_error",
        scheduleId: schedule.id,
        message,
      }),
    );
    return undefined;
  }
}

export class ScheduleRunner {
  private timer: UnrefTimer | null = null;
  private running = false;
  private closed = false;

  constructor(
    private readonly options: {
      pollIntervalMs: number;
      onTick: () => Promise<void> | void;
    },
  ) {}

  start(): void {
    if (this.closed || this.timer) return;
    this.timer = startUnrefInterval(() => {
      this.tick().catch((error: unknown) => {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
        console.error(JSON.stringify({ type: "schedule_runner_error", message }));
      });
    }, this.options.pollIntervalMs);
  }

  async tick(): Promise<void> {
    if (this.closed || this.running) return;
    this.running = true;
    try {
      await this.options.onTick();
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
      this.timer.clear();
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
  store: SessionStore,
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
      return { ok: true, schedules: getScheduleStore(store).list(command.topicId) };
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
      const schedule = getScheduleStore(store).create({
        ...command,
        ...(nextRunAt !== null ? { nextRunAt } : {}),
      });
      return { ok: true, schedule };
    }
    if (command.action === "delete") {
      const deleted = getScheduleStore(store).delete(command.scheduleId);
      return deleted ? { ok: true, deleted: true } : { ok: false, code: "schedule_not_found" };
    }
    if (command.action === "pause") {
      const updated = getScheduleStore(store).updateStatus(command.scheduleId, "paused");
      return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
    }
    const existing = getScheduleStore(store).getById(command.scheduleId);
    if (!existing) return { ok: false, code: "schedule_not_found" };
    if (existing.status === "completed") {
      return { ok: false, code: "schedule_already_completed" };
    }
    const nowIso = new Date().toISOString();
    const nextRunAt =
      existing.kind === "recurring" && (!existing.nextRunAt || existing.nextRunAt <= nowIso)
        ? computeNextRunAt(existing)
        : existing.nextRunAt;
    const updated = getScheduleStore(store).updateStatus(command.scheduleId, "active", nextRunAt);
    return updated ? { ok: true, schedule: updated } : { ok: false, code: "schedule_not_found" };
  });
}

export function evaluateSchedule(
  store: DeskStore,
  input: EvaluateScheduleInput,
): ScheduleEvaluationResult {
  return store.transaction(() => {
    const schedule = getScheduleStore(store).getById(input.scheduleId);
    if (!schedule) {
      return { executed: false, reason: "schedule_not_found", attentionCreated: false };
    }
    const topic = store.getTopic(schedule.topicId);
    const topicWorkers = store.listWorkerSessions(schedule.topicId);
    const digestHash = sha256Hex(input.digestInput);
    const nowMs = Date.now();
    const focusLeaseExpiresAtMs = store.getTopicFocusLease(schedule.topicId);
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
      getScheduleStore(store).updateStatus(schedule.id, "active", decision.nextRunAt);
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
      getScheduleStore(store).recordRun(schedule.id, runRecord);
      return { executed: true, changed: false, digestHash, attentionCreated: false };
    }

    getScheduleStore(store).recordRun(schedule.id, runRecord);
    return executeScheduleFireInTx({
      store,
      schedule,
      autoDispatch: Boolean(topic?.autoDispatch),
      input,
      dispatchMode: decision.dispatchMode,
      targetWorkerBusy: decision.targetWorkerBusy,
      digestHash,
      activeHumanWorkerIds,
      activeRunThreadIds,
    });
  });
}

function executeScheduleFireInTx(params: {
  store: DeskStore;
  schedule: Schedule;
  autoDispatch: boolean;
  input: EvaluateScheduleInput;
  dispatchMode: "auto_dispatch" | "require_approval" | "attention_only";
  targetWorkerBusy: boolean;
  digestHash: string;
  activeHumanWorkerIds: ReadonlySet<string>;
  activeRunThreadIds: ReadonlySet<string>;
}): ScheduleEvaluationResult {
  const { store, schedule, input, digestHash } = params;
  if (schedule.workflowPresetId && params.dispatchMode === "auto_dispatch") {
    return {
      executed: true,
      changed: true,
      digestHash,
      attentionCreated: false,
      workflowLaunch: {
        topicId: schedule.topicId,
        presetId: schedule.workflowPresetId,
        prompt: schedule.taskPrompt,
        ...(schedule.workflowArgs ? { args: schedule.workflowArgs } : {}),
        scheduleId: schedule.id,
      },
    };
  }
  let dispatchedWorkerSessionId: string | undefined;
  if (params.dispatchMode === "auto_dispatch" && !params.targetWorkerBusy) {
    const existingBound = schedule.workerSessionId
      ? store.getWorkerSession(schedule.workerSessionId)
      : null;
    const reusableBoundWorkerId =
      existingBound &&
      existingBound.sessionKind === "coworker" &&
      existingBound.topicId === schedule.topicId &&
      existingBound.dismissedAt === null
        ? existingBound.id
        : undefined;
    const dispatched = dispatchWorker(
      store,
      {
        topicId: schedule.topicId,
        task: schedule.taskPrompt,
        prompt: schedule.taskPrompt,
        ...(reusableBoundWorkerId ? { workerSessionId: reusableBoundWorkerId } : {}),
        requestedBy: "schedule",
        approvalConfirmed: true,
      },
      {
        activeHumanTurnWorkerIds: params.activeHumanWorkerIds,
        activeRunThreadIds: params.activeRunThreadIds,
      },
    );
    if (dispatched.accepted) {
      dispatchedWorkerSessionId = dispatched.workerSessionId;
      if (!reusableBoundWorkerId) {
        getScheduleStore(store).bindWorkerSession(schedule.id, dispatchedWorkerSessionId);
      }
    }
  }

  const attnPlan = AttentionPolicy.decideMutations({
    kind: "schedule_digest_changed",
    autoDispatch: params.autoDispatch,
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
    ...attnPlan.create,
    topicId: schedule.topicId,
    workerSessionId: dispatchedWorkerSessionId ?? schedule.workerSessionId,
  });
  return {
    executed: true,
    changed: true,
    digestHash,
    attentionCreated: true,
    attentionItemId: item.id,
    ...(dispatchedWorkerSessionId ? { workerSessionId: dispatchedWorkerSessionId } : {}),
  };
}

export function createScheduleOp(
  store: SessionStore,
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
  const fallbackTaskPrompt =
    body.taskPrompt ??
    (body.workflowPresetId ? `定时触发工作流：${body.workflowPresetId}` : "执行定时任务");
  const res = manageSchedule(store, {
    action: "create",
    topicId: body.topicId,
    workerSessionId: body.workerSessionId ?? null,
    kind: body.kind,
    cronExpr: body.cronExpr ?? null,
    runAt: body.runAt ?? null,
    taskPrompt: fallbackTaskPrompt,
    workflowPresetId: body.workflowPresetId ?? null,
    workflowArgs: body.workflowArgs ?? null,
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
  store: SessionStore,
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
  store: SessionStore,
  emitUpdate: ScheduleEmitFn,
  scheduleId: string,
):
  | { status: 200; data: { deleted: true; scheduleId: string } }
  | { status: 404; code: "schedule_not_found" } {
  const existing = store.transaction(() => getScheduleStore(store).getById(scheduleId), "BEGIN");
  if (!existing) return { status: 404, code: "schedule_not_found" };
  const res = manageSchedule(store, { action: "delete", scheduleId });
  if (!res.ok) return { status: 404, code: "schedule_not_found" };
  emitUpdate("schedule_updated", { topicId: existing.topicId });
  return { status: 200, data: { deleted: true, scheduleId } };
}

export function runScheduleNowOp(
  store: DeskStore,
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
    externalDigests?: ScheduleDigestMap | null;
    nowMs?: number;
    onLaunchWorker?: (workerSessionId: string, taskPrompt: string) => void;
    onLaunchWorkflow?: (launch: {
      topicId: string;
      presetId: WorkflowPresetId;
      prompt: string;
      args?: Record<string, unknown>;
      scheduleId: string;
    }) => void;
  } = {},
): { status: 200; data: DeskRunScheduleResponse } | { status: 404; code: "schedule_not_found" } {
  const schedule = store.transaction(() => getScheduleStore(store).getById(scheduleId), "BEGIN");
  if (!schedule) return { status: 404, code: "schedule_not_found" };
  const nowMs = options.nowMs ?? Date.now();
  const digestInput =
    options.digestInput ?? buildScheduleDigestInput(store, schedule, options.externalDigests);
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
  const latest =
    store.transaction(() => getScheduleStore(store).getById(scheduleId), "BEGIN") ?? schedule;
  if (evalRes.executed) {
    emitUpdate("schedule_updated", { topicId: schedule.topicId });
    if (evalRes.attentionCreated) {
      emitUpdate("attention_updated", {
        topicId: schedule.topicId,
        attentionItemId: evalRes.attentionItemId,
      });
    }
    if ("workflowLaunch" in evalRes && evalRes.workflowLaunch) {
      options.onLaunchWorkflow?.(evalRes.workflowLaunch);
    }
    if ("workerSessionId" in evalRes && evalRes.workerSessionId) {
      options.onLaunchWorker?.(evalRes.workerSessionId, schedule.taskPrompt);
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

export function evaluateScheduleWithLease(
  store: DeskStore,
  input: EvaluateScheduleInput,
  nowMs = Date.now(),
):
  | ScheduleEvaluationResult
  | { executed: false; reason: "focus_lease_active"; attentionCreated: false } {
  const schedule = store.transaction(
    () => getScheduleStore(store).getById(input.scheduleId),
    "BEGIN",
  );
  if (schedule && isTopicFocusLeaseActive(store, schedule.topicId, nowMs)) {
    return { executed: false, reason: "focus_lease_active", attentionCreated: false };
  }
  return evaluateSchedule(store, input);
}

export async function runScheduleWithContextOp(
  ctx: DeskRuntimeContext,
  scheduleId: string,
  options?: {
    digestInput?: string | undefined;
    nowMs?: number | undefined;
    externalProbe?: ScheduleProbeLike | undefined;
  },
): Promise<
  { status: 200; data: DeskRunScheduleResponse } | { status: 404; code: "schedule_not_found" }
> {
  let externalDigests: ScheduleDigestMap | undefined;
  if (options?.digestInput === undefined && options?.externalProbe) {
    const schedule = ctx.store.transaction(
      () => getScheduleStore(ctx.store).getById(scheduleId),
      "BEGIN",
    );
    if (!schedule) return { status: 404, code: "schedule_not_found" };
    externalDigests = await probeScheduleExternalDigestsSafe(
      options.externalProbe,
      ctx.store,
      schedule,
    );
  }
  return runScheduleNowOp(
    ctx.store,
    (reason, refs) => ctx.emitUpdate(reason, refs),
    (input, nowMs) => evaluateScheduleWithLease(ctx.store, input, nowMs),
    scheduleId,
    {
      ...(options?.digestInput !== undefined ? { digestInput: options.digestInput } : {}),
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(externalDigests ? { externalDigests } : {}),
      onLaunchWorker: (workerSessionId, taskPrompt) => {
        setImmediate(() =>
          ctx.runGuarded("schedule_worker_dispatch", () =>
            ctx.spawnDelegatedTurn(workerSessionId, taskPrompt, "schedule"),
          ),
        );
      },
      onLaunchWorkflow: (launch) => {
        dispatchWorkflowOp(ctx, {
          topicId: launch.topicId,
          presetId: launch.presetId,
          prompt: launch.prompt,
          ...(launch.args ? { args: launch.args } : {}),
          triggerSource: "schedule",
          scheduleId: launch.scheduleId,
        });
      },
    },
  );
}

export async function runDueSchedulesOp(
  ctx: DeskRuntimeContext,
  options?: { nowMs?: number | undefined; externalProbe?: ScheduleProbeLike | undefined },
): Promise<void> {
  const nowMs = options?.nowMs ?? Date.now();
  const due = ctx.store.transaction(
    () => getScheduleStore(ctx.store).listDue(new Date(nowMs).toISOString()),
    "BEGIN",
  );
  for (const schedule of due) {
    if (ctx.isClosed()) return;
    await runScheduleWithContextOp(ctx, schedule.id, {
      nowMs,
      externalProbe: options?.externalProbe,
    });
  }
}
