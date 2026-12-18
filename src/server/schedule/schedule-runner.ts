import { createHash } from "node:crypto";
import type { DeskRunScheduleResponse, Schedule } from "../../shared/schedule-protocol.js";
import { startUnrefInterval, type UnrefTimer } from "../infra/timers.js";
import type { MemoryStore } from "../memory/memory.js";
import { dispatchWorker } from "../session/desk-operations.js";
import type { SessionStore } from "../session/session-store.js";
import { dispatchWorkflowOp } from "../workflow/workflow-runner.js";
import type { WorkflowExecution } from "../workflow/workflow-runner-effects.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../workspace/workspace-fs.js";
import { SchedulePolicy } from "./schedule-digest-policy.js";
import type {
  ScheduleExternalDigests,
  ScheduleExternalProbePort,
} from "./schedule-external-probe.js";
import { getScheduleStore, type ScheduleStore } from "./schedule-store.js";

const sha256Hex = (input: string) => createHash("sha256").update(input).digest("hex");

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

type RunScheduleOptions = {
  readonly digestInput?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly externalProbe?: ScheduleExternalProbePort | undefined;
  readonly signal?: AbortSignal | undefined;
};

type RunResult =
  | { status: 200; data: DeskRunScheduleResponse }
  | { status: 404; code: "schedule_not_found" };

function skipped(schedule: Schedule, reason: string): RunResult {
  return { status: 200, data: { schedule, executed: false, reason, attentionCreated: false } };
}

// A manual run starts with the current row. A poll must still own the exact
// slot it observed, even if a previous probe in the same batch took a while.
export type ScheduleExecutionDeps = WorkflowExecution & {
  readonly schedules?: ScheduleStore | undefined;
  readonly memory?: MemoryStore | undefined;
};

export async function runScheduleWithContextOp(
  ctx: ScheduleExecutionDeps,
  target: string | Schedule,
  options: RunScheduleOptions = {},
): Promise<RunResult> {
  const { store, memory } = ctx;
  const schedules = ctx.schedules ?? getScheduleStore(store);
  const observed = typeof target === "string" ? schedules.getById(target) : target;
  if (!observed) return { status: 404, code: "schedule_not_found" };
  const cancelled = () => ctx.isClosed() || options.signal?.aborted;
  if (cancelled()) return skipped(observed, "cancelled");

  let digests: ScheduleExternalDigests | null | undefined;
  if (options.digestInput === undefined && options.externalProbe) {
    try {
      digests = await options.externalProbe.probe({
        schedule: observed,
        topic: store.getTopic(observed.topicId),
        ...(options.signal && { signal: options.signal }),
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

  // Network and filesystem work never hold the SQLite write lock.
  const digestInput =
    options.digestInput ?? buildScheduleDigestInput(store, observed, digests, memory);
  const digestHash = sha256Hex(digestInput);
  const nowMs = options.nowMs ?? Date.now();
  const result = store.transaction(() => commitRun(store, schedules, observed, digestHash, nowMs));
  if (result.status !== 200 || !result.data.executed) return result;
  const { schedule, attentionItemId } = result.data;
  store.afterCommit(() => {
    if (cancelled()) return;
    ctx.emitUpdate("schedule_updated", { topicId: schedule.topicId });
    if (attentionItemId)
      ctx.emitUpdate("attention_updated", { topicId: schedule.topicId, attentionItemId });
    if (cancelled()) return;
    if (result.launch === "workflow" && schedule.workflowPresetId) {
      dispatchWorkflowOp(ctx, {
        topicId: schedule.topicId,
        presetId: schedule.workflowPresetId,
        prompt: schedule.taskPrompt,
        ...(schedule.workflowArgs ? { args: schedule.workflowArgs } : {}),
        triggerSource: "schedule",
        scheduleId: schedule.id,
      });
    } else if (result.launch === "worker" && schedule.workerSessionId) {
      const workerId = schedule.workerSessionId;
      setImmediate(() => {
        if (!cancelled())
          ctx.runGuarded("schedule_worker_dispatch", () =>
            ctx.spawnDelegatedTurn(workerId, schedule.taskPrompt, "schedule"),
          );
      });
    }
  });
  return { status: 200, data: result.data };
}

function commitRun(
  store: SessionStore,
  schedules: ScheduleStore,
  observed: Schedule,
  digestHash: string,
  nowMs: number,
): RunResult & { launch?: "worker" | "workflow" } {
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
    return { status: 200, data: { ...data, attentionCreated: true, attentionItemId: item.id } };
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

export async function runDueSchedulesOp(
  ctx: ScheduleExecutionDeps,
  options: Omit<RunScheduleOptions, "digestInput"> = {},
): Promise<void> {
  if (ctx.isClosed() || options.signal?.aborted) return;
  const nowMs = options.nowMs ?? Date.now();
  const schedules = ctx.schedules ?? getScheduleStore(ctx.store);
  for (const due of schedules.listDue(new Date(nowMs).toISOString())) {
    if (ctx.isClosed() || options.signal?.aborted) return;
    await runScheduleWithContextOp(ctx, due, { ...options, nowMs });
  }
}
