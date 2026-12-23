import type {
  DecisionCard,
  DecisionRecord,
  DecisionResolution,
  Run,
  RunPolicy,
  SseEvent,
  Thread,
} from "../../shared/protocol.js";
import type { KernelDb } from "../db.js";
import { type Clock, createKeyedAsyncMutex, systemClock } from "../infra/timers.js";
import type {
  DecisionResolveContext,
  DecisionResolveOutcome,
  DecisionResolver,
  ToolCallResult,
} from "./tools.js";
import { createSpanId, createTraceId, type ExecutionTraceRecorder } from "./trace.js";

export interface DecisionContinuationClaimContext {
  readonly decision: DecisionRecord;
  readonly run: Run | null;
  readonly outcome: DecisionResolveOutcome;
  readonly answeredBy?: string;
  readonly now: number;
}

export interface ContinuationCommand {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
}
export interface DecisionContinuationClaim {
  readonly command?: () => ContinuationCommand | null;
  readonly claimed: true;
  readonly prepareInTx?: () => void;
  readonly afterCommit?: () =>
    | Promise<Record<string, unknown> | void>
    | Record<string, unknown>
    | void;
}

export interface DecisionContinuationHandler {
  claim(ctx: DecisionContinuationClaimContext): DecisionContinuationClaim | null;
}

export interface DecisionLifecycleEvent {
  readonly type: "decision.resolved" | "decision.canceled" | "decision.expired";
  readonly decision: DecisionRecord;
  readonly runId: string | null;
}

export interface ExecuteApprovedToolParams {
  readonly threadId: string;
  readonly runId: string;
  readonly workspacePath: string;
  readonly policy: RunPolicy;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface DecisionEnqueueContinuationParams {
  readonly decision: DecisionRecord;
  readonly run: Run;
  readonly thread: Thread | null;
  readonly workspacePath: string;
  readonly inputText: string;
  readonly answeredBy?: string;
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly approval?: boolean;
  readonly now: number;
}

export interface DecisionEnqueuedContinuation {
  readonly jobId?: string;
  readonly afterCommit?: () =>
    | Promise<DecisionContinueTurnResult | null>
    | DecisionContinueTurnResult
    | null;
}

export interface DecisionContinueTurnParams {
  readonly decision: DecisionRecord;
  readonly run: Run;
  readonly thread: Thread;
  readonly workspacePath: string;
  readonly inputText: string;
  readonly answeredBy?: string;
  readonly signal?: AbortSignal;
  readonly traceId?: string;
  readonly parentSpanId?: string;
}

export interface DecisionContinueTurnResult {
  readonly applyResult?: Record<string, unknown>;
  readonly run: Run | null;
  readonly replyText: string | null;
}

export interface DecisionServiceDeps {
  readonly db: KernelDb;
  readonly clock?: Clock;
  readonly trace?: ExecutionTraceRecorder;
  readonly defaultWorkspacePath?: string;
  readonly emit?: (event: SseEvent) => void;
  readonly resolveDecision: (ctx: DecisionResolveContext) => Promise<DecisionResolveOutcome>;
  readonly decisionResolvers?: readonly DecisionResolver[];
  readonly executeApprovedTool?: (params: ExecuteApprovedToolParams) => Promise<ToolCallResult>;
  readonly continuationHandlers?: readonly DecisionContinuationHandler[];
  readonly enqueueCommandInTx?: (params: {
    decision: DecisionRecord;
    command: ContinuationCommand;
    traceId: string;
    parentSpanId: string;
    approval?: boolean;
  }) => () => Promise<Record<string, unknown> | null>;
  readonly finishWaitingInTx?: (decisionId: string, status: "completed" | "canceled") => void;
  readonly enqueueContinuationInTx?: (
    params: DecisionEnqueueContinuationParams,
  ) => DecisionEnqueuedContinuation | void;
  readonly continueTurn?: (
    params: DecisionContinueTurnParams,
  ) => Promise<DecisionContinueTurnResult | null>;
  readonly onDecisionEvent?: (evt: DecisionLifecycleEvent) => void;
}

export interface SettleDecisionRequest {
  readonly decisionId: string;
  readonly optionId?: string;
  readonly text?: string;
  readonly answeredBy?: string;
  readonly signal?: AbortSignal;
}

export interface SettleDecisionByRunRequest {
  readonly runId: string;
  readonly optionId?: string;
  readonly text?: string;
  readonly answeredBy?: string;
  readonly signal?: AbortSignal;
}

export type SettleDecisionResult =
  | {
      readonly ok: true;
      readonly decision: DecisionRecord;
      readonly run: Run | null;
      readonly applyResult: Record<string, unknown> | null;
      readonly continuedRun: Run | null;
      readonly replyText: string | null;
      readonly continuationResult?: Record<string, unknown> | null;
    }
  | {
      readonly ok: false;
      readonly status: 404 | 409;
      readonly error: string;
      readonly conflicts?: string[];
    };

export interface DecisionService {
  settle(req: SettleDecisionRequest): Promise<SettleDecisionResult>;
  settleByRunId(req: SettleDecisionByRunRequest): Promise<SettleDecisionResult>;
}

export function cancelPendingDecision(
  db: KernelDb,
  id: string,
  reason: string,
  now: number,
  emit?: (event: SseEvent) => void,
) {
  return db.transaction(() => {
    const decision = db.transitionDecisionStatus({
      id,
      expectedStatuses: ["pending"],
      status: "canceled",
      updatedAt: now,
    });
    if (!decision) return null;
    const run = decision.runId
      ? db.updateRun(decision.runId, {
          status: "canceled",
          error: reason,
          finishedAt: now,
          expectedStatuses: ["waiting_decision"],
        })
      : null;
    db.afterCommit(() => {
      emit?.({ type: "decision.upsert", decision });
      if (run) emit?.({ type: "run.upsert", run });
    });
    return decision;
  });
}
class DecisionAlreadySettledError extends Error {
  constructor() {
    super("decision_already_resolved");
    this.name = "DecisionAlreadySettledError";
  }
}

function decisionRecordToCard(record: DecisionRecord): DecisionCard {
  return {
    id: record.id,
    title: record.title,
    blocks: record.blocks,
    options: record.options,
    ...(record.allowFreeText !== undefined ? { allowFreeText: record.allowFreeText } : {}),
    status: record.status,
    ...(record.resolution ? { resolution: record.resolution } : {}),
    ...(record.meta ? { meta: record.meta } : {}),
  };
}

/**
 * Business-agnostic single authority for settling universal decisions.
 * Enforces keyed serialization, expiration CAS, atomic SQLite transaction
 * transitions across decision + run + continuation state, and post-commit hooks.
 */
export function createDecisionService(deps: DecisionServiceDeps): DecisionService {
  const clock = deps.clock ?? systemClock;
  const trace = deps.trace ?? deps.db.trace;
  const mutex = createKeyedAsyncMutex();

  const resolveTraceId = (decision: DecisionRecord, runId: string | null): string => {
    const metaTraceId = decision.meta?.traceId;
    if (typeof metaTraceId === "string" && metaTraceId.trim()) {
      return metaTraceId.trim();
    }
    if (runId) {
      const fromRun = trace.findTraceIdByRunId(runId);
      if (fromRun) return fromRun;
    }
    return createTraceId();
  };

  const resolveParentSpanId = (decision: DecisionRecord): string | null => {
    const raw = decision.meta?.parentSpanId;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  };

  const resolveThreadWorkspacePath = (thread: Thread): string => {
    const topic = thread.topicId ? deps.db.getTopic(thread.topicId) : null;
    return thread.worktreePath ?? topic?.workspacePath ?? deps.defaultWorkspacePath ?? "";
  };

  const dispatchDecisionResolver = async (
    ctx: DecisionResolveContext,
  ): Promise<DecisionResolveOutcome> => {
    for (const resolver of deps.decisionResolvers ?? []) {
      if (resolver.canResolve(ctx.decision.meta)) {
        return await resolver.resolve(ctx);
      }
    }
    return await deps.resolveDecision(ctx);
  };

  const settleLocked = async (params: {
    readonly record: DecisionRecord;
    readonly run: Run | null;
    readonly optionId?: string;
    readonly text?: string;
    readonly answeredBy?: string;
    readonly signal?: AbortSignal;
  }): Promise<SettleDecisionResult> => {
    const { record, run, optionId, text, answeredBy, signal } = params;
    const now = clock.nowMs();

    if (record.status === "pending" && record.expiresAt !== null && record.expiresAt <= now) {
      const expired = deps.db.transaction(() => {
        const result = deps.db.transitionDecisionStatus({
          id: record.id,
          expectedStatuses: ["pending"],
          status: "expired",
          updatedAt: now,
        });
        if (result) {
          deps.finishWaitingInTx?.(record.id, "canceled");
          if (run) {
            const updated = deps.db.updateRun(run.id, {
              status: "canceled",
              expectedStatuses: ["waiting_decision"],
              error: "decision_expired",
              finishedAt: now,
            });
            if (updated)
              deps.db.afterCommit(() => deps.emit?.({ type: "run.upsert", run: updated }));
          }
        }
        return result;
      });
      if (expired) {
        deps.emit?.({ type: "decision.upsert", decision: expired });
        trace.record({
          traceId: resolveTraceId(expired, expired.runId),
          parentSpanId: resolveParentSpanId(expired),
          threadId: expired.threadId,
          runId: expired.runId,
          decisionId: expired.id,
          eventType: "decision.expired",
          status: "expired",
          durationMs: Math.max(0, now - expired.createdAt),
          summary: { ownerKind: expired.owner.kind },
          createdAt: now,
        });
        deps.onDecisionEvent?.({
          type: "decision.expired",
          decision: expired,
          runId: expired.runId,
        });
        return { ok: false, status: 409, error: "decision_expired" };
      }
      const latest = deps.db.getDecision(record.id);
      if (latest?.status === "expired") {
        return { ok: false, status: 409, error: "decision_expired" };
      }
      return { ok: false, status: 409, error: "decision_already_resolved" };
    }

    if (record.status !== "pending") {
      return { ok: false, status: 409, error: "decision_already_resolved" };
    }
    if (run && run.status !== "waiting_decision") {
      return { ok: false, status: 409, error: "decision_already_resolved" };
    }

    const card: DecisionCard = run?.decision ?? decisionRecordToCard(record);
    const threadId = run?.threadId ?? record.threadId;
    const thread = threadId ? deps.db.getThread(threadId) : null;
    const executeApprovedToolFn = deps.executeApprovedTool;
    const executeApprovedTool =
      run && thread && executeApprovedToolFn
        ? (toolParams: { toolName: string; args: Record<string, unknown> }) =>
            executeApprovedToolFn({
              threadId: run.threadId,
              runId: run.id,
              workspacePath: resolveThreadWorkspacePath(thread),
              policy: run.policy,
              toolName: toolParams.toolName,
              args: toolParams.args,
              ...(signal ? { signal } : {}),
            })
        : undefined;

    const outcome = await dispatchDecisionResolver({
      run,
      decisionRecord: record,
      decision: card,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(answeredBy !== undefined ? { answeredBy } : {}),
      now,
      ...(deps.enqueueCommandInTx && executeApprovedTool ? { deferApproval: true } : {}),
      ...(executeApprovedTool ? { executeApprovedTool } : {}),
    });

    if (outcome.kind === "conflict") {
      return {
        ok: false,
        status: outcome.status,
        error: outcome.error,
        conflicts: outcome.conflicts,
      };
    }

    const resolution: DecisionResolution = {
      ...(optionId ? { optionId } : {}),
      ...(text ? { text } : {}),
      ...(answeredBy ? { answeredBy } : {}),
      resolvedAt: now,
    };
    const updatedMeta: Record<string, unknown> | undefined = answeredBy
      ? { ...(record.meta ?? {}), answeredBy }
      : record.meta;

    let claim: DecisionContinuationClaim | null = null;
    for (const handler of deps.continuationHandlers ?? []) {
      const candidate = handler.claim({
        decision: record,
        run,
        outcome,
        ...(answeredBy !== undefined ? { answeredBy } : {}),
        now,
      });
      if (candidate?.claimed) {
        claim = candidate;
        break;
      }
    }

    const approval = outcome.kind === "continue_turn" && outcome.approvedTool;
    const decisionTraceId = resolveTraceId(record, run?.id ?? record.runId);
    const decisionParentSpanId = resolveParentSpanId(record);
    const decisionSpanId = createSpanId();

    let committed: {
      readonly decision: DecisionRecord;
      readonly run: Run | null;
      readonly enqueuedContinuation: DecisionEnqueuedContinuation | null;
      readonly awaitCommand: (() => Promise<Record<string, unknown> | null>) | undefined;
    };
    try {
      committed = deps.db.transaction(() => {
        const updatedDecision = deps.db.transitionDecisionStatus({
          id: record.id,
          expectedStatuses: ["pending"],
          status: outcome.decisionStatus,
          resolution,
          ...(updatedMeta !== undefined ? { meta: updatedMeta } : {}),
          updatedAt: now,
        });
        if (!updatedDecision) {
          throw new DecisionAlreadySettledError();
        }

        let updatedRun: Run | null = null;
        if (run) {
          updatedRun = deps.db.updateRun(run.id, {
            status: "completed",
            decisionId: updatedDecision.id,
            finishedAt: now,
            expectedStatuses: ["waiting_decision"],
          });
          if (!updatedRun) {
            throw new DecisionAlreadySettledError();
          }
        }

        const recordSettledTrace = () => {
          const isCanceled = updatedDecision.status === "canceled";
          trace.record({
            traceId: decisionTraceId,
            spanId: decisionSpanId,
            parentSpanId: decisionParentSpanId,
            threadId: updatedDecision.threadId,
            runId: updatedDecision.runId,
            decisionId: updatedDecision.id,
            eventType: isCanceled ? "decision.canceled" : "decision.resolved",
            status: updatedDecision.status,
            durationMs: Math.max(0, now - updatedDecision.createdAt),
            summary: {
              ownerKind: updatedDecision.owner.kind,
              ...(optionId ? { optionId } : {}),
              ...(answeredBy ? { answeredBy } : {}),
            },
            createdAt: now,
          });
        };

        let enqueuedContinuation: DecisionEnqueuedContinuation | null = null;
        let awaitCommand: (() => Promise<Record<string, unknown> | null>) | undefined;
        recordSettledTrace();
        if (claim) {
          claim.prepareInTx?.();
          const command = claim.command?.();
          if (command && deps.enqueueCommandInTx)
            awaitCommand = deps.enqueueCommandInTx({
              decision: updatedDecision,
              command,
              traceId: decisionTraceId,
              parentSpanId: decisionSpanId,
              ...(approval ? { approval } : {}),
            });
          else if (approval) throw new Error("Missing durable continuation for approval");
        } else {
          if (outcome.kind === "continue_turn" && run && deps.enqueueContinuationInTx) {
            const workspacePath = thread
              ? resolveThreadWorkspacePath(thread)
              : (deps.defaultWorkspacePath ?? "");
            enqueuedContinuation =
              deps.enqueueContinuationInTx({
                decision: updatedDecision,
                run: updatedRun ?? run,
                thread,
                workspacePath,
                inputText: outcome.inputText,
                ...(approval ? { approval } : {}),
                ...(answeredBy !== undefined ? { answeredBy } : {}),
                traceId: decisionTraceId,
                parentSpanId: decisionSpanId,
                now,
              }) ?? null;
          }
        }

        if (!awaitCommand && !enqueuedContinuation)
          deps.finishWaitingInTx?.(
            record.id,
            updatedDecision.status === "canceled" ? "canceled" : "completed",
          );
        return { decision: updatedDecision, run: updatedRun, enqueuedContinuation, awaitCommand };
      });
    } catch (err) {
      if (err instanceof DecisionAlreadySettledError) {
        return { ok: false, status: 409, error: "decision_already_resolved" };
      }
      throw err;
    }

    deps.emit?.({ type: "decision.upsert", decision: committed.decision });
    if (committed.run) {
      deps.emit?.({ type: "run.upsert", run: committed.run });
    }
    const isCanceled = committed.decision.status === "canceled";
    deps.onDecisionEvent?.({
      type: isCanceled ? "decision.canceled" : "decision.resolved",
      decision: committed.decision,
      runId: committed.decision.runId,
    });

    let continuedRun: Run | null = null;
    let replyText: string | null = null;
    let continuationResult: Record<string, unknown> | null = null;

    if (committed.awaitCommand) {
      continuationResult = await committed.awaitCommand();
    } else if (claim) {
      const afterRes = await claim.afterCommit?.();
      if (afterRes && typeof afterRes === "object") {
        continuationResult = afterRes;
      }
    } else if (committed.enqueuedContinuation?.afterCommit) {
      const contRes = await committed.enqueuedContinuation.afterCommit();
      if (contRes) {
        if (contRes.applyResult) continuationResult = contRes.applyResult;
        continuedRun = contRes.run;
        replyText = contRes.replyText;
      }
    } else if (
      outcome.kind === "continue_turn" &&
      run &&
      !deps.enqueueContinuationInTx &&
      deps.continueTurn
    ) {
      const targetThread = deps.db.getThread(run.threadId);
      if (targetThread) {
        const contRes = await deps.continueTurn({
          decision: committed.decision,
          run: committed.run ?? run,
          thread: targetThread,
          workspacePath: resolveThreadWorkspacePath(targetThread),
          inputText: outcome.inputText,
          ...(answeredBy !== undefined ? { answeredBy } : {}),
          ...(signal ? { signal } : {}),
          traceId: decisionTraceId,
          parentSpanId: decisionSpanId,
        });
        if (contRes) {
          continuedRun = contRes.run;
          replyText = contRes.replyText;
        }
      }
    }

    return {
      ok: true,
      decision: committed.decision,
      run: committed.run,
      applyResult: outcome.applyResult ?? null,
      continuedRun,
      replyText,
      ...(continuationResult ? { continuationResult } : {}),
    };
  };

  return {
    async settle(req) {
      const initial = deps.db.getDecision(req.decisionId);
      if (!initial) {
        return { ok: false, status: 404, error: "decision_not_found" };
      }
      const lockKey = initial.runId ?? initial.id;
      return mutex.withLock(lockKey, async () => {
        const record = deps.db.getDecision(req.decisionId);
        if (!record) {
          return { ok: false, status: 404, error: "decision_not_found" };
        }
        const run = record.runId ? deps.db.getRun(record.runId) : null;
        return settleLocked({
          record,
          run,
          ...(req.optionId !== undefined ? { optionId: req.optionId } : {}),
          ...(req.text !== undefined ? { text: req.text } : {}),
          ...(req.answeredBy !== undefined ? { answeredBy: req.answeredBy } : {}),
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        });
      });
    },

    async settleByRunId(req) {
      return mutex.withLock(req.runId, async () => {
        const run = deps.db.getRun(req.runId);
        if (!run?.decision) {
          return { ok: false, status: 404, error: "decision_not_found" };
        }
        const existingRecord = deps.db.getDecision(run.decision.id);
        if (!existingRecord) {
          return { ok: false, status: 404, error: "decision_not_found" };
        }
        return settleLocked({
          record: existingRecord,
          run,
          ...(req.optionId !== undefined ? { optionId: req.optionId } : {}),
          ...(req.text !== undefined ? { text: req.text } : {}),
          ...(req.answeredBy !== undefined ? { answeredBy: req.answeredBy } : {}),
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        });
      });
    },
  };
}
