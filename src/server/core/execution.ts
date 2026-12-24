import type { ExecutionFailureCode, RunPolicy } from "../../shared/core.js";
import type { ExecutionJob } from "../../shared/jobs.js";
import type { KernelDb } from "../db.js";
import { forwardAbortSignals } from "../infra/timers.js";
import type { JobRunner } from "./jobs.js";
import { intersectRunPolicy } from "./policy.js";
import type { CoreRuntimeTracker } from "./runtime.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "./session.js";

export { forwardAbortSignals };
export const MAX_DELEGATION_DEPTH = 2;

export interface TurnExecutor {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
}

// Modules cannot install session hooks, choose run IDs or set their own depth.
export type TurnInput = Pick<
  CoreRunTurnRequest,
  | "threadId"
  | "workspacePath"
  | "inputText"
  | "policy"
  | "signal"
  | "takeCheckpoint"
  | "traceId"
  | "parentSpanId"
>;
export type ExecuteTurn = (input: TurnInput) => Promise<CoreRunTurnResult>;
export type ExecutionTarget = TurnExecutor | ExecuteTurn;

export function executeTurn(target: ExecutionTarget, input: TurnInput) {
  return typeof target === "function" ? target(input) : target.runTurn(input);
}

export async function executeTrackedTurn(
  tracker: Pick<
    CoreRuntimeTracker,
    "registerThreadAbort" | "unregisterThreadAbort" | "trackInFlight"
  >,
  engine: TurnExecutor,
  req: CoreRunTurnRequest,
) {
  const controller = new AbortController();
  const forwarded = forwardAbortSignals(req.signal, controller.signal);
  tracker.registerThreadAbort(req.threadId, controller);
  try {
    return await tracker.trackInFlight(engine.runTurn({ ...req, signal: forwarded.signal }));
  } finally {
    forwarded.release();
    tracker.unregisterThreadAbort(req.threadId, controller);
  }
}

interface SpawnBase {
  readonly threadId: string;
  readonly inputText: string;
  readonly policy?: RunPolicy;
  readonly maxDepth?: number;
}
export interface SpawnScopedRequest extends SpawnBase {
  readonly mode: "scoped";
  readonly workspacePath?: string;
  readonly takeCheckpoint?: boolean;
  readonly signal?: AbortSignal;
  readonly traceId?: string;
  readonly parentRunId?: string;
  readonly parentSpanId?: string;
}
export interface SpawnDurableRequest extends SpawnBase {
  readonly mode: "durable";
  readonly idempotencyKey: string;
  readonly metadata?: Record<string, unknown>;
}
export interface SpawnScopedResult {
  readonly jobId: string;
  readonly executionId: string;
  readonly runId: string | null;
  readonly status: string;
  readonly decisionId: string | null;
  readonly replyText: string | null;
  readonly effectivePolicy: RunPolicy;
  readonly changedFiles: string[];
  readonly failureCode?: ExecutionFailureCode | null;
  readonly error?: string;
}
export interface SpawnDurableResult {
  readonly jobId: string | null;
  readonly deduplicated: boolean;
  readonly effectivePolicy: RunPolicy;
}
export interface SpawnTurnNursery {
  register(controller: AbortController): () => void;
  track<T>(promise: Promise<T>): Promise<T>;
  abortAll(reason?: string): void;
  settleAll(): Promise<void>;
}

export function createTurnNursery(): SpawnTurnNursery {
  const controllers = new Set<AbortController>();
  const tasks = new Set<Promise<unknown>>();
  return {
    register: (c) => {
      controllers.add(c);
      return () => void controllers.delete(c);
    },
    track: (p) => {
      tasks.add(p);
      const done = () => tasks.delete(p);
      void p.then(done, done);
      return p;
    },
    abortAll: (reason = "parent_nursery_closed") => {
      for (const c of [...controllers]) c.abort(new Error(reason));
      controllers.clear();
    },
    settleAll: async () => {
      if (tasks.size > 0) await Promise.allSettled([...tasks]);
    },
  };
}

export function createExecutionScopes(track: <T>(task: Promise<T>) => Promise<T> = (p) => p) {
  const active = new Map<string, AbortController>();
  const tails = new Map<string, Promise<unknown>>();
  let closed = false;
  const cancel = (id: string, reason: string) => active.get(id)?.abort(new Error(reason));
  return {
    cancel,
    close() {
      closed = true;
      for (const id of active.keys()) cancel(id, "shutdown");
    },
    run<T>(id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const prev = tails.get(id) ?? Promise.resolve();
      const exec = async () => {
        if (closed) throw Error("Execution scope closed");
        const controller = new AbortController();
        active.set(id, controller);
        try {
          return await work(controller.signal);
        } finally {
          active.delete(id);
        }
      };
      const task = prev.then(exec, exec);
      const tail = task.catch(() => {});
      tails.set(id, tail);
      void tail.then(() => {
        if (tails.get(id) === tail) tails.delete(id);
      });
      return track(task);
    },
  };
}

export interface SpawnTurnCapability {
  readonly badge: string;
  (req: SpawnScopedRequest): Promise<SpawnScopedResult>;
  (req: SpawnDurableRequest): SpawnDurableResult;
  (req: SpawnScopedRequest | SpawnDurableRequest): Promise<SpawnScopedResult> | SpawnDurableResult;
  inspect(id: string): ExecutionJob | null;
  cancel(id: string): ExecutionJob | null;
  wait(id: string): Promise<void>;
  subscribe(listener: (job: ExecutionJob) => void): () => void;
}

export interface CreateSpawnTurnOptions {
  readonly badge: string;
  readonly getJobs: () => JobRunner;
  readonly db?: Pick<KernelDb, "getThread" | "getTopic">;
  readonly callerPolicy?: RunPolicy;
  readonly scopeThreadId?: string;
  readonly parentRunId?: string;
  readonly parentSpanId?: string;
  readonly traceId?: string;
  readonly parentDepth?: number;
  readonly parentSignal?: AbortSignal;
  readonly nursery?: SpawnTurnNursery;
}

function computeEffectivePolicy(
  callerPolicy: RunPolicy,
  requested: RunPolicy | undefined,
  db: Pick<KernelDb, "getThread" | "getTopic"> | undefined,
  threadId: string,
): RunPolicy {
  let effective = intersectRunPolicy(callerPolicy, requested, { stripOrchestrator: true });
  const thread = db?.getThread(threadId);
  if (thread) {
    const topic = thread.topicId ? db?.getTopic(thread.topicId) : null;
    if (topic?.defaultPolicy) {
      effective = intersectRunPolicy(topic.defaultPolicy, effective, { stripOrchestrator: true });
    }
    effective = intersectRunPolicy(thread.defaultPolicy, effective, { stripOrchestrator: true });
  }
  return { ...effective, orchestrator: false };
}

export function createSpawnTurn(opts: CreateSpawnTurnOptions): SpawnTurnCapability {
  const badge = opts.badge.trim();
  if (!/^[a-z][a-z0-9_-]*$/.test(badge) || badge === "decision_continue") {
    throw Error(`Invalid spawnTurn badge: ${opts.badge}`);
  }
  const callerPolicy = opts.callerPolicy ?? {};
  const parentDepth = opts.parentDepth ?? 0;
  const owns = (job: ExecutionJob | null) =>
    job?.kind === "turn" &&
    job.payload.owner === badge &&
    (!opts.scopeThreadId || opts.scopeThreadId === job.targetThreadId);

  function spawn(req: SpawnScopedRequest): Promise<SpawnScopedResult>;
  function spawn(req: SpawnDurableRequest): SpawnDurableResult;
  function spawn(
    req: SpawnScopedRequest | SpawnDurableRequest,
  ): Promise<SpawnScopedResult> | SpawnDurableResult {
    if (opts.scopeThreadId && req.threadId !== opts.scopeThreadId) {
      throw Error("Thread outside execution scope");
    }
    const cap =
      req.maxDepth !== undefined
        ? Math.min(MAX_DELEGATION_DEPTH, req.maxDepth)
        : MAX_DELEGATION_DEPTH;
    const nextDepth = parentDepth + 1;
    if (nextDepth > cap) throw Error(`Maximum delegation depth (${cap}) exceeded`);
    const effectivePolicy = computeEffectivePolicy(callerPolicy, req.policy, opts.db, req.threadId);
    const parentRunId = (req.mode === "scoped" ? req.parentRunId : undefined) ?? opts.parentRunId;
    const parentSpanId =
      req.mode === "scoped" ? (req.parentSpanId ?? opts.parentSpanId) : opts.parentSpanId;
    const basePayload = {
      threadId: req.threadId,
      inputText: req.inputText,
      policy: effectivePolicy,
      owner: badge,
      delegationDepth: nextDepth,
      ...(parentRunId ? { parentRunId } : {}),
      ...(parentSpanId ? { parentSpanId } : {}),
    };

    if (req.mode === "durable") {
      const result = opts.getJobs().submit({
        kind: "turn",
        idempotencyKey: `${badge}:${req.idempotencyKey}`,
        targetThreadId: req.threadId,
        payload: { ...basePayload, ...(req.metadata ? { metadata: req.metadata } : {}) },
      });
      return {
        jobId: result.deduplicated ? null : result.job.id,
        deduplicated: result.deduplicated,
        effectivePolicy,
      };
    }

    const work = async (): Promise<SpawnScopedResult> => {
      const childController = new AbortController();
      const unregister = opts.nursery?.register(childController);
      const forwarded = forwardAbortSignals(opts.parentSignal, req.signal, childController.signal);
      const traceId = req.traceId ?? opts.traceId;
      try {
        const job = await opts.getJobs().runChild(
          {
            kind: "turn",
            targetThreadId: req.threadId,
            ...(traceId ? { traceId } : {}),
            payload: {
              ...basePayload,
              ...(req.workspacePath ? { workspacePath: req.workspacePath } : {}),
              ...(req.takeCheckpoint !== undefined ? { takeCheckpoint: req.takeCheckpoint } : {}),
            },
          },
          forwarded.signal,
        );
        const outcomeRecord = job.outcome?.outcome as
          | { failureCode?: ExecutionFailureCode | null }
          | undefined;
        const failureCode =
          (job.outcome?.failureCode as ExecutionFailureCode | null | undefined) ??
          outcomeRecord?.failureCode ??
          null;
        return {
          jobId: job.id,
          executionId: job.executionId,
          runId: job.runId,
          status: job.status,
          decisionId: job.decisionId,
          replyText: typeof job.outcome?.replyText === "string" ? job.outcome.replyText : null,
          effectivePolicy:
            (job.outcome?.effectivePolicy as RunPolicy | undefined) ?? effectivePolicy,
          changedFiles: Array.isArray(job.outcome?.changedFiles)
            ? (job.outcome.changedFiles as string[])
            : [],
          failureCode,
          ...(job.error ? { error: job.error } : {}),
        };
      } finally {
        forwarded.release();
        unregister?.();
      }
    };

    const promise = work();
    return opts.nursery ? opts.nursery.track(promise) : promise;
  }

  const ownedJob = (id: string) => {
    const job = opts.getJobs().inspect(id);
    return owns(job) ? job : null;
  };
  const cap = spawn as SpawnTurnCapability;
  Object.defineProperty(cap, "badge", { value: badge, enumerable: true, writable: false });
  cap.inspect = ownedJob;
  cap.cancel = (id) => (ownedJob(id) ? opts.getJobs().cancel(id) : null);
  cap.wait = async (id) => {
    if (ownedJob(id)) await opts.getJobs().waitForJob(id);
  };
  cap.subscribe = (listener) => opts.getJobs().onJobSettled((job) => owns(job) && listener(job));
  return cap;
}
