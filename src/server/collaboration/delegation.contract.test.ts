import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RunPolicy, Thread } from "../../shared/protocol.js";
import { createKernelApp } from "../app.js";
import type { SpawnScopedRequest, SpawnTurnCapability } from "../core/execution.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "../core/session.js";
import type { KernelDb } from "../db.js";
import { sseText, sseTools } from "../http/openai-stream-fixture.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import type { Clock } from "../infra/timers.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { subtaskTools } from "../tools/subtask-tools.js";
import { ensureWorkspaceRepo, rmSafeSync } from "../workspace.js";
import { compareCandidates, deriveCandidate, resolveCompareDecision } from "./delegation.js";

/** Test-only shim exercising the real base tool `src/server/tools/subtask-tools.ts` (`delegate_task`). */
async function delegateTask(input: {
  readonly db: KernelDb;
  readonly engine: {
    runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
  };
  readonly parentThread: Thread;
  readonly workspacePath: string;
  readonly title: string;
  readonly prompt: string;
  readonly isolated?: boolean;
  readonly policy?: RunPolicy;
  readonly signal?: AbortSignal;
  readonly clock?: Clock;
}) {
  let captured!: CoreRunTurnResult;
  const spawnTurn = (async (req: SpawnScopedRequest) => {
    captured = await input.engine.runTurn({
      threadId: req.threadId,
      workspacePath: req.workspacePath ?? input.workspacePath,
      inputText: req.inputText,
      ...(req.policy ? { policy: req.policy } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      ...(req.traceId ? { traceId: req.traceId } : {}),
      ...(req.parentSpanId ? { parentSpanId: req.parentSpanId } : {}),
    });
    return {
      jobId: "job_test",
      executionId: "exec_test",
      runId: captured.run.id,
      status: captured.outcome.kind,
      decisionId: captured.outcome.kind === "waiting_decision" ? captured.outcome.decisionId : null,
      replyText: captured.replyText,
      effectivePolicy: req.policy ?? {},
      changedFiles: captured.changedFiles,
    };
  }) as unknown as SpawnTurnCapability;
  const clock = input.clock ?? input.db.clock;
  const toolDb = { ...input.db, clock };
  const raw = await subtaskTools[0]!.execute(
    {
      title: input.title,
      prompt: input.prompt,
      isolatedWorktree: Boolean(input.isolated),
      ...(typeof input.policy?.readOnly === "boolean" ? { readOnly: input.policy.readOnly } : {}),
      ...(typeof input.policy?.timeoutMs === "number" ? { timeoutMs: input.policy.timeoutMs } : {}),
    },
    {
      db: toolDb,
      threadId: input.parentThread.id,
      runId: "run_parent_test",
      workspacePath: input.workspacePath,
      policy: input.parentThread.defaultPolicy,
      signal: input.signal ?? new AbortController().signal,
      delegationDepth: 0,
      spawnTurn,
    },
    { fail: (content, code) => ({ content, isError: true, errorCode: code }) },
  );
  const parsed = JSON.parse(raw.content) as {
    threadId: string;
    status: string;
    decisionId: string | null;
    snapshotRef: string | null;
    replyText: string | null;
    changedFiles: string[];
    diff: string;
    stats: { files: number; insertions: number; deletions: number };
  };
  const thread = input.db.getThread(parsed.threadId)!;
  const outcome =
    parsed.snapshotRef && captured?.outcome
      ? {
          ...captured.outcome,
          evidence: {
            ...captured.outcome.evidence,
            changedFiles: parsed.changedFiles,
            snapshotRef: parsed.snapshotRef,
          },
        }
      : captured.outcome;
  return { ...parsed, thread, outcome };
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function initTempGitRepo(prefix: string, initialFiles: Record<string, string>): string {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "contract-test@local.invalid"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Contract Test"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  mkdirSync(path.join(repoDir, "node_modules", "sample-pkg"), { recursive: true });
  writeFileSync(
    path.join(repoDir, "node_modules", "sample-pkg", "index.js"),
    "module.exports = 1;\n",
  );
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

function normalizePathForCompare(p: string): string {
  const resolved = existsSync(p) ? realpathSync.native(p) : path.resolve(p);
  const posix = resolved.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function listGitWorktrees(repoDir: string): string[] {
  const stdout = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
}

function assertZeroLeakedWorktrees(
  mainRepoDir: string,
  observedWorktrees: readonly string[],
): void {
  const gitWorktrees = listGitWorktrees(mainRepoDir);
  expect(gitWorktrees).toHaveLength(1);
  expect(normalizePathForCompare(gitWorktrees[0] ?? "")).toBe(normalizePathForCompare(mainRepoDir));

  for (const wt of observedWorktrees) {
    if (normalizePathForCompare(wt) !== normalizePathForCompare(mainRepoDir)) {
      expect(existsSync(wt)).toBe(false);
    }
  }
}

function listRefsUnder(repoDir: string, prefix: string): string[] {
  const stdout = execFileSync("git", ["for-each-ref", "--format=%(refname)", prefix], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
  return stdout ? stdout.split(/\r?\n/).filter(Boolean) : [];
}

describe("Collaboration & Delegation Contract (createKernelApp)", () => {
  it("handles interleaved delegate_task, compare_candidates, derive_candidate, 409 merge_conflict preservation & retry, and 3-way non-overlapping merge", async () => {
    const ws = initTempGitRepo("mgb-collab-interleave-", {
      "shared.txt": "line1\nline2\nline3\nline4\nline5\n",
      "notes.txt": "base-notes\n",
    });
    await ensureWorkspaceRepo(ws);
    const dbDir = makeTempDir("mgb-collab-db-");
    const clock = createDeterministicVirtualClock();
    const observedWorktrees: string[] = [];

    const inst = createKernelApp({
      dbPath: path.join(dbDir, "collab.sqlite"),
      accessToken: "tok-collab",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages: Array<{ role?: string; content: unknown }>;
        };
        const hasTool = body.messages.some((m) => m.role === "tool");
        const lastUser =
          [...body.messages]
            .reverse()
            .find((m) => m.role === "user")
            ?.content?.toString() ?? "";

        if (!hasTool && lastUser.includes("CAND_CONFLICT_A")) {
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "shared.txt",
                content: "CAND_A_LINE1\nline2\nline3\nline4\nline5\n",
              },
            },
          ]);
        }
        if (!hasTool && lastUser.includes("CAND_CONFLICT_B")) {
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "shared.txt",
                content: "line1\nline2\nline3\nline4\nCAND_B_LINE5\n",
              },
            },
          ]);
        }
        if (!hasTool && lastUser.includes("DELEGATED_ISOLATED")) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "notes.txt", content: "delegated-isolated-change\n" },
            },
          ]);
        }
        if (!hasTool && lastUser.includes("DERIVED_REFINEMENT")) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "notes.txt", content: "derived-refinement-notes\n" },
            },
          ]);
        }
        return sseText("turn-complete");
      },
    });
    onTestFinished(async () => {
      await inst.close();
    });

    const parentThread = inst.db.upsertThread({
      id: "th_parent_proto",
      topicId: null,
      parentThreadId: null,
      title: "Parent Protocol",
      defaultPolicy: { orchestrator: true, writableGlobs: ["**"] },
      createdAt: clock.nowMs(),
      updatedAt: clock.nowMs(),
    });

    const trackingEngine = {
      async runTurn(req: CoreRunTurnRequest) {
        observedWorktrees.push(req.workspacePath);
        return await inst.engine.runTurn(req);
      },
    };

    // 1. Interleaved isolated delegate_task -> must NOT mutate main workspace & must destroy worktree
    const delegated = await delegateTask({
      db: inst.db,
      engine: trackingEngine,
      parentThread,
      workspacePath: ws,
      title: "Isolated Subtask",
      prompt: "DELEGATED_ISOLATED",
      isolated: true,
      clock,
    });
    expect(delegated.status).toBe("completed");
    expect(delegated.changedFiles).toContain("notes.txt");
    expect(readFileSync(path.join(ws, "notes.txt"), "utf8")).toBe("base-notes\n");
    assertZeroLeakedWorktrees(ws, observedWorktrees);

    // 2. compare_candidates (cand_a edits line1; cand_b edits line5)
    const cmp = await compareCandidates({
      db: inst.db,
      engine: trackingEngine,
      parentThread,
      workspacePath: ws,
      title: "Compare A vs B",
      candidates: [
        { id: "cand_a", label: "Candidate A", prompt: "CAND_CONFLICT_A" },
        { id: "cand_b", label: "Candidate B", prompt: "CAND_CONFLICT_B" },
      ],
      clock,
    });
    assertZeroLeakedWorktrees(ws, observedWorktrees);

    const waitingRunId = "run_cmp_proto_1";
    inst.db.insertRun({
      id: waitingRunId,
      threadId: parentThread.id,
      status: "waiting_decision",
      policy: {},
      decision: cmp.decisionCard,
      usage: null,
      error: null,
      startedAt: clock.nowMs(),
      finishedAt: null,
    });

    // 3. Stale-writeback guard: parent workspace receives a newer edit on line1 -> applying cand_a MUST return 409!
    writeFileSync(
      path.join(ws, "shared.txt"),
      "NEWER_PARENT_LINE1\nline2\nline3\nline4\nline5\n",
      "utf8",
    );

    const conflictRes = await inst.app.request(`/api/runs/${waitingRunId}/decision`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-collab",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ optionId: "cand_a" }),
    });
    expect(conflictRes.status).toBe(409);

    // Safety assertions after 409 conflict:
    expect(readFileSync(path.join(ws, "shared.txt"), "utf8")).toBe(
      "NEWER_PARENT_LINE1\nline2\nline3\nline4\nline5\n",
    );
    const runAfterConflict = inst.db.getRun(waitingRunId);
    expect(runAfterConflict?.status).toBe("waiting_decision");
    expect(runAfterConflict?.decision?.status).toBe("pending");
    const refsPrefix = `refs/desk/candidates/${cmp.decisionCard.id}`;
    const survivingRefs = listRefsUnder(ws, refsPrefix);
    expect(survivingRefs).toContain(`${refsPrefix}/cand_a`);
    expect(survivingRefs).toContain(`${refsPrefix}/cand_b`);

    // 4. Derive a child thread from the preserved cand_a ref while conflict is unresolved
    const derived = await deriveCandidate({
      db: inst.db,
      engine: trackingEngine,
      parentThread,
      workspacePath: ws,
      snapshotRef: `${refsPrefix}/cand_a`,
      title: "Refine Cand A",
      prompt: "DERIVED_REFINEMENT",
      isolated: true,
      clock,
    });
    expect(derived.status).toBe("completed");
    expect(derived.thread.defaultPolicy.orchestrator).toBe(false);
    expect(readFileSync(path.join(ws, "notes.txt"), "utf8")).toBe("base-notes\n");
    assertZeroLeakedWorktrees(ws, observedWorktrees);

    // 5. Non-overlapping 3-way merge: applying cand_b (line5) while parent edited line1 merges cleanly
    const mergeRes = await inst.app.request(`/api/runs/${waitingRunId}/decision`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-collab",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ optionId: "cand_b" }),
    });
    expect(mergeRes.status).toBe(200);
    expect(readFileSync(path.join(ws, "shared.txt"), "utf8")).toBe(
      "NEWER_PARENT_LINE1\nline2\nline3\nline4\nCAND_B_LINE5\n",
    );
    expect(inst.db.getRun(waitingRunId)?.status).toBe("completed");
    expect(inst.db.getRun(waitingRunId)?.decision?.status).toBe("resolved");
    expect(listRefsUnder(ws, refsPrefix)).toEqual([]);
    assertZeroLeakedWorktrees(ws, observedWorktrees);

    // 6. Classic conflict -> clear conflict -> retry same candidate succeeds
    const cmp2 = await compareCandidates({
      db: inst.db,
      engine: trackingEngine,
      parentThread,
      workspacePath: ws,
      title: "Conflict Retry",
      candidates: [
        { id: "cand_a", label: "A2", prompt: "CAND_CONFLICT_A" },
        { id: "cand_b", label: "B2", prompt: "CAND_CONFLICT_B" },
      ],
      clock,
    });
    const currentBeforeConflict = readFileSync(path.join(ws, "shared.txt"), "utf8");
    writeFileSync(
      path.join(ws, "shared.txt"),
      "CONFLICTING_TOP\nline2\nline3\nline4\nCAND_B_LINE5\n",
      "utf8",
    );

    const firstAttempt = await resolveCompareDecision({
      decisionId: cmp2.decisionCard.id,
      optionId: "cand_a",
      threadId: parentThread.id,
      meta: cmp2.meta,
      clock,
    });
    expect(firstAttempt.ok).toBe(false);
    expect(firstAttempt.conflicts.length).toBeGreaterThan(0);
    expect(listRefsUnder(ws, `refs/desk/candidates/${cmp2.decisionCard.id}`).length).toBe(2);

    writeFileSync(path.join(ws, "shared.txt"), currentBeforeConflict, "utf8");
    const retryAttempt = await resolveCompareDecision({
      decisionId: cmp2.decisionCard.id,
      optionId: "cand_a",
      threadId: parentThread.id,
      meta: cmp2.meta,
      clock,
    });
    expect(retryAttempt.ok).toBe(true);
    expect(readFileSync(path.join(ws, "shared.txt"), "utf8")).toBe(
      "CAND_A_LINE1\nline2\nline3\nline4\nline5\n",
    );
    expect(listRefsUnder(ws, `refs/desk/candidates/${cmp2.decisionCard.id}`)).toEqual([]);
    assertZeroLeakedWorktrees(ws, observedWorktrees);
  });
});
