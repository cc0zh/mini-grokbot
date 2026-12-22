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
import { intersectRunPolicy } from "../core/policy.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "../core/session.js";
import { createSpanId, createTraceId } from "../core/trace.js";
import type { KernelDb } from "../db.js";
import { spawnSafeChild, terminateProcessTree } from "../infra/exec-argv.js";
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

export interface DelegationTurnExecutor {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
}

export interface DelegateTaskInput {
  readonly db: KernelDb;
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
  readonly db: KernelDb;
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

function runVerifyCommand(
  cwd: string,
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_VERIFY_TIMEOUT_MS,
  clock: Clock = systemClock,
): Promise<{ ok: boolean; exitCode: number; summary: string }> {
  return new Promise((resolve) => {
    const child = spawnSafeChild(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    const onAbort = () => {
      terminateProcessTree(child);
    };
    if (signal?.aborted) {
      onAbort();
    } else if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer =
      timeoutMs > 0
        ? clock.timer(() => {
            timedOut = true;
            terminateProcessTree(child);
          }, timeoutMs)
        : null;

    const finish = (ok: boolean, exitCode: number) => {
      if (settled) return;
      settled = true;
      timer?.clear();
      signal?.removeEventListener("abort", onAbort);
      const combined =
        `${Buffer.concat(out).toString("utf8")}\n${Buffer.concat(err).toString("utf8")}`.trim();
      const summary = timedOut
        ? `${combined ? `${combined}\n` : ""}[verification timed out after ${timeoutMs}ms]`.slice(
            0,
            600,
          )
        : combined.slice(0, 600);
      resolve({ ok: ok && !timedOut, exitCode, summary });
    };
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.on("error", () => finish(false, -1));
    child.on("close", (code) => finish(code === 0, code ?? -1));
  });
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

/**
 * Executes a single delegated task on a child thread (optionally inside an isolated git worktree).
 */
export async function delegateTask(input: DelegateTaskInput): Promise<DelegateTaskResult> {
  const clock = input.clock ?? input.db.clock ?? systemClock;
  const threadId = `th_${randomUUID().slice(0, 10)}`;
  const effectiveParent = input.parentPolicy ?? input.parentThread.defaultPolicy;
  const childPolicy = mergeChildPolicy(effectiveParent, input.policy);

  let baseRef: string | null = null;
  let worktreePath: string | null = null;
  if (input.isolated) {
    const snap = await createSnapshot(
      input.workspacePath,
      input.parentThread.id,
      `base-${threadId}`,
      undefined,
      clock,
    );
    baseRef = snap.commitSha;
    worktreePath = await createIsolatedWorktree(input.workspacePath, baseRef);
  }

  const childThread = input.db.upsertThread({
    id: threadId,
    topicId: input.parentThread.topicId,
    parentThreadId: input.parentThread.id,
    title: input.title,
    defaultPolicy: childPolicy,
    worktreePath,
    baseRef,
  });
  input.onEvent?.({ type: "thread.upsert", thread: childThread });

  const traceId = input.traceId ?? createTraceId();
  const parentSpanId = input.parentSpanId ?? null;
  const delegationSpanId = createSpanId();
  const delegationStartedAt = clock.nowMs();
  input.db.trace.record({
    traceId,
    spanId: delegationSpanId,
    parentSpanId,
    threadId: childThread.id,
    runId: input.parentRunId ?? null,
    eventType: "delegation.created",
    status: "running",
    summary: {
      kind: "delegate_task",
      parentThreadId: input.parentThread.id,
      childThreadId: childThread.id,
      isolated: Boolean(input.isolated),
    },
    createdAt: delegationStartedAt,
  });

  try {
    const execWorkspace = worktreePath ?? input.workspacePath;
    const res = await input.engine.runTurn({
      threadId,
      workspacePath: execWorkspace,
      inputText: input.prompt,
      policy: childPolicy,
      traceId,
      parentSpanId: delegationSpanId,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const decisionId = res.outcome.kind === "waiting_decision" ? res.outcome.decisionId : null;
    const delegationFinishedAt = clock.nowMs();
    input.db.trace.record({
      traceId,
      spanId: delegationSpanId,
      parentSpanId,
      threadId: childThread.id,
      runId: res.run.id,
      ...(decisionId ? { decisionId } : {}),
      eventType: "delegation.completed",
      status: res.outcome.kind,
      durationMs: Math.max(0, delegationFinishedAt - delegationStartedAt),
      ...(res.failureCode ? { errorCode: res.failureCode } : {}),
      summary: {
        kind: "delegate_task",
        parentThreadId: input.parentThread.id,
        childThreadId: childThread.id,
        outcome: res.outcome.kind,
      },
      createdAt: delegationFinishedAt,
    });

    if (worktreePath && baseRef) {
      const wtSnap = await snapshotIsolatedWorktree(
        input.workspacePath,
        worktreePath,
        threadId,
        undefined,
        undefined,
        clock,
      );
      const diffRes = await diffRefs(input.workspacePath, baseRef, wtSnap.commitSha);
      input.db.updateThreadRefs(threadId, { headRef: wtSnap.commitSha }, clock.nowMs());
      const outcomeWithSnapshot: ExecutionOutcome = {
        ...res.outcome,
        evidence: {
          ...res.outcome.evidence,
          changedFiles: diffRes.changedFiles,
          snapshotRef: wtSnap.commitSha,
        },
      };
      return {
        thread: input.db.getThread(threadId) ?? childThread,
        replyText: res.outcome.replyText,
        status: res.outcome.kind,
        decisionId,
        outcome: outcomeWithSnapshot,
        changedFiles: diffRes.changedFiles,
        diff: diffRes.diff,
        stats: diffRes.stats,
        snapshotRef: wtSnap.commitSha,
      };
    }

    return {
      thread: childThread,
      replyText: res.outcome.replyText,
      status: res.outcome.kind,
      decisionId,
      outcome: res.outcome,
      changedFiles: res.changedFiles,
      diff: "",
      stats: { files: res.changedFiles.length, insertions: 0, deletions: 0 },
      snapshotRef: null,
    };
  } finally {
    if (worktreePath) {
      destroyIsolatedWorktree(worktreePath);
    }
  }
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

  const clock = input.clock ?? input.db.clock ?? systemClock;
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

  const results = await Promise.all(
    input.candidates.map(async (spec, idx) => {
      const optionId = spec.id ?? `cand_${idx + 1}`;
      const threadId = `th_cmp_${randomUUID().slice(0, 8)}`;
      const candPolicy =
        spec.timeoutMs !== undefined
          ? mergeChildPolicy(baseChildPolicy, { timeoutMs: spec.timeoutMs })
          : baseChildPolicy;
      const candidateRef = `${candidateRefPrefix(decisionId)}/${optionId}`;
      const worktreePath = await createIsolatedWorktree(input.workspacePath, baseRef);

      const childThread = input.db.upsertThread({
        id: threadId,
        topicId: input.parentThread.topicId,
        parentThreadId: input.parentThread.id,
        title: `${input.title} — ${spec.label}`,
        defaultPolicy: candPolicy,
        baseRef,
      });
      input.onEvent?.({ type: "thread.upsert", thread: childThread });

      let timedOut = false;
      let replyText = "(no reply)";
      let verifyOk: boolean | null = null;
      let verifySummary = "";
      let snapshotRef = baseRef;
      let diff = "";
      let stats = { files: 0, insertions: 0, deletions: 0 };
      let changedFiles: string[] = [];

      try {
        const turn = await input.engine.runTurn({
          threadId,
          workspacePath: worktreePath,
          inputText: spec.prompt,
          policy: candPolicy,
          traceId,
          parentSpanId: delegationSpanId,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        timedOut = turn.failureCode === "timeout";
        replyText = turn.replyText ?? (timedOut ? "(timed out)" : "(no reply)");

        if (!timedOut && input.verifyCommand) {
          const v = await runVerifyCommand(
            worktreePath,
            input.verifyCommand.command,
            input.verifyCommand.args ?? [],
            input.signal,
            candPolicy.timeoutMs,
            clock,
          );
          verifyOk = v.ok;
          verifySummary = v.summary;
        }
      } catch (err) {
        replyText = `(failed: ${err instanceof Error ? err.message : String(err)})`;
      } finally {
        try {
          const wtSnap = await snapshotIsolatedWorktree(
            input.workspacePath,
            worktreePath,
            threadId,
            `${decisionId}-${optionId}`,
            candidateRef,
            clock,
          );
          snapshotRef = wtSnap.commitSha;
          const diffRes = await diffRefs(input.workspacePath, baseRef, snapshotRef);
          diff = diffRes.diff;
          stats = diffRes.stats;
          changedFiles = diffRes.changedFiles;
          input.db.updateThreadRefs(threadId, { headRef: snapshotRef }, clock.nowMs());
        } finally {
          destroyIsolatedWorktree(worktreePath);
        }
      }

      return {
        optionId,
        label: spec.label,
        threadId,
        ref: candidateRef,
        snapshotRef,
        replyText,
        diff,
        stats,
        changedFiles,
        verifyOk,
        verifySummary,
        timedOut,
      };
    }),
  );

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
  readonly db: KernelDb;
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
  const clock = input.clock ?? input.db.clock ?? systemClock;
  const threadId = `th_drv_${randomUUID().slice(0, 8)}`;
  const effectiveParent = input.parentPolicy ?? input.parentThread.defaultPolicy;
  const childPolicy = mergeChildPolicy(effectiveParent, input.policy);
  const now = clock.nowMs();

  const childThread = input.db.upsertThread({
    id: threadId,
    topicId: input.parentThread.topicId,
    parentThreadId: input.parentThread.id,
    title: input.title,
    defaultPolicy: childPolicy,
    baseRef: input.snapshotRef,
    headRef: input.snapshotRef,
    createdAt: now,
    updatedAt: now,
  });
  input.onEvent?.({ type: "thread.upsert", thread: childThread });

  const trimmedPrompt = input.prompt?.trim();
  if (!trimmedPrompt || !input.engine) {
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

  const worktreePath =
    input.isolated !== false
      ? await createIsolatedWorktree(input.workspacePath, input.snapshotRef)
      : null;

  const traceId = input.traceId ?? createTraceId();
  const parentSpanId = input.parentSpanId ?? null;
  const delegationSpanId = createSpanId();
  const deriveStartedAt = clock.nowMs();
  input.db.trace.record({
    traceId,
    spanId: delegationSpanId,
    parentSpanId,
    threadId: childThread.id,
    runId: input.parentRunId ?? null,
    eventType: "delegation.created",
    status: "running",
    summary: {
      kind: "derive_candidate",
      parentThreadId: input.parentThread.id,
      childThreadId: childThread.id,
    },
    createdAt: deriveStartedAt,
  });

  try {
    const execWorkspace = worktreePath ?? input.workspacePath;
    const res = await input.engine.runTurn({
      threadId,
      workspacePath: execWorkspace,
      inputText: trimmedPrompt,
      policy: childPolicy,
      traceId,
      parentSpanId: delegationSpanId,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const decisionId = res.outcome.kind === "waiting_decision" ? res.outcome.decisionId : null;
    const deriveFinishedAt = clock.nowMs();
    input.db.trace.record({
      traceId,
      spanId: delegationSpanId,
      parentSpanId,
      threadId: childThread.id,
      runId: res.run.id,
      ...(decisionId ? { decisionId } : {}),
      eventType: "delegation.completed",
      status: res.outcome.kind,
      durationMs: Math.max(0, deriveFinishedAt - deriveStartedAt),
      ...(res.failureCode ? { errorCode: res.failureCode } : {}),
      summary: {
        kind: "derive_candidate",
        parentThreadId: input.parentThread.id,
        childThreadId: childThread.id,
        outcome: res.outcome.kind,
      },
      createdAt: deriveFinishedAt,
    });

    if (worktreePath) {
      const wtSnap = await snapshotIsolatedWorktree(
        input.workspacePath,
        worktreePath,
        threadId,
        undefined,
        undefined,
        clock,
      );
      const diffRes = await diffRefs(input.workspacePath, input.snapshotRef, wtSnap.commitSha);
      input.db.updateThreadRefs(threadId, { headRef: wtSnap.commitSha }, clock.nowMs());
      const outcomeWithSnapshot: ExecutionOutcome = {
        ...res.outcome,
        evidence: {
          ...res.outcome.evidence,
          changedFiles: diffRes.changedFiles,
          snapshotRef: wtSnap.commitSha,
        },
      };
      return {
        thread: input.db.getThread(threadId) ?? childThread,
        baseRef: input.snapshotRef,
        snapshotRef: wtSnap.commitSha,
        replyText: res.outcome.replyText,
        status: res.outcome.kind,
        decisionId,
        outcome: outcomeWithSnapshot,
        changedFiles: diffRes.changedFiles,
        diff: diffRes.diff,
        stats: diffRes.stats,
      };
    }

    const outcomeWithBase: ExecutionOutcome = {
      ...res.outcome,
      evidence: {
        ...res.outcome.evidence,
        snapshotRef: input.snapshotRef,
      },
    };
    return {
      thread: input.db.getThread(threadId) ?? childThread,
      baseRef: input.snapshotRef,
      snapshotRef: input.snapshotRef,
      replyText: res.outcome.replyText,
      status: res.outcome.kind,
      decisionId,
      outcome: outcomeWithBase,
      changedFiles: res.changedFiles,
      diff: "",
      stats: { files: res.changedFiles.length, insertions: 0, deletions: 0 },
    };
  } finally {
    if (worktreePath) {
      destroyIsolatedWorktree(worktreePath);
    }
  }
}

/**
 * Wires `delegate_task`, `compare_candidates`, and `derive_candidate` session tool callbacks for the composition root.
 */
export function createCollaborationCallbacks(deps: {
  readonly db: KernelDb;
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
