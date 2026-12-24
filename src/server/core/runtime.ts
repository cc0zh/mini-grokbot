import { randomUUID } from "node:crypto";
import type {
  CoreSseEvent,
  MessageAttachmentRef,
  ModelOverride,
  RunPolicy,
  Thread,
} from "../../shared/core.js";
import type { ExecutionJob, ExecutionJobEvent } from "../../shared/jobs.js";
import type { KernelDb, OrphanRecoveryReport } from "../db.js";
import { type Clock, systemClock } from "../infra/timers.js";
import {
  createDecisionService,
  type DecisionContinuationHandler,
  type DecisionLifecycleEvent,
  type DecisionService,
  type ExecuteApprovedToolParams,
} from "./decisions.js";
import {
  type CreateSpawnTurnOptions,
  createSpawnTurn,
  executeTrackedTurn,
  type SpawnTurnCapability,
} from "./execution.js";
import {
  createJobRunner,
  type JobHandler,
  type JobHandlerFn,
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

export interface CoreRuntimeTracker<TExtraEvent extends { readonly type: string } = never> {
  readonly listeners: Set<(event: CoreSseEvent | TExtraEvent) => void>;
  readonly emit: (event: CoreSseEvent | TExtraEvent) => void;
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
export function createCoreRuntimeTracker<
  TExtraEvent extends { readonly type: string } = never,
>(): CoreRuntimeTracker<TExtraEvent> {
  const listeners = new Set<(event: CoreSseEvent | TExtraEvent) => void>();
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
    const release = () => inFlightRuns.delete(promise);
    void promise.then(release, release);
    return promise;
  };

  const emit = (event: CoreSseEvent | TExtraEvent) => {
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

export interface KernelRuntimeEngine {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
  resolveDecision(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome>;
  readonly decisionResolvers?: readonly DecisionResolver[];
  executeApprovedTool?(params: ExecuteApprovedToolParams): Promise<ToolCallResult>;
}

export interface CreateKernelRuntimeDeps<TExtraEvent extends { readonly type: string } = never> {
  readonly db: KernelDb;
  readonly clock?: Clock;
  readonly defaultWorkspacePath: string;
  readonly engine: KernelRuntimeEngine;
  readonly tracker?: CoreRuntimeTracker<TExtraEvent>;
  readonly canContinueTurn: boolean;
  readonly continuationHandlers?: readonly DecisionContinuationHandler[];
  readonly onDecisionEvent?: (evt: DecisionLifecycleEvent) => void;
  readonly commandHandlers?: Readonly<Record<string, JobHandler>>;
  readonly maxJobConcurrency?: number;
}

export interface KernelRuntimeRecoveryReport {
  readonly orphanRecovery: OrphanRecoveryReport;
  readonly jobRecovery: JobRecoveryReport;
}

export interface KernelRuntime<TExtraEvent extends { readonly type: string } = never>
  extends CoreRuntimeTracker<TExtraEvent> {
  readonly execute: (request: CoreRunTurnRequest) => Promise<CoreRunTurnResult>;
  readonly cancelDecision: (id: string, reason: string) => void;
  readonly cancelThreadPendingDecisions: (threadId: string, reason: string) => number;
  readonly mintSpawnTurn: (
    opts: Omit<CreateSpawnTurnOptions, "getJobs" | "db">,
  ) => SpawnTurnCapability;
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
      executionId: job.executionId,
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
      effectivePolicy: turnRes.run.policy,
      changedFiles: turnRes.changedFiles,
      replyText: turnRes.replyText,
      failureCode: turnRes.failureCode,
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
export function createKernelRuntime<TExtraEvent extends { readonly type: string } = never>(
  deps: CreateKernelRuntimeDeps<TExtraEvent>,
): KernelRuntime<TExtraEvent> {
  const clock = deps.clock ?? systemClock;
  const tracker = deps.tracker ?? createCoreRuntimeTracker<TExtraEvent>();
  const { db, engine, defaultWorkspacePath } = deps;

  const resolveThreadWorkspacePath = (thread: Thread): string => {
    const topic = thread.topicId ? db.getTopic(thread.topicId) : null;
    return thread.worktreePath ?? topic?.workspacePath ?? defaultWorkspacePath;
  };

  const execute = (req: CoreRunTurnRequest) =>
    executeTrackedTurn(tracker, engine, {
      ...req,
      mintSpawnTurn: req.mintSpawnTurn ?? ((opts) => mintSpawnTurn({ badge: "turn", ...opts })),
    });

  const cancelDecision = (decisionId: string, reason: string, job?: ExecutionJob) =>
    db.transaction(() => {
      const now = clock.nowMs();
      const decision = db.transitionDecisionStatus({
        id: decisionId,
        expectedStatuses: ["pending"],
        status: "canceled",
        updatedAt: now,
      });
      if (!decision) return;
      const run = decision.runId
        ? db.updateRun(decision.runId, {
            status: "canceled",
            error: reason,
            finishedAt: now,
            expectedStatuses: ["waiting_decision"],
          })
        : null;
      db.afterCommit(() => {
        tracker.emit({ type: "decision.upsert", decision });
        if (run) tracker.emit({ type: "run.upsert", run });
      });
      const traceId =
        job?.traceId ??
        (decision.runId ? db.trace.findTraceIdByRunId(decision.runId) : null) ??
        readOptionalString(decision.meta?.traceId);
      if (traceId)
        db.trace.record({
          traceId,
          threadId: decision.threadId,
          runId: decision.runId,
          decisionId,
          jobId: job?.id ?? null,
          eventType: "decision.canceled",
          status: "canceled",
          durationMs: Math.max(0, now - decision.createdAt),
          summary: { ownerKind: decision.owner.kind, reason },
          createdAt: now,
        });
      if (!job) jobs.settleWaiting(decisionId, "canceled", reason);
    });

  const cancelThreadPendingDecisions = (threadId: string, reason: string): number => {
    const now = clock.nowMs();
    const pending = db.listPendingDecisions(now).filter((d) => d.threadId === threadId);
    for (const d of pending) cancelDecision(d.id, reason);
    let canceledQueued = 0;
    for (const queued of jobs.list({ status: "queued", targetThreadId: threadId })) {
      if (
        queued.kind === "decision_continue" ||
        queued.continuationOf !== null ||
        Object.hasOwn(deps.commandHandlers ?? {}, queued.kind)
      ) {
        if (jobs.cancel(queued.id, reason)?.status === "canceled") canceledQueued += 1;
      }
    }
    return pending.length + canceledQueued;
  };

  const mintSpawnTurn = (opts: Omit<CreateSpawnTurnOptions, "getJobs" | "db">) =>
    createSpawnTurn({ ...opts, getJobs: () => jobs, db });

  const jobs: JobRunner = createJobRunner({
    rawDb: db.raw,
    clock,
    transaction: db.transaction,
    afterCommit: db.afterCommit,
    ...(deps.maxJobConcurrency !== undefined ? { maxConcurrency: deps.maxJobConcurrency } : {}),
    onJobEvent: (evt) => recordJobTraceEvent(db, evt),
    inspectDecisionStatus: (decisionId) => db.getDecision(decisionId)?.status ?? null,
    onCancelWaitingDecision: (id, job) => cancelDecision(id, job.error ?? "job_canceled", job),
  });

  // Only a committed command can reach an approved tool. Interrupted running
  // effects are not replayed: the external operation may already have succeeded.
  const applyApproval = async (job: ExecutionJob, signal: AbortSignal) => {
    if (!job.payload.approval) return null;
    const id = readOptionalString(job.payload.decisionId);
    const decision = id ? db.getDecision(id) : null;
    const run = decision?.runId ? db.getRun(decision.runId) : null;
    const thread = run ? db.getThread(run.threadId) : null;
    if (
      !decision ||
      decision.status !== "resolved" ||
      decision.resolution?.optionId !== "approve" ||
      decision.meta?.kind !== "tool_approval" ||
      !run ||
      !thread ||
      job.targetThreadId !== thread.id ||
      job.idempotencyKey !== `decision_continue:${id}`
    )
      throw Error("Missing committed tool approval");
    const approval: ExecuteApprovedToolParams = {
      runId: run.id,
      threadId: thread.id,
      workspacePath: resolveThreadWorkspacePath(thread),
      policy: run.policy,
      toolName: String(decision.meta.toolName),
      args: asRecord(decision.meta.args) ?? {},
    };
    if (!engine.executeApprovedTool) throw Error("Approved tool unavailable");
    signal.throwIfAborted();
    const result = await engine.executeApprovedTool({ ...approval, signal });
    const note = readOptionalString(decision.resolution.text);
    return {
      inputText: `Approved tool "${approval.toolName}" executed.\nResult:\n${result.content}${note ? `\nUser note: ${note}` : ""}`,
      applyResult: {
        approved: true,
        toolName: approval.toolName,
        isError: result.isError,
        content: result.content,
      },
    };
  };
  for (const [kind, handler] of Object.entries(deps.commandHandlers ?? {})) {
    if (kind === "turn" || kind === "decision_continue") throw Error(`Reserved command: ${kind}`);
    const baseRun: JobHandlerFn = typeof handler === "function" ? handler : handler.run;
    const wrappedRun: JobHandlerFn = async (ctx) => {
      if (!ctx.job.payload.approval) return baseRun(ctx);
      let pending: ReturnType<typeof applyApproval> | undefined;
      const approvedInput = async () => {
        pending ??= applyApproval(ctx.job, ctx.signal);
        return (await pending)?.inputText;
      };
      const result = await baseRun({ ...ctx, approvedInput });
      const approval = await pending;
      return approval
        ? { ...result, outcome: { ...result.outcome, ...approval.applyResult } }
        : result;
    };
    jobs.registerHandler(
      kind,
      typeof handler === "function"
        ? wrappedRun
        : {
            run: wrappedRun,
            ...(handler.onInterruptedInTx ? { onInterruptedInTx: handler.onInterruptedInTx } : {}),
            ...(handler.onCanceledInTx ? { onCanceledInTx: handler.onCanceledInTx } : {}),
          },
    );
  }
  const parseTurnJob = (job: ExecutionJob) => {
    const threadId = readOptionalString(job.payload.threadId) ?? job.targetThreadId ?? undefined;
    if (!threadId) return { error: "missing_thread_id" as const };
    const thread = db.getThread(threadId);
    if (!thread) return { error: "thread_not_found" as const };
    return {
      threadId,
      workspacePath:
        readOptionalString(job.payload.workspacePath) ?? resolveThreadWorkspacePath(thread),
      inputText: typeof job.payload.inputText === "string" ? job.payload.inputText : "",
      parentSpanId: readOptionalString(job.payload.parentSpanId),
      policy: asRecord(job.payload.policy) as RunPolicy | null,
    };
  };

  const runTurnJob = async (
    job: ExecutionJob,
    signal: AbortSignal,
    updateBinding: (patch: { runId?: string | null }) => void,
    outcomeKey: "runId" | "continuedRunId",
    overrides?: {
      runId?: string | undefined;
      inputText?: string | undefined;
      takeCheckpoint?: boolean | undefined;
      extra?: Record<string, unknown> | undefined;
    },
  ): Promise<JobHandlerResult> => {
    const base = parseTurnJob(job);
    if ("error" in base) return { status: "failed", error: base.error };
    const runId = overrides?.runId ?? `run_${randomUUID().slice(0, 12)}`;
    const takeCheckpoint =
      overrides?.takeCheckpoint ??
      (typeof job.payload.takeCheckpoint === "boolean" ? job.payload.takeCheckpoint : undefined);
    const modelOverride =
      outcomeKey === "runId" ? (asRecord(job.payload.modelOverride) as ModelOverride | null) : null;
    const delegationDepth =
      outcomeKey === "runId" && typeof job.payload.delegationDepth === "number"
        ? job.payload.delegationDepth
        : undefined;
    const attachments =
      outcomeKey === "runId" && Array.isArray(job.payload.attachments)
        ? (job.payload.attachments as MessageAttachmentRef[])
        : undefined;
    updateBinding({ runId });
    const res = mapTurnResultToJobResult(
      await execute({
        threadId: base.threadId,
        workspacePath: base.workspacePath,
        inputText: overrides?.inputText ?? base.inputText,
        runId,
        traceId: job.traceId,
        signal,
        ...(base.parentSpanId ? { parentSpanId: base.parentSpanId } : {}),
        ...(base.policy ? { policy: base.policy } : {}),
        ...(modelOverride ? { modelOverride } : {}),
        ...(takeCheckpoint !== undefined ? { takeCheckpoint } : {}),
        ...(delegationDepth !== undefined ? { delegationDepth } : {}),
        ...(attachments ? { attachments } : {}),
        mintSpawnTurn: (opts) => mintSpawnTurn({ badge: "turn", ...opts }),
      }),
      outcomeKey,
    );
    return overrides?.extra ? { ...res, outcome: { ...res.outcome, ...overrides.extra } } : res;
  };

  jobs.registerHandler("turn", ({ job, signal, updateBinding }) =>
    runTurnJob(job, signal, updateBinding, "runId", {
      runId: readOptionalString(job.payload.runId),
    }),
  );

  jobs.registerHandler("decision_continue", async ({ job, signal, updateBinding }) => {
    const approved = await applyApproval(job, signal);
    if (job.payload.skipTurn === true)
      return { status: "completed", outcome: { applyResult: approved?.applyResult } };
    return runTurnJob(job, signal, updateBinding, "continuedRunId", {
      inputText: approved?.inputText,
      takeCheckpoint: true,
      ...(approved ? { extra: { applyResult: approved.applyResult } } : {}),
    });
  });

  const submitContinuation = (
    decisionId: string,
    kind: string,
    targetThreadId: string | null,
    traceId: string,
    payload: Record<string, unknown>,
  ) => {
    const source = jobs.waitingFor(decisionId);
    const { job } = jobs.submit({
      kind,
      traceId,
      parentJobId: source?.id ?? null,
      continuationOf: source?.id ?? null,
      idempotencyKey: `decision_continue:${decisionId}`,
      targetThreadId,
      deferSchedule: true,
      payload,
    });
    return {
      job,
      wait: async () => {
        jobs.scheduleDrain();
        return await jobs.waitForJob(job.id);
      },
    };
  };

  const decisionService = createDecisionService({
    db,
    clock,
    defaultWorkspacePath,
    emit: tracker.emit,
    resolveDecision: (ctx) => engine.resolveDecision(ctx),
    ...(engine.decisionResolvers ? { decisionResolvers: engine.decisionResolvers } : {}),
    ...(deps.continuationHandlers ? { continuationHandlers: deps.continuationHandlers } : {}),
    ...(deps.onDecisionEvent ? { onDecisionEvent: deps.onDecisionEvent } : {}),
    finishWaitingInTx: jobs.settleWaiting,
    enqueueCommandInTx: ({ decision, command, traceId, parentSpanId, approval }) => {
      if (!Object.hasOwn(deps.commandHandlers ?? {}, command.kind))
        throw Error(`Unknown continuation: ${command.kind}`);
      const sub = submitContinuation(decision.id, command.kind, decision.threadId, traceId, {
        ...command.payload,
        decisionId: decision.id,
        parentSpanId,
        approval: Boolean(approval),
      });
      return async () => (await sub.wait())?.outcome ?? null;
    },
    enqueueContinuationInTx: ({
      decision,
      run,
      workspacePath,
      inputText,
      answeredBy,
      approval,
      traceId,
      parentSpanId,
    }) => {
      if (!deps.canContinueTurn && !approval) return;
      const sub = submitContinuation(decision.id, "decision_continue", run.threadId, traceId, {
        decisionId: decision.id,
        sourceRunId: run.id,
        ...(approval ? { approval: true, skipTurn: !deps.canContinueTurn } : {}),
        threadId: run.threadId,
        workspacePath,
        inputText,
        policy: run.policy,
        ...(answeredBy !== undefined ? { answeredBy } : {}),
        parentSpanId,
      });
      return {
        jobId: sub.job.id,
        wait: async () => {
          const settledJob = await sub.wait();
          if (!settledJob) return null;
          const continuedRunId =
            settledJob.runId ??
            (typeof settledJob.outcome?.continuedRunId === "string"
              ? settledJob.outcome.continuedRunId
              : null);
          const continuedRun = continuedRunId ? db.getRun(continuedRunId) : null;
          const replyText =
            typeof settledJob.outcome?.replyText === "string" ? settledJob.outcome.replyText : null;
          const applyResult = asRecord(settledJob.outcome?.applyResult);
          if (!continuedRun)
            return {
              run: null,
              replyText: null,
              applyResult: applyResult ?? {
                jobId: settledJob.id,
                status: settledJob.status,
                error: settledJob.error,
              },
            };
          return { run: continuedRun, replyText, ...(applyResult ? { applyResult } : {}) };
        },
      };
    },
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
    execute,
    cancelDecision,
    cancelThreadPendingDecisions,
    mintSpawnTurn,
    jobs,
    decisionService,
    recover,
    close,
  };
}
