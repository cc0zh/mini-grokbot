import { randomUUID } from "node:crypto";
import type {
  DecisionBlock,
  DecisionCard,
  DecisionOption,
  RunPolicy,
  SseEvent,
  Thread,
} from "../shared/protocol.js";
import { intersectWritableGlobs } from "../shared/workspace-path.js";
import type { KernelDb } from "./db.js";
import { spawnSafeChild, terminateProcessTree } from "./infra/exec-argv.js";
import { systemClock } from "./infra/timers.js";
import type { SessionEngine } from "./session.js";
import {
  applySnapshotToWorkspace,
  createIsolatedWorktree,
  createSnapshot,
  deleteGitRefsByPrefix,
  destroyIsolatedWorktree,
  diffRefs,
  snapshotIsolatedWorktree,
} from "./workspace.js";

export interface DelegateTaskInput {
  readonly db: KernelDb;
  readonly engine: SessionEngine;
  readonly parentThread: Thread;
  readonly parentPolicy?: RunPolicy;
  readonly workspacePath: string;
  readonly title: string;
  readonly prompt: string;
  readonly policy?: RunPolicy;
  readonly isolated?: boolean;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: SseEvent) => void;
}

export interface DelegateTaskResult {
  readonly thread: Thread;
  readonly replyText: string | null;
  readonly status: string;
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
  readonly engine: SessionEngine;
  readonly parentThread: Thread;
  readonly parentPolicy?: RunPolicy;
  readonly workspacePath: string;
  readonly title: string;
  readonly candidates: readonly CandidateSpec[];
  readonly verifyCommand?: { command: string; args?: string[] };
  readonly policy?: RunPolicy;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: SseEvent) => void;
}

export interface CompareCandidatesResult {
  readonly decisionCard: DecisionCard;
  readonly meta: CompareCandidatesMetadata;
}

/**
 * Policy inheritance rule: children can only monotonically tighten policy:
 * - readOnly: OR (once true, always true)
 * - allowedTools: strict intersection (empty array stays [], never widens to undefined)
 * - deniedTools: union
 * - writableGlobs: monotonic intersection (disjoint patterns prune to [])
 * - maxTurns / timeoutMs: Math.min
 * - orchestrator: always false (no grandchild unbounded delegation)
 */
export function mergeChildPolicy(parent: RunPolicy, requested?: RunPolicy): RunPolicy {
  const timeoutMs =
    parent.timeoutMs !== undefined && requested?.timeoutMs !== undefined
      ? Math.min(parent.timeoutMs, requested.timeoutMs)
      : (requested?.timeoutMs ?? parent.timeoutMs);
  const maxTurns =
    parent.maxTurns !== undefined && requested?.maxTurns !== undefined
      ? Math.min(parent.maxTurns, requested.maxTurns)
      : (requested?.maxTurns ?? parent.maxTurns);
  const readOnly = Boolean(parent.readOnly || requested?.readOnly);

  let allowedTools: string[] | undefined;
  if (parent.allowedTools !== undefined && requested?.allowedTools !== undefined) {
    const reqSet = new Set(requested.allowedTools);
    allowedTools = parent.allowedTools.filter((t) => reqSet.has(t));
  } else if (parent.allowedTools !== undefined) {
    allowedTools = [...parent.allowedTools];
  } else if (requested?.allowedTools !== undefined) {
    allowedTools = [...requested.allowedTools];
  }

  let deniedTools: string[] | undefined;
  if (parent.deniedTools !== undefined || requested?.deniedTools !== undefined) {
    deniedTools = [...new Set([...(parent.deniedTools ?? []), ...(requested?.deniedTools ?? [])])];
  }

  const writableGlobs = intersectWritableGlobs(parent.writableGlobs, requested?.writableGlobs);

  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(deniedTools !== undefined ? { deniedTools } : {}),
    ...(writableGlobs !== undefined ? { writableGlobs } : {}),
    readOnly,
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
        ? systemClock.timer(() => {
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

  try {
    const execWorkspace = worktreePath ?? input.workspacePath;
    const res = await input.engine.runTurn({
      threadId,
      workspacePath: execWorkspace,
      inputText: input.prompt,
      policy: childPolicy,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    if (worktreePath && baseRef) {
      const wtSnap = await snapshotIsolatedWorktree(input.workspacePath, worktreePath, threadId);
      const diffRes = await diffRefs(input.workspacePath, baseRef, wtSnap.commitSha);
      input.db.updateThreadRefs(threadId, { headRef: wtSnap.commitSha }, Date.now());
      return {
        thread: input.db.getThread(threadId) ?? childThread,
        replyText: res.replyText,
        status: res.run.status,
        changedFiles: diffRes.changedFiles,
        diff: diffRes.diff,
        stats: diffRes.stats,
        snapshotRef: wtSnap.commitSha,
      };
    }

    return {
      thread: childThread,
      replyText: res.replyText,
      status: res.run.status,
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

  const decisionId = `dec_cmp_${randomUUID().slice(0, 8)}`;
  const baseSnap = await createSnapshot(
    input.workspacePath,
    input.parentThread.id,
    `cmp-${decisionId}`,
  );
  const baseRef = baseSnap.commitSha;
  const effectiveParent = input.parentPolicy ?? input.parentThread.defaultPolicy;
  const baseChildPolicy = mergeChildPolicy(effectiveParent, input.policy);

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
          );
          snapshotRef = wtSnap.commitSha;
          const diffRes = await diffRefs(input.workspacePath, baseRef, snapshotRef);
          diff = diffRes.diff;
          stats = diffRes.stats;
          changedFiles = diffRes.changedFiles;
          input.db.updateThreadRefs(threadId, { headRef: snapshotRef }, Date.now());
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
    meta: meta as unknown as Record<string, unknown>,
  };

  return { decisionCard, meta };
}

/**
 * Resolves a persisted `compare_candidates` decision directly from `DecisionCard.meta`
 * (survives full process restarts with zero in-memory Map state):
 * - Applies the winning candidate snapshot ref back to main workspace (checking dirty conflicts).
 * - Creates a fresh checkpoint snapshot after applying.
 * - Cleans up `refs/desk/candidates/<decisionId>/*` ONLY on explicit discard or successful apply.
 *   On merge conflict, candidate refs are preserved so the user can fix conflicts and retry.
 */
export async function resolveCompareDecision(params: {
  decisionId: string;
  optionId: string;
  threadId: string;
  meta: CompareCandidatesMetadata;
}): Promise<{ ok: boolean; conflicts: string[]; appliedRef?: string; checkpointRef?: string }> {
  const { meta } = params;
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
