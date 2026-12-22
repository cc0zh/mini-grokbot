import { randomUUID } from "node:crypto";
import type {
  ExecutionJob,
  ExecutionJobEvent,
  MessageAttachmentRef,
  ModelOverride,
  RunPolicy,
  SseEvent,
  Thread,
} from "../../shared/protocol.js";
import type { KernelDb, OrphanRecoveryReport } from "../db.js";
import { type Clock, systemClock } from "../infra/timers.js";
import {
  createDecisionService,
  type DecisionContinuationHandler,
  type DecisionContinueTurnParams,
  type DecisionContinueTurnResult,
  type DecisionLifecycleEvent,
  type DecisionService,
  type ExecuteApprovedToolParams,
} from "./decisions.js";
import {
  createJobRunner,
  type JobHandlerResult,
  type JobRecoveryReport,
  type JobRunner,
} from "./jobs.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "./session.js";
import type {
  DecisionResolveContext,
  DecisionResolveOutcome,
  DecisionResolver,
  ToolCallResult,
} from "./tools.js";

export interface CoreRuntimeTracker {
  readonly listeners: Set<(event: SseEvent) => void>;
  readonly emit: (event: SseEvent) => void;
  readonly registerThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly unregisterThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly abortThreadRuns: (threadId: string, reason: string) => number;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
  readonly abortAll: (reason?: string) => void;
  readonly drain: () => Promise<void>;
}

/**
 * Manages SSE listener fan-out, per-thread abort controllers, and in-flight task draining
 * for the minimal execution kernel.
 */
export function createCoreRuntimeTracker(): CoreRuntimeTracker {
  const listeners = new Set<(event: SseEvent) => void>();
  const activeThreadAborts = new Map<string, Set<AbortController>>();
  const inFlightRuns = new Set<Promise<unknown>>();

  const registerThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId) ?? new Set<AbortController>();
    set.add(controller);
    activeThreadAborts.set(threadId, set);
  };

  const unregisterThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) activeThreadAborts.delete(threadId);
  };

  const abortThreadRuns = (threadId: string, reason: string): number => {
    const set = activeThreadAborts.get(threadId);
    if (!set || set.size === 0) return 0;
    for (const controller of [...set]) controller.abort(new Error(reason));
    return set.size;
  };

  const trackInFlight = <T>(promise: Promise<T>): Promise<T> => {
    inFlightRuns.add(promise);
    void promise.finally(() => inFlightRuns.delete(promise));
    return promise;
  };

  const emit = (event: SseEvent) => {
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // ignore broken listener
      }
    }
  };

  const abortAll = (reason = "server_shutdown") => {
    for (const set of activeThreadAborts.values()) {
      for (const controller of set) controller.abort(new Error(reason));
    }
    activeThreadAborts.clear();
  };

  const drain = async (): Promise<void> => {
    if (inFlightRuns.size > 0) await Promise.allSettled([...inFlightRuns]);
    listeners.clear();
  };

  return {
    listeners,
    emit,
    registerThreadAbort,
    unregisterThreadAbort,
    abortThreadRuns,
    trackInFlight,
    abortAll,
    drain,
  };
}

/**
 * Builds a tracked post-decision turn continuation callback bound to thread abort & in-flight tracking.
 */
export function createTrackedContinueTurn(
  runTurn: (req: CoreRunTurnRequest) => Promise<CoreRunTurnResult>,
  runtime: Pick<
    CoreRuntimeTracker,
    "registerThreadAbort" | "unregisterThreadAbort" | "trackInFlight"
  >,
): (params: DecisionContinueTurnParams) => Promise<DecisionContinueTurnResult | null> {
  return async ({ run, workspacePath, inputText, signal, traceId, parentSpanId }) => {
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) abortController.abort(signal.reason);
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    runtime.registerThreadAbort(run.threadId, abortController);
    try {
      const contRes = await runtime.trackInFlight(
        runTurn({
          threadId: run.threadId,
          workspacePath,
          inputText,
          policy: run.policy,
          signal: abortController.signal,
          takeCheckpoint: true,
          ...(traceId ? { traceId } : {}),
          ...(parentSpanId ? { parentSpanId } : {}),
        }),
      );
      return { run: contRes.run, replyText: contRes.replyText };
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      runtime.unregisterThreadAbort(run.threadId, abortController);
    }
  };
}

export interface KernelRuntimeEngine {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
  resolveDecision(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome>;
  readonly decisionResolvers?: readonly DecisionResolver[];
  executeApprovedTool?(params: ExecuteApprovedToolParams): Promise<ToolCallResult>;
}

export interface CreateKernelRuntimeDeps {
  readonly db: KernelDb;
  readonly clock?: Clock;
  readonly defaultWorkspacePath: string;
  readonly engine: KernelRuntimeEngine;
  readonly tracker?: CoreRuntimeTracker;
  readonly canContinueTurn: boolean;
  readonly continuationHandlers?: readonly DecisionContinuationHandler[];
  readonly onDecisionEvent?: (evt: DecisionLifecycleEvent) => void;
  readonly maxJobConcurrency?: number;
}

export interface KernelRuntimeRecoveryReport {
  readonly orphanRecovery: OrphanRecoveryReport;
  readonly jobRecovery: JobRecoveryReport;
}

export interface KernelRuntime extends CoreRuntimeTracker {
  readonly jobs: JobRunner;
  readonly decisionService: DecisionService;
  readonly recover: (nowMs?: number) => KernelRuntimeRecoveryReport;
  readonly close: () => Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function recordJobTraceEvent(db: KernelDb, evt: ExecutionJobEvent): void {
  const job: ExecutionJob = evt.job;
  const parentSpanId = readOptionalString(job.payload.parentSpanId) ?? null;
  const durationMs = job.finishedAt !== null ? Math.max(0, job.finishedAt - job.createdAt) : null;
  db.trace.record({
    traceId: job.traceId,
    parentSpanId,
    threadId: job.targetThreadId,
    runId: job.runId,
    decisionId: job.decisionId,
    jobId: job.id,
    eventType: evt.type,
    status: job.status,
    ...(durationMs !== null ? { durationMs } : {}),
    ...(job.error ? { errorCode: job.error } : {}),
    summary: {
      kind: job.kind,
      ...(job.parentJobId ? { parentJobId: job.parentJobId } : {}),
      ...(job.idempotencyKey ? { idempotencyKey: job.idempotencyKey } : {}),
      ...(job.error ? { error: job.error } : {}),
    },
    createdAt: job.updatedAt,
  });
}

function mapTurnResultToJobResult(
  turnRes: CoreRunTurnResult,
  outcomeRunKey: "runId" | "continuedRunId",
): JobHandlerResult {
  const decisionId =
    turnRes.outcome.kind === "waiting_decision" ? turnRes.outcome.decisionId : null;
  const error =
    turnRes.outcome.kind === "failed"
      ? turnRes.outcome.error
      : turnRes.outcome.kind === "canceled"
        ? turnRes.outcome.reason
        : null;

  return {
    status: turnRes.outcome.kind,
    runId: turnRes.run.id,
    decisionId,
    outcome: {
      [outcomeRunKey]: turnRes.run.id,
      replyText: turnRes.replyText,
      outcome: turnRes.outcome,
    },
    ...(error !== null ? { error } : {}),
  };
}

/**
 * Consolidates the core kernel runtime: durable `JobRunner` with built-in `"turn"` and
 * `"decision_continue"` handlers, atomic `DecisionService` continuation enqueue, startup
 * crash recovery, and clean shutdown draining.
 */
export function createKernelRuntime(deps: CreateKernelRuntimeDeps): KernelRuntime {
  const clock = deps.clock ?? systemClock;
  const tracker = deps.tracker ?? createCoreRuntimeTracker();
  const { db, engine, defaultWorkspacePath } = deps;

  const resolveThreadWorkspacePath = (thread: Thread): string => {
    const topic = thread.topicId ? db.getTopic(thread.topicId) : null;
    return thread.worktreePath ?? topic?.workspacePath ?? defaultWorkspacePath;
  };

  const runTrackedTurnForJob = async (params: {
    readonly threadId: string;
    readonly workspacePath: string;
    readonly inputText: string;
    readonly runId: string;
    readonly traceId: string;
    readonly parentSpanId?: string;
    readonly policy?: RunPolicy;
    readonly modelOverride?: ModelOverride;
    readonly attachments?: MessageAttachmentRef[];
    readonly takeCheckpoint?: boolean;
    readonly delegationDepth?: number;
    readonly signal: AbortSignal;
  }): Promise<CoreRunTurnResult> => {
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort(params.signal.reason);
    if (params.signal.aborted) {
      abortController.abort(params.signal.reason);
    } else {
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    tracker.registerThreadAbort(params.threadId, abortController);
    try {
      return await tracker.trackInFlight(
        engine.runTurn({
          threadId: params.threadId,
          workspacePath: params.workspacePath,
          inputText: params.inputText,
          runId: params.runId,
          traceId: params.traceId,
          signal: abortController.signal,
          ...(params.parentSpanId ? { parentSpanId: params.parentSpanId } : {}),
          ...(params.policy ? { policy: params.policy } : {}),
          ...(params.modelOverride ? { modelOverride: params.modelOverride } : {}),
          ...(params.attachments ? { attachments: params.attachments } : {}),
          ...(params.takeCheckpoint !== undefined ? { takeCheckpoint: params.takeCheckpoint } : {}),
          ...(params.delegationDepth !== undefined
            ? { delegationDepth: params.delegationDepth }
            : {}),
        }),
      );
    } finally {
      params.signal.removeEventListener("abort", onExternalAbort);
      tracker.unregisterThreadAbort(params.threadId, abortController);
    }
  };

  const jobs = createJobRunner({
    rawDb: db.raw,
    clock,
    ...(deps.maxJobConcurrency !== undefined ? { maxConcurrency: deps.maxJobConcurrency } : {}),
    onJobEvent: (evt) => recordJobTraceEvent(db, evt),
    inspectDecisionStatus: (decisionId) => db.getDecision(decisionId)?.status ?? null,
    onCancelRunning: (job) => {
      if (job.targetThreadId) {
        tracker.abortThreadRuns(job.targetThreadId, "job_canceled");
      }
    },
    onCancelWaitingDecision: (decisionId, job) => {
      const now = clock.nowMs();
      const canceledDecision = db.transitionDecisionStatus({
        id: decisionId,
        expectedStatuses: ["pending"],
        status: "canceled",
        updatedAt: now,
      });
      if (!canceledDecision) return;
      tracker.emit({ type: "decision.upsert", decision: canceledDecision });
      db.trace.record({
        traceId: job.traceId,
        threadId: canceledDecision.threadId,
        runId: canceledDecision.runId,
        decisionId: canceledDecision.id,
        jobId: job.id,
        eventType: "decision.canceled",
        status: "canceled",
        durationMs: Math.max(0, now - canceledDecision.createdAt),
        summary: { ownerKind: canceledDecision.owner.kind, reason: job.error ?? "job_canceled" },
        createdAt: now,
      });
      if (canceledDecision.runId) {
        const updatedRun = db.updateRun(canceledDecision.runId, {
          status: "canceled",
          error: job.error ?? "job_canceled",
          finishedAt: now,
          expectedStatuses: ["waiting_decision"],
        });
        if (updatedRun) {
          tracker.emit({ type: "run.upsert", run: updatedRun });
        }
      }
    },
  });

  jobs.registerHandler("turn", async ({ job, signal, updateBinding }) => {
    const threadId = readOptionalString(job.payload.threadId) ?? job.targetThreadId ?? undefined;
    if (!threadId) {
      return { status: "failed", error: "missing_thread_id" };
    }
    const thread = db.getThread(threadId);
    if (!thread) {
      return { status: "failed", error: "thread_not_found" };
    }
    const workspacePath =
      readOptionalString(job.payload.workspacePath) ?? resolveThreadWorkspacePath(thread);
    const inputText = typeof job.payload.inputText === "string" ? job.payload.inputText : "";
    const runId = readOptionalString(job.payload.runId) ?? `run_${randomUUID().slice(0, 12)}`;
    const parentSpanId = readOptionalString(job.payload.parentSpanId);
    const policy = asRecord(job.payload.policy) as RunPolicy | null;
    const modelOverride = asRecord(job.payload.modelOverride) as ModelOverride | null;
    const takeCheckpoint =
      typeof job.payload.takeCheckpoint === "boolean" ? job.payload.takeCheckpoint : undefined;
    const delegationDepth =
      typeof job.payload.delegationDepth === "number" ? job.payload.delegationDepth : undefined;
    const attachments = Array.isArray(job.payload.attachments)
      ? (job.payload.attachments as MessageAttachmentRef[])
      : undefined;

    updateBinding({ runId });
    const turnRes = await runTrackedTurnForJob({
      threadId,
      workspacePath,
      inputText,
      runId,
      traceId: job.traceId,
      signal,
      ...(parentSpanId ? { parentSpanId } : {}),
      ...(policy ? { policy } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      ...(takeCheckpoint !== undefined ? { takeCheckpoint } : {}),
      ...(delegationDepth !== undefined ? { delegationDepth } : {}),
      ...(attachments ? { attachments } : {}),
    });
    return mapTurnResultToJobResult(turnRes, "runId");
  });

  jobs.registerHandler("decision_continue", async ({ job, signal, updateBinding }) => {
    const threadId = readOptionalString(job.payload.threadId) ?? job.targetThreadId ?? undefined;
    if (!threadId) {
      return { status: "failed", error: "missing_thread_id" };
    }
    const thread = db.getThread(threadId);
    if (!thread) {
      return { status: "failed", error: "thread_not_found" };
    }
    const workspacePath =
      readOptionalString(job.payload.workspacePath) ?? resolveThreadWorkspacePath(thread);
    const inputText = typeof job.payload.inputText === "string" ? job.payload.inputText : "";
    const runId = `run_${randomUUID().slice(0, 12)}`;
    const parentSpanId = readOptionalString(job.payload.parentSpanId);
    const policy = asRecord(job.payload.policy) as RunPolicy | null;

    updateBinding({ runId });
    const turnRes = await runTrackedTurnForJob({
      threadId,
      workspacePath,
      inputText,
      runId,
      traceId: job.traceId,
      signal,
      takeCheckpoint: true,
      ...(parentSpanId ? { parentSpanId } : {}),
      ...(policy ? { policy } : {}),
    });
    return mapTurnResultToJobResult(turnRes, "continuedRunId");
  });

  const decisionService = createDecisionService({
    db,
    clock,
    defaultWorkspacePath,
    emit: tracker.emit,
    resolveDecision: (ctx) => engine.resolveDecision(ctx),
    ...(engine.decisionResolvers ? { decisionResolvers: engine.decisionResolvers } : {}),
    ...(engine.executeApprovedTool
      ? {
          executeApprovedTool: (params) => {
            if (!engine.executeApprovedTool) {
              throw new Error("executeApprovedTool is not available");
            }
            return engine.executeApprovedTool(params);
          },
        }
      : {}),
    ...(deps.continuationHandlers ? { continuationHandlers: deps.continuationHandlers } : {}),
    ...(deps.onDecisionEvent ? { onDecisionEvent: deps.onDecisionEvent } : {}),
    ...(deps.canContinueTurn
      ? {
          enqueueContinuationInTx: ({
            decision,
            run,
            workspacePath,
            inputText,
            answeredBy,
            traceId,
            parentSpanId,
          }) => {
            const submitted = jobs.submit({
              traceId,
              idempotencyKey: `decision_continue:${decision.id}`,
              kind: "decision_continue",
              targetThreadId: run.threadId,
              payload: {
                decisionId: decision.id,
                sourceRunId: run.id,
                threadId: run.threadId,
                workspacePath,
                inputText,
                policy: run.policy,
                ...(answeredBy !== undefined ? { answeredBy } : {}),
                parentSpanId,
              },
              deferSchedule: true,
            });
            return {
              jobId: submitted.job.id,
              afterCommit: async () => {
                jobs.scheduleDrain();
                const settledJob = await jobs.waitForJob(submitted.job.id);
                if (!settledJob) return null;
                const continuedRunId =
                  settledJob.runId ??
                  (typeof settledJob.outcome?.continuedRunId === "string"
                    ? settledJob.outcome.continuedRunId
                    : null);
                const continuedRun = continuedRunId ? db.getRun(continuedRunId) : null;
                const replyText =
                  typeof settledJob.outcome?.replyText === "string"
                    ? settledJob.outcome.replyText
                    : null;
                if (!continuedRun) return null;
                return { run: continuedRun, replyText };
              },
            };
          },
        }
      : {}),
  });

  const recover = (nowMs = clock.nowMs()): KernelRuntimeRecoveryReport => {
    const orphanRecovery = db.recoverOrphanDecisionsAndRuns(nowMs);
    const jobRecovery = jobs.recover(nowMs);
    return { orphanRecovery, jobRecovery };
  };

  const close = async (): Promise<void> => {
    tracker.abortAll("server_shutdown");
    await jobs.close();
    await tracker.drain();
  };

  return {
    ...tracker,
    jobs,
    decisionService,
    recover,
    close,
  };
}
