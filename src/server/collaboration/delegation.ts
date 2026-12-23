import { randomUUID } from "node:crypto";
import type {
  DecisionBlock,
  DecisionCard,
  DecisionOption,
  ExecutionOutcome,
  RunPolicy,
  SseEvent,
  Thread,
} from "../../shared/protocol.js";
import { type ExecutionTarget, executeTurn } from "../core/execution.js";
import { intersectRunPolicy } from "../core/policy.js";
import { createSpanId, createTraceId } from "../core/trace.js";
import type { KernelDb } from "../db.js";
import { resolveExecArgv } from "../infra/exec-argv.js";
import { captureProcess } from "../infra/process.js";
import { type Clock, systemClock } from "../infra/timers.js";
import {
  applySnapshotToWorkspace,
  createIsolatedWorktree,
  createSnapshot,
  deleteGitRefsByPrefix,
  destroyIsolatedWorktree,
  diffRefs,
  snapshotIsolatedWorktree,
} from "../workspace.js";

export type CollaborationData = Pick<
  KernelDb,
  "clock" | "getThread" | "upsertThread" | "updateThreadRefs"
> & { trace: Pick<KernelDb["trace"], "record"> };
export type DelegationTurnExecutor = ExecutionTarget;

export interface DelegateTaskInput {
  readonly db: CollaborationData;
  readonly engine: DelegationTurnExecutor;
  readonly parentThread: Thread;
  readonly parentPolicy?: RunPolicy;
  readonly workspacePath: string;
  readonly title: string;
  readonly prompt: string;
  readonly policy?: RunPolicy;
  readonly isolated?: boolean;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: SseEvent) => void;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly parentRunId?: string;
}

export interface DelegateTaskResult {
  readonly thread: Thread;
  readonly replyText: string | null;
  readonly status: string;
  readonly decisionId: string | null;
  readonly outcome: ExecutionOutcome;
  readonly changedFiles: string[];
  readonly diff: string;
  readonly stats: { files: number; insertions: number; deletions: number };
  readonly snapshotRef: string | null;
}

export interface CandidateSpec {
  readonly id?: string;
  readonly label: string;
  readonly prompt: string;
  readonly timeoutMs?: number;
}

export interface CompareCandidatesMetadata {
  readonly kind: "compare_candidates";
  readonly workspacePath: string;
  readonly baseRef: string;
  readonly candidates: Array<{
    readonly optionId: string;
    readonly label: string;
    readonly threadId: string;
    readonly ref: string;
    readonly snapshotRef: string;
    readonly changedFiles: string[];
    readonly verifyOk: boolean | null;
    readonly timedOut: boolean;
  }>;
}

export interface CompareCandidatesInput {
  readonly db: CollaborationData;
  readonly engine: DelegationTurnExecutor;
  readonly parentThread: Thread;
  readonly parentPolicy?: RunPolicy;
  readonly workspacePath: string;
  readonly title: string;
  readonly candidates: readonly CandidateSpec[];
  readonly verifyCommand?: { command: string; args?: string[] };
  readonly policy?: RunPolicy;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: SseEvent) => void;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly parentRunId?: string;
}

export interface CompareCandidatesResult {
  readonly decisionCard: DecisionCard;
  readonly meta: CompareCandidatesMetadata;
}

/**
 * Policy inheritance rule backed by the single kernel `intersectRunPolicy` algorithm.
 * Always strips `orchestrator` to `false` so children cannot spawn unbounded orchestrators.
 */
export function mergeChildPolicy(parent: RunPolicy, requested?: RunPolicy): RunPolicy {
  const merged = intersectRunPolicy(parent, requested, { stripOrchestrator: true });
  return {
    ...merged,
    readOnly: Boolean(merged.readOnly),
    orchestrator: false,
  };
}

const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;

async function runVerifyCommand(
  cwd: string,
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_VERIFY_TIMEOUT_MS,
  clock: Clock = systemClock,
): Promise<{ ok: boolean; exitCode: number; summary: string }> {
  const parsed = resolveExecArgv(command, args);
  if (!parsed.ok) {
    return {
      ok: false,
      exitCode: -1,
      summary: `Verification command blocked (${parsed.code}): ${parsed.message}`,
    };
  }
  const { ok, exitCode, stdout, stderr, timedOut } = await captureProcess({
    cwd,
    command: parsed.rawBin,
    args: parsed.argList,
    signal,
    timeoutMs,
    clock,
  });
  const summary = [stdout, stderr, timedOut ? `[verification timed out after ${timeoutMs}ms]` : ""]
    .filter(Boolean)
    .join("\n")
    .trim()
    .slice(0, 600);
  return { ok, exitCode, summary };
}

function candidateRefPrefix(decisionId: string): string {
  return `refs/desk/candidates/${decisionId}`;
}

export function isCompareCandidatesMeta(value: unknown): value is CompareCandidatesMetadata {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "compare_candidates" &&
    typeof (value as { workspacePath?: unknown }).workspacePath === "string" &&
    typeof (value as { baseRef?: unknown }).baseRef === "string" &&
    Array.isArray((value as { candidates?: unknown }).candidates)
  );
}

type ChildOwner = DelegateTaskInput | CompareCandidatesInput | DeriveCandidateInput;

function createChild(
  input: ChildOwner,
  id: string,
  title: string,
  policy: RunPolicy,
  baseRef: string | null,
  worktreePath: string | null,
) {
  const now = input.clock?.nowMs() ?? input.db.clock.nowMs();
  const child = input.db.upsertThread({
    id,
    title,
    topicId: input.parentThread.topicId,
    parentThreadId: input.parentThread.id,
    defaultPolicy: policy,
    baseRef,
    worktreePath,
    ...("snapshotRef" in input ? { headRef: input.snapshotRef } : {}),
    createdAt: now,
    updatedAt: now,
  });
  input.onEvent?.({ type: "thread.upsert", thread: child });
  return child;
}

interface CandidateTarget {
  optionId: string;
  label: string;
  decisionId: string;
  traceId: string;
  spanId: string;
  verify?: CompareCandidatesInput["verifyCommand"];
}
// A temporary checkout belongs to this call, including setup and notifications.
// A successfully published candidate ref belongs to the decision instead.
async function runChild(
  input: ChildOwner,
  engine: DelegationTurnExecutor,
  threadId: string,
  policy: RunPolicy,
  prompt: string,
  baseRef: string | null,
  isolated: boolean,
  candidate?: CandidateTarget,
) {
  const clock = input.clock ?? input.db.clock;
  const kind = candidate
    ? "compare_candidates"
    : "snapshotRef" in input
      ? "derive_candidate"
      : "delegate_task";
  const traceId = candidate?.traceId ?? input.traceId ?? createTraceId();
  const spanId = candidate?.spanId ?? createSpanId();
  const parentSpanId = input.parentSpanId ?? null;
  const summary = {
    kind,
    parentThreadId: input.parentThread.id,
    childThreadId: threadId,
    isolated,
  };
  const path =
    isolated && baseRef ? await createIsolatedWorktree(input.workspacePath, baseRef) : null;
  try {
    const title = candidate ? `${input.title} — ${candidate.label}` : input.title;
    const child = createChild(
      input,
      threadId,
      title,
      policy,
      baseRef,
      kind === "delegate_task" ? path : null,
    );
    const started = clock.nowMs();
    if (!candidate)
      input.db.trace.record({
        traceId,
        spanId,
        parentSpanId,
        threadId,
        runId: input.parentRunId ?? null,
        eventType: "delegation.created",
        status: "running",
        summary,
        createdAt: started,
      });
    const workspacePath = path ?? input.workspacePath;
    let turn: Awaited<ReturnType<typeof executeTurn>> | undefined;
    let verify: { ok: boolean; summary: string } | undefined;
    let failure: string | undefined;
    try {
      turn = await executeTurn(engine, {
        threadId,
        workspacePath,
        inputText: prompt,
        policy,
        traceId,
        parentSpanId: spanId,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (candidate?.verify && turn.outcome.kind === "completed" && !input.signal?.aborted) {
        verify = await runVerifyCommand(
          workspacePath,
          candidate.verify.command,
          candidate.verify.args ?? [],
          input.signal,
          policy.timeoutMs,
          clock,
        );
      }
    } catch (err) {
      if (!candidate) throw err;
      failure = `(failed: ${err instanceof Error ? err.message : String(err)})`;
    }
    const decisionId = turn?.outcome.kind === "waiting_decision" ? turn.outcome.decisionId : null;
    if (!candidate && turn) {
      const now = clock.nowMs();
      input.db.trace.record({
        traceId,
        spanId,
        parentSpanId,
        threadId,
        runId: turn.run.id,
        decisionId,
        eventType: "delegation.completed",
        status: turn.outcome.kind,
        durationMs: Math.max(0, now - started),
        ...(turn.failureCode ? { errorCode: turn.failureCode } : {}),
        summary: { ...summary, outcome: turn.outcome.kind },
        createdAt: now,
      });
    }
    const ref = candidate
      ? `${candidateRefPrefix(candidate.decisionId)}/${candidate.optionId}`
      : undefined;
    let snapshotRef = baseRef;
    const files = turn?.changedFiles ?? [];
    let changes = {
      changedFiles: files,
      diff: "",
      stats: { files: files.length, insertions: 0, deletions: 0 },
    };
    if (path && baseRef) {
      const snapshot = await snapshotIsolatedWorktree(
        input.workspacePath,
        path,
        threadId,
        candidate ? `${candidate.decisionId}-${candidate.optionId}` : undefined,
        ref,
        clock,
      );
      snapshotRef = snapshot.commitSha;
      changes = await diffRefs(input.workspacePath, baseRef, snapshotRef);
      input.db.updateThreadRefs(threadId, { headRef: snapshotRef }, clock.nowMs());
    }
    const outcome = turn?.outcome;
    return {
      thread: input.db.getThread(threadId) ?? child,
      decisionId,
      snapshotRef,
      ...changes,
      outcome:
        outcome && snapshotRef
          ? {
              ...outcome,
              evidence: { ...outcome.evidence, changedFiles: changes.changedFiles, snapshotRef },
            }
          : outcome,
      replyText: failure ?? turn?.replyText ?? null,
      timedOut: turn?.failureCode === "timeout",
      verifyOk: verify?.ok ?? null,
      verifySummary: verify?.summary ?? "",
      ref,
    };
  } finally {
    if (path) destroyIsolatedWorktree(path);
  }
}

async function executeSingle(
  input: DelegateTaskInput | DeriveCandidateInput,
  engine: DelegationTurnExecutor,
  threadId: string,
  policy: RunPolicy,
  prompt: string,
  baseRef: string | null,
  isolated: boolean,
): Promise<DelegateTaskResult> {
  const { thread, decisionId, snapshotRef, changedFiles, diff, stats, outcome } = await runChild(
    input,
    engine,
    threadId,
    policy,
    prompt,
    baseRef,
    isolated,
  );
  if (!outcome) throw Error("Missing delegated outcome");
  return {
    thread,
    decisionId,
    snapshotRef,
    changedFiles,
    diff,
    stats,
    outcome,
    status: outcome.kind,
    replyText: outcome.replyText,
  };
}

export async function delegateTask(input: DelegateTaskInput): Promise<DelegateTaskResult> {
  const threadId = `th_${randomUUID().slice(0, 10)}`;
  const childPolicy = mergeChildPolicy(
    input.parentPolicy ?? input.parentThread.defaultPolicy,
    input.policy,
  );
  const base = input.isolated
    ? await createSnapshot(
        input.workspacePath,
        input.parentThread.id,
        `base-${threadId}`,
        undefined,
        input.clock ?? input.db.clock,
      )
    : null;
  return executeSingle(
    input,
    input.engine,
    threadId,
    childPolicy,
    input.prompt,
    base?.commitSha ?? null,
    Boolean(input.isolated),
  );
}

/**
 * Concurrently launches N (2..4) isolated git worktree child sessions, optionally runs a unified
 * verification command in each, persists each candidate snapshot under
 * `refs/desk/candidates/<decisionId>/<optionId>`, destroys every temporary worktree immediately,
 * and embeds the metadata directly inside `DecisionCard.meta` (persisted in SQLite).
 */
export async function compareCandidates(
  input: CompareCandidatesInput,
): Promise<CompareCandidatesResult> {
  if (input.candidates.length < 2 || input.candidates.length > 4) {
    throw new Error("compare_candidates requires between 2 and 4 candidates.");
  }

  const clock = input.clock ?? input.db.clock;
  const decisionId = `dec_cmp_${randomUUID().slice(0, 8)}`;
  const baseSnap = await createSnapshot(
    input.workspacePath,
    input.parentThread.id,
    `cmp-${decisionId}`,
    undefined,
    clock,
  );
  const baseRef = baseSnap.commitSha;
  const effectiveParent = input.parentPolicy ?? input.parentThread.defaultPolicy;
  const baseChildPolicy = mergeChildPolicy(effectiveParent, input.policy);
  const traceId = input.traceId ?? createTraceId();
  const parentSpanId = input.parentSpanId ?? null;
  const delegationSpanId = createSpanId();
  const compareStartedAt = clock.nowMs();
  input.db.trace.record({
    traceId,
    spanId: delegationSpanId,
    parentSpanId,
    threadId: input.parentThread.id,
    runId: input.parentRunId ?? null,
    decisionId,
    eventType: "delegation.created",
    status: "running",
    summary: {
      kind: "compare_candidates",
      parentThreadId: input.parentThread.id,
      candidateCount: input.candidates.length,
    },
    createdAt: compareStartedAt,
  });

  try {
    // Wait for siblings before removing the prefix; a late writer could recreate a ref.
    const settled = await Promise.allSettled(
      input.candidates.map(async (spec, idx) => {
        const optionId = spec.id ?? `cand_${idx + 1}`;
        const threadId = `th_cmp_${randomUUID().slice(0, 8)}`;
        const candPolicy =
          spec.timeoutMs !== undefined
            ? mergeChildPolicy(baseChildPolicy, { timeoutMs: spec.timeoutMs })
            : baseChildPolicy;
        const {
          snapshotRef,
          replyText,
          timedOut,
          verifyOk,
          verifySummary,
          diff,
          stats,
          changedFiles,
          ref,
        } = await runChild(input, input.engine, threadId, candPolicy, spec.prompt, baseRef, true, {
          decisionId,
          optionId,
          label: spec.label,
          traceId,
          spanId: delegationSpanId,
          verify: input.verifyCommand,
        });
        if (!snapshotRef || !ref) throw Error("Missing candidate snapshot");
        return {
          optionId,
          label: spec.label,
          threadId,
          ref,
          snapshotRef,
          replyText: replyText ?? (timedOut ? "(timed out)" : "(no reply)"),
          diff,
          stats,
          changedFiles,
          verifyOk,
          verifySummary,
          timedOut,
        };
      }),
    );
    const results = settled.map((r) => {
      if (r.status === "rejected") throw r.reason;
      return r.value;
    });

    const blocks: DecisionBlock[] = [];
    const options: DecisionOption[] = [];

    for (const r of results) {
      const statusTag = r.timedOut ? " (TIMEOUT)" : "";
      const verifyLine =
        r.verifyOk === null
          ? ""
          : `\n**Verification:** ${r.verifyOk ? "PASS" : "FAIL"}${r.verifySummary ? `\n\`\`\`\n${r.verifySummary}\n\`\`\`` : ""}`;
      blocks.push({
        kind: "markdown",
        text: `### ${r.label}${statusTag}\n${r.replyText}\n\nChanged files: ${r.changedFiles.length ? r.changedFiles.join(", ") : "(none)"}${verifyLine}`,
      });
      if (r.diff) {
        blocks.push({
          kind: "diff",
          label: `${r.label} diff`,
          diff: r.diff,
          stats: r.stats,
        });
      }
      options.push({
        id: r.optionId,
        label: `Apply ${r.label}`,
        description: `${r.stats.files} file(s), +${r.stats.insertions}/-${r.stats.deletions}${statusTag}`,
        tone: r.verifyOk === true ? "primary" : "default",
      });
    }
    options.push({
      id: "discard_all",
      label: "Discard all candidates",
      tone: "danger",
    });

    const meta: CompareCandidatesMetadata = {
      kind: "compare_candidates",
      workspacePath: input.workspacePath,
      baseRef,
      candidates: results.map((r) => ({
        optionId: r.optionId,
        label: r.label,
        threadId: r.threadId,
        ref: r.ref,
        snapshotRef: r.snapshotRef,
        changedFiles: r.changedFiles,
        verifyOk: r.verifyOk,
        timedOut: r.timedOut,
      })),
    };

    const decisionCard: DecisionCard = {
      id: decisionId,
      title: input.title,
      blocks,
      options,
      allowFreeText: true,
      status: "pending",
      meta: {
        ...(meta as unknown as Record<string, unknown>),
        traceId,
        parentSpanId: delegationSpanId,
      },
    };

    const compareFinishedAt = clock.nowMs();
    input.db.trace.record({
      traceId,
      spanId: delegationSpanId,
      parentSpanId,
      threadId: input.parentThread.id,
      runId: input.parentRunId ?? null,
      decisionId,
      eventType: "delegation.completed",
      status: "completed",
      durationMs: Math.max(0, compareFinishedAt - compareStartedAt),
      summary: {
        kind: "compare_candidates",
        parentThreadId: input.parentThread.id,
        candidateCount: results.length,
      },
      createdAt: compareFinishedAt,
    });

    return { decisionCard, meta };
  } catch (err) {
    await deleteGitRefsByPrefix(input.workspacePath, candidateRefPrefix(decisionId));
    throw err;
  }
}

/**
 * Resolves a persisted `compare_candidates` decision directly from `DecisionCard.meta`
 * (survives full process restarts with zero in-memory Map state).
 */
export async function resolveCompareDecision(params: {
  decisionId: string;
  optionId: string;
  threadId: string;
  meta: CompareCandidatesMetadata;
  clock?: Clock;
}): Promise<{ ok: boolean; conflicts: string[]; appliedRef?: string; checkpointRef?: string }> {
  const { meta } = params;
  const clock = params.clock ?? systemClock;
  if (params.optionId === "discard_all") {
    await deleteGitRefsByPrefix(meta.workspacePath, candidateRefPrefix(params.decisionId)).catch(
      () => {},
    );
    return { ok: true, conflicts: [] };
  }
  const winner = meta.candidates.find((c) => c.optionId === params.optionId);
  if (!winner) {
    return { ok: false, conflicts: [`Unknown candidate option: ${params.optionId}`] };
  }
  const targetRef = winner.ref || winner.snapshotRef;
  const applyRes = await applySnapshotToWorkspace(meta.workspacePath, meta.baseRef, targetRef);
  if (!applyRes.ok) {
    return { ok: false, conflicts: applyRes.conflicts };
  }
  const postSnap = await createSnapshot(
    meta.workspacePath,
    params.threadId,
    `cmp-applied-${params.decisionId}`,
    `applied candidate ${winner.label}`,
    clock,
  );
  await deleteGitRefsByPrefix(meta.workspacePath, candidateRefPrefix(params.decisionId)).catch(
    () => {},
  );
  return {
    ok: true,
    conflicts: [],
    appliedRef: targetRef,
    checkpointRef: postSnap.ref,
  };
}

export interface DeriveCandidateInput {
  readonly db: CollaborationData;
  readonly engine?: DelegationTurnExecutor;
  readonly parentThread: Thread;
  readonly parentPolicy?: RunPolicy;
  readonly workspacePath: string;
  readonly snapshotRef: string;
  readonly title: string;
  readonly prompt?: string;
  readonly policy?: RunPolicy;
  readonly isolated?: boolean;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: SseEvent) => void;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly parentRunId?: string;
}

export interface DeriveCandidateResult {
  readonly thread: Thread;
  readonly baseRef: string;
  readonly snapshotRef: string;
  readonly replyText: string | null;
  readonly status: string;
  readonly decisionId: string | null;
  readonly outcome: ExecutionOutcome | null;
  readonly changedFiles: string[];
  readonly diff: string;
  readonly stats: { files: number; insertions: number; deletions: number };
}

/**
 * Forks a new child Thread rooted at a candidate snapshot ref so users or agents
 * can continue iterating on a candidate without mutating the parent workspace.
 */
export async function deriveCandidate(input: DeriveCandidateInput): Promise<DeriveCandidateResult> {
  const threadId = `th_drv_${randomUUID().slice(0, 8)}`;
  const effectiveParent = input.parentPolicy ?? input.parentThread.defaultPolicy;
  const childPolicy = mergeChildPolicy(effectiveParent, input.policy);
  const trimmedPrompt = input.prompt?.trim();
  if (!trimmedPrompt || !input.engine) {
    const childThread = createChild(
      input,
      threadId,
      input.title,
      childPolicy,
      input.snapshotRef,
      null,
    );
    return {
      thread: childThread,
      baseRef: input.snapshotRef,
      snapshotRef: input.snapshotRef,
      replyText: null,
      status: "created",
      decisionId: null,
      outcome: null,
      changedFiles: [],
      diff: "",
      stats: { files: 0, insertions: 0, deletions: 0 },
    };
  }

  const result = await executeSingle(
    input,
    input.engine,
    threadId,
    childPolicy,
    trimmedPrompt,
    input.snapshotRef,
    input.isolated !== false,
  );
  return {
    ...result,
    baseRef: input.snapshotRef,
    snapshotRef: result.snapshotRef ?? input.snapshotRef,
  };
}

/**
 * Wires `delegate_task`, `compare_candidates`, and `derive_candidate` session tool callbacks for the composition root.
 */
export function createCollaborationCallbacks(deps: {
  readonly db: CollaborationData;
  readonly getEngine: () => DelegationTurnExecutor;
  readonly emit: (event: SseEvent) => void;
  readonly clock?: Clock;
}) {
  const clock = deps.clock ?? deps.db.clock ?? systemClock;
  return {
    onDelegateTask: async (input: {
      parentThreadId: string;
      parentPolicy: RunPolicy;
      workspacePath: string;
      title: string;
      prompt: string;
      readOnly?: boolean;
      timeoutMs?: number;
      isolatedWorktree?: boolean;
      signal: AbortSignal;
      traceId?: string;
      parentSpanId?: string;
      parentRunId?: string;
    }) => {
      const parentThread = deps.db.getThread(input.parentThreadId);
      if (!parentThread) {
        return { content: `Parent thread not found: ${input.parentThreadId}`, isError: true };
      }
      const res = await delegateTask({
        db: deps.db,
        engine: deps.getEngine(),
        parentThread,
        parentPolicy: input.parentPolicy,
        workspacePath: input.workspacePath,
        title: input.title,
        prompt: input.prompt,
        policy: {
          ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        ...(input.isolatedWorktree !== undefined ? { isolated: input.isolatedWorktree } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        clock,
        signal: input.signal,
        onEvent: deps.emit,
      });
      return {
        content: JSON.stringify({
          threadId: res.thread.id,
          status: res.status,
          waitingDecision: res.status === "waiting_decision",
          decisionId: res.decisionId,
          snapshotRef: res.snapshotRef,
          replyText: res.replyText,
          changedFiles: res.changedFiles,
          stats: res.stats,
          diff: res.diff,
        }),
        isError: res.status === "failed",
      };
    },
    onCompareCandidates: async (input: {
      parentThreadId: string;
      parentPolicy: RunPolicy;
      workspacePath: string;
      title: string;
      candidates: Array<{ id: string; label: string; prompt: string }>;
      verifyCommand?: string[];
      timeoutMs?: number;
      signal: AbortSignal;
      traceId?: string;
      parentSpanId?: string;
      parentRunId?: string;
    }) => {
      const parentThread = deps.db.getThread(input.parentThreadId);
      if (!parentThread) {
        return { content: `Parent thread not found: ${input.parentThreadId}`, isError: true };
      }
      const verifyCmd =
        input.verifyCommand && input.verifyCommand.length > 0
          ? { command: input.verifyCommand[0]!, args: input.verifyCommand.slice(1) }
          : undefined;
      const res = await compareCandidates({
        db: deps.db,
        engine: deps.getEngine(),
        parentThread,
        parentPolicy: input.parentPolicy,
        workspacePath: input.workspacePath,
        title: input.title,
        candidates: input.candidates,
        ...(verifyCmd ? { verifyCommand: verifyCmd } : {}),
        ...(input.timeoutMs !== undefined ? { policy: { timeoutMs: input.timeoutMs } } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        clock,
        signal: input.signal,
        onEvent: deps.emit,
      });
      return {
        content: JSON.stringify({ waitingDecision: true, decisionId: res.decisionCard.id }),
        isError: false,
        decisionCard: res.decisionCard,
      };
    },
    onDeriveCandidate: async (input: {
      parentThreadId: string;
      parentPolicy: RunPolicy;
      workspacePath: string;
      snapshotRef: string;
      title: string;
      prompt?: string;
      readOnly?: boolean;
      timeoutMs?: number;
      isolatedWorktree?: boolean;
      signal: AbortSignal;
      traceId?: string;
      parentSpanId?: string;
      parentRunId?: string;
    }) => {
      const parentThread = deps.db.getThread(input.parentThreadId);
      if (!parentThread) {
        return { content: `Parent thread not found: ${input.parentThreadId}`, isError: true };
      }
      const res = await deriveCandidate({
        db: deps.db,
        engine: deps.getEngine(),
        parentThread,
        parentPolicy: input.parentPolicy,
        workspacePath: input.workspacePath,
        snapshotRef: input.snapshotRef,
        title: input.title,
        ...(input.prompt ? { prompt: input.prompt } : {}),
        policy: {
          ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        ...(input.isolatedWorktree !== undefined ? { isolated: input.isolatedWorktree } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        clock,
        signal: input.signal,
        onEvent: deps.emit,
      });
      return {
        content: JSON.stringify({
          threadId: res.thread.id,
          title: res.thread.title,
          baseRef: res.baseRef,
          snapshotRef: res.snapshotRef,
          status: res.status,
          waitingDecision: res.status === "waiting_decision",
          decisionId: res.decisionId,
          replyText: res.replyText,
          changedFiles: res.changedFiles,
          stats: res.stats,
          diff: res.diff,
        }),
        isError: res.status === "failed",
      };
    },
  };
}
