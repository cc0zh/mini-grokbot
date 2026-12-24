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
import type { BadgedDbCapability, TraceRecorderCapability } from "../core/capabilities.js";
import { type ExecutionTarget, executeTurn, type SpawnTurnCapability } from "../core/execution.js";
import { intersectRunPolicy } from "../core/policy.js";
import { createSpanId, createTraceId } from "../core/trace.js";
import { type Clock, systemClock } from "../infra/timers.js";
import {
  applySnapshotToWorkspace,
  createSnapshot,
  deleteGitRefsByPrefix,
  runVerifySandbox,
  withIsolatedWorktreeSnapshot,
} from "../workspace.js";

export type CollaborationData = BadgedDbCapability<
  "clock" | "getThread" | "upsertThread" | "updateThreadRefs"
> & { readonly trace: TraceRecorderCapability };
export type DelegationTurnExecutor = ExecutionTarget;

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

interface DelegationInputBase {
  readonly db: CollaborationData;
  readonly spawnTurn?: SpawnTurnCapability;
  readonly engine?: DelegationTurnExecutor;
  readonly parentThread: Thread;
  readonly parentPolicy?: RunPolicy;
  readonly workspacePath: string;
  readonly title: string;
  readonly policy?: RunPolicy;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: SseEvent) => void;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly parentRunId?: string;
}

export interface CompareCandidatesInput extends DelegationInputBase {
  readonly candidates: readonly CandidateSpec[];
  readonly verifyCommand?: { command: string; args?: string[] };
}

export interface CompareCandidatesResult {
  readonly decisionCard: DecisionCard;
  readonly meta: CompareCandidatesMetadata;
}

export function mergeChildPolicy(parent: RunPolicy, requested?: RunPolicy): RunPolicy {
  const merged = intersectRunPolicy(parent, requested, { stripOrchestrator: true });
  return {
    ...merged,
    readOnly: Boolean(merged.readOnly),
    orchestrator: false,
  };
}

const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;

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

type ChildOwner = CompareCandidatesInput | DeriveCandidateInput;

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
const recordTrace = (
  db: CollaborationData,
  event: Parameters<CollaborationData["trace"]["record"]>[0],
) => db.trace.record(event);

async function runChild(
  input: ChildOwner,
  threadId: string,
  policy: RunPolicy,
  prompt: string,
  baseRef: string | null,
  isolated: boolean,
  candidate?: CandidateTarget,
) {
  const clock = input.clock ?? input.db.clock;
  const kind = candidate ? "compare_candidates" : "derive_candidate";
  const traceId = candidate?.traceId ?? input.traceId ?? createTraceId();
  const spanId = candidate?.spanId ?? createSpanId();
  const parentSpanId = input.parentSpanId ?? null;
  const summary = {
    kind,
    parentThreadId: input.parentThread.id,
    childThreadId: threadId,
    isolated,
  };
  const ref = candidate
    ? `${candidateRefPrefix(candidate.decisionId)}/${candidate.optionId}`
    : undefined;

  const execBody = async (workspacePath: string) => {
    const title = candidate ? `${input.title} — ${candidate.label}` : input.title;
    const child = createChild(input, threadId, title, policy, baseRef, null);
    const started = clock.nowMs();
    if (!candidate)
      recordTrace(input.db, {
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
    let turn:
      | {
          runId: string;
          outcome: ExecutionOutcome;
          replyText: string | null;
          changedFiles: string[];
          failureCode?: string;
        }
      | undefined;
    let verify: { ok: boolean; summary: string } | undefined;
    let failure: string | undefined;
    try {
      const turnInput = {
        threadId,
        workspacePath,
        inputText: prompt,
        policy,
        traceId,
        parentSpanId: spanId,
        ...(input.signal ? { signal: input.signal } : {}),
      };
      if (input.spawnTurn) {
        const res = await input.spawnTurn({ mode: "scoped", ...turnInput });
        const status = res.status as ExecutionOutcome["kind"];
        const failureCode =
          res.failureCode ??
          (status === "canceled" ? "aborted" : status === "failed" ? "error" : undefined);
        const evidence = {
          runId: res.runId ?? res.jobId,
          threadId,
          changedFiles: res.changedFiles,
          blockedToolAttempts: [],
          llmTurnCount: 0,
          toolCallCount: 0,
        };
        const outcome: ExecutionOutcome =
          status === "completed"
            ? { kind: "completed", replyText: res.replyText, evidence }
            : status === "waiting_decision" && res.decisionId
              ? {
                  kind: "waiting_decision",
                  decisionId: res.decisionId,
                  decision: {
                    id: res.decisionId,
                    title: "",
                    blocks: [],
                    options: [],
                    status: "pending",
                  },
                  replyText: res.replyText,
                  evidence,
                }
              : status === "canceled"
                ? {
                    kind: "canceled",
                    reason: res.error ?? "aborted",
                    replyText: res.replyText,
                    evidence,
                  }
                : {
                    kind: "failed",
                    failureCode: failureCode ?? "error",
                    error: res.error ?? failureCode ?? "error",
                    retryable: failureCode === "timeout" || failureCode === "context_overflow",
                    replyText: res.replyText,
                    evidence,
                  };
        turn = {
          runId: res.runId ?? res.jobId,
          replyText: res.replyText,
          changedFiles: res.changedFiles,
          ...(failureCode ? { failureCode } : {}),
          outcome,
        };
      } else {
        if (!input.engine) throw Error("Missing spawnTurn or engine");
        const res = await executeTurn(input.engine, turnInput);
        turn = {
          runId: res.run.id,
          outcome: res.outcome,
          replyText: res.replyText,
          changedFiles: res.changedFiles,
          ...(res.failureCode ? { failureCode: res.failureCode } : {}),
        };
      }
      if (candidate?.verify && turn.outcome.kind === "completed" && !input.signal?.aborted) {
        const timeoutMs = policy.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
        const sb = await runVerifySandbox({
          workspacePath,
          command: [candidate.verify.command, ...(candidate.verify.args ?? [])],
          timeoutMs,
          clock,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const verifySummary = sb.blockedCode
          ? `Verification command blocked (${sb.blockedCode}): ${sb.stderr}`
          : [
              sb.stdout,
              sb.stderr,
              sb.timedOut ? `[verification timed out after ${timeoutMs}ms]` : "",
            ]
              .filter(Boolean)
              .join("\n")
              .trim()
              .slice(0, 600);
        verify = { ok: sb.ok, summary: verifySummary };
      }
    } catch (err) {
      if (!candidate) throw err;
      failure = `(failed: ${err instanceof Error ? err.message : String(err)})`;
    }
    const decisionId = turn?.outcome.kind === "waiting_decision" ? turn.outcome.decisionId : null;
    if (!candidate && turn) {
      const now = clock.nowMs();
      recordTrace(input.db, {
        traceId,
        spanId,
        parentSpanId,
        threadId,
        runId: turn.runId,
        decisionId,
        eventType: "delegation.completed",
        status: turn.outcome.kind,
        durationMs: Math.max(0, now - started),
        ...(turn.failureCode ? { errorCode: turn.failureCode } : {}),
        summary: { ...summary, outcome: turn.outcome.kind },
        createdAt: now,
      });
    }
    return { child, turn, verify, failure, decisionId };
  };

  const wt =
    isolated && baseRef
      ? await withIsolatedWorktreeSnapshot({
          workspacePath: input.workspacePath,
          baseRef,
          scopeId: threadId,
          ...(candidate ? { snapshotLabel: `${candidate.decisionId}-${candidate.optionId}` } : {}),
          ...(ref ? { targetRef: ref } : {}),
          clock,
          run: execBody,
        })
      : null;
  const { child, turn, verify, failure, decisionId } = wt
    ? wt.result
    : await execBody(input.workspacePath);
  const snapshotRef = wt?.snapshotRef ?? baseRef;
  if (wt) input.db.updateThreadRefs(threadId, { headRef: snapshotRef }, clock.nowMs());
  const files = turn?.changedFiles ?? [];
  const changes = wt
    ? { changedFiles: wt.changedFiles, diff: wt.diff, stats: wt.stats }
    : {
        changedFiles: files,
        diff: "",
        stats: { files: files.length, insertions: 0, deletions: 0 },
      };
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
}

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
  const traceCompare = (
    eventType: "delegation.created" | "delegation.completed",
    status: string,
    now: number,
    extra?: { durationMs?: number },
  ) =>
    recordTrace(input.db, {
      traceId,
      spanId: delegationSpanId,
      parentSpanId,
      threadId: input.parentThread.id,
      runId: input.parentRunId ?? null,
      decisionId,
      eventType,
      status,
      ...extra,
      summary: {
        kind: "compare_candidates",
        parentThreadId: input.parentThread.id,
        candidateCount: input.candidates.length,
      },
      createdAt: now,
    });
  traceCompare("delegation.created", "running", compareStartedAt);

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
        const r = await runChild(input, threadId, candPolicy, spec.prompt, baseRef, true, {
          decisionId,
          optionId,
          label: spec.label,
          traceId,
          spanId: delegationSpanId,
          verify: input.verifyCommand,
        });
        if (!r.snapshotRef || !r.ref) throw Error("Missing candidate snapshot");
        return {
          ...r,
          optionId,
          label: spec.label,
          threadId,
          ref: r.ref,
          snapshotRef: r.snapshotRef,
          replyText: r.replyText ?? (r.timedOut ? "(timed out)" : "(no reply)"),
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
    traceCompare("delegation.completed", "completed", compareFinishedAt, {
      durationMs: Math.max(0, compareFinishedAt - compareStartedAt),
    });

    return { decisionCard, meta };
  } catch (err) {
    await deleteGitRefsByPrefix(input.workspacePath, candidateRefPrefix(decisionId));
    throw err;
  }
}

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

export interface DeriveCandidateInput extends DelegationInputBase {
  readonly snapshotRef: string;
  readonly prompt?: string;
  readonly isolated?: boolean;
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

export async function deriveCandidate(input: DeriveCandidateInput): Promise<DeriveCandidateResult> {
  const threadId = `th_drv_${randomUUID().slice(0, 8)}`;
  const effectiveParent = input.parentPolicy ?? input.parentThread.defaultPolicy;
  const childPolicy = mergeChildPolicy(effectiveParent, input.policy);
  const trimmedPrompt = input.prompt?.trim();
  if (!trimmedPrompt || (!input.spawnTurn && !input.engine)) {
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

  const { thread, decisionId, snapshotRef, changedFiles, diff, stats, outcome } = await runChild(
    input,
    threadId,
    childPolicy,
    trimmedPrompt,
    input.snapshotRef,
    input.isolated !== false,
  );
  if (!outcome) throw Error("Missing delegated outcome");
  return {
    thread,
    baseRef: input.snapshotRef,
    snapshotRef: snapshotRef ?? input.snapshotRef,
    decisionId,
    changedFiles,
    diff,
    stats,
    outcome,
    status: outcome.kind,
    replyText: outcome.replyText,
  };
}

export function createCollaborationCallbacks(deps: {
  readonly db: CollaborationData;
  readonly spawnTurn: SpawnTurnCapability;
  readonly emit: (event: SseEvent) => void;
  readonly clock?: Clock;
}) {
  const clock = deps.clock ?? deps.db.clock ?? systemClock;
  type CallbackBase = {
    parentThreadId: string;
    parentPolicy: RunPolicy;
    workspacePath: string;
    title: string;
    signal: AbortSignal;
    traceId?: string;
    parentSpanId?: string;
    parentRunId?: string;
  };
  const base = (input: CallbackBase) => {
    const parentThread = deps.db.getThread(input.parentThreadId);
    if (!parentThread) return null;
    return {
      db: deps.db,
      spawnTurn: deps.spawnTurn,
      parentThread,
      parentPolicy: input.parentPolicy,
      workspacePath: input.workspacePath,
      title: input.title,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      clock,
      signal: input.signal,
      onEvent: deps.emit,
    };
  };
  const missingParent = (id: string) => ({
    content: `Parent thread not found: ${id}`,
    isError: true,
  });
  return {
    onCompareCandidates: async (
      input: CallbackBase & {
        candidates: Array<{ id: string; label: string; prompt: string }>;
        verifyCommand?: string[];
        timeoutMs?: number;
      },
    ) => {
      const common = base(input);
      if (!common) return missingParent(input.parentThreadId);
      const verifyCmd =
        input.verifyCommand && input.verifyCommand.length > 0
          ? { command: input.verifyCommand[0]!, args: input.verifyCommand.slice(1) }
          : undefined;
      const res = await compareCandidates({
        ...common,
        candidates: input.candidates,
        ...(verifyCmd ? { verifyCommand: verifyCmd } : {}),
        ...(input.timeoutMs !== undefined ? { policy: { timeoutMs: input.timeoutMs } } : {}),
      });
      return {
        content: JSON.stringify({ waitingDecision: true, decisionId: res.decisionCard.id }),
        isError: false,
        decisionCard: res.decisionCard,
      };
    },
    onDeriveCandidate: async (
      input: CallbackBase & {
        snapshotRef: string;
        prompt?: string;
        readOnly?: boolean;
        timeoutMs?: number;
        isolatedWorktree?: boolean;
      },
    ) => {
      const common = base(input);
      if (!common) return missingParent(input.parentThreadId);
      const res = await deriveCandidate({
        ...common,
        snapshotRef: input.snapshotRef,
        ...(input.prompt ? { prompt: input.prompt } : {}),
        policy: {
          ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        ...(input.isolatedWorktree !== undefined ? { isolated: input.isolatedWorktree } : {}),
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
