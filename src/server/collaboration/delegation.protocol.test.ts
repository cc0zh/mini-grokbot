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
import type { DecisionCard, ExecutionOutcome, Run, RunPolicy } from "../../shared/protocol.js";
import { matchesWritableGlobs } from "../../shared/workspace-path.js";
import { createKernelApp } from "../app.js";
import type { SpawnTurnCapability } from "../core/execution.js";
import {
  evaluateToolPolicyGate,
  intersectRunPolicy,
  type PolicyToolDeclaration,
} from "../core/policy.js";
import {
  type CoreRunTurnRequest,
  type CoreRunTurnResult,
  CoreSessionEngine,
} from "../core/session.js";
import { openKernelDb } from "../db.js";
import { sseText, sseTools } from "../http/openai-stream-fixture.js";
import {
  createDeterministicGate,
  createInterleavingScheduler,
  flushMicrotasks,
  runPropertyTraces,
  type SeededRng,
} from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { subtaskTools } from "../tools/subtask-tools.js";
import { createSnapshot, ensureWorkspaceRepo, rmSafeSync } from "../workspace.js";
import {
  compareCandidates,
  createCollaborationCallbacks,
  deriveCandidate,
  mergeChildPolicy,
  resolveCompareDecision,
} from "./delegation.js";

/** Test-only shim exercising the real base tool `src/server/tools/subtask-tools.ts` (`delegate_task`). */
async function delegateTask(input: {
  readonly db: import("../db.js").KernelDb;
  readonly engine: {
    runTurn(
      req: import("../core/session.js").CoreRunTurnRequest,
    ): Promise<import("../core/session.js").CoreRunTurnResult>;
  };
  readonly parentThread: import("../../shared/protocol.js").Thread;
  readonly workspacePath: string;
  readonly title: string;
  readonly prompt: string;
  readonly isolated?: boolean;
  readonly policy?: import("../../shared/protocol.js").RunPolicy;
  readonly signal?: AbortSignal;
  readonly clock?: import("../infra/timers.js").Clock;
}) {
  let captured!: import("../core/session.js").CoreRunTurnResult;
  const spawnTurn = (async (req: import("../core/execution.js").SpawnScopedRequest) => {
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
  execFileSync("git", ["config", "user.email", "protocol-test@local.invalid"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Protocol Test"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  // Create a local node_modules directory so Windows junction symlink creation + teardown is always exercised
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

function makeStubTurnResult(
  req: CoreRunTurnRequest,
  now: number,
  opts?: {
    readonly status?: Run["status"];
    readonly replyText?: string | null;
    readonly decisionCard?: DecisionCard | null;
  },
): CoreRunTurnResult {
  const status = opts?.status ?? "completed";
  const decisionCard =
    opts?.decisionCard ??
    (status === "waiting_decision"
      ? {
          id: `dec_del_${Math.random().toString(36).slice(2, 10)}`,
          title: "Child approval required",
          blocks: [{ kind: "markdown", text: "Please confirm child action" }],
          options: [
            { id: "approve", label: "Approve", tone: "primary" },
            { id: "reject", label: "Reject", tone: "danger" },
          ],
          status: "pending",
        }
      : null);
  const replyText = opts?.replyText ?? "ok";
  const run: Run = {
    id: `run_del_${Math.random().toString(36).slice(2, 10)}`,
    threadId: req.threadId,
    status,
    policy: req.policy ?? {},
    decision: decisionCard,
    usage: null,
    error: status === "failed" ? "injected_child_error" : null,
    startedAt: now,
    finishedAt: now,
  };
  const evidence = {
    runId: run.id,
    threadId: req.threadId,
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
  };
  let outcome: ExecutionOutcome;
  if (status === "waiting_decision" && decisionCard) {
    outcome = {
      kind: "waiting_decision",
      decisionId: decisionCard.id,
      decision: decisionCard,
      replyText,
      evidence,
    };
  } else if (status === "canceled") {
    outcome = {
      kind: "canceled",
      reason: "aborted",
      replyText,
      evidence,
    };
  } else if (status === "failed") {
    outcome = {
      kind: "failed",
      failureCode: "error",
      error: "injected_child_error",
      retryable: false,
      replyText,
      evidence,
    };
  } else {
    outcome = {
      kind: "completed",
      replyText,
      evidence,
    };
  }
  return {
    run,
    outcome,
    replyText,
    failureCode: status === "failed" ? "error" : status === "canceled" ? "aborted" : null,
    stopReason: status === "failed" ? "error" : status === "canceled" ? "aborted" : "stop",
    livenessReason: null,
    systemPromptHash: "stub-hash",
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    decisionCard,
  };
}

const TOOL_UNIVERSE: readonly PolicyToolDeclaration[] = [
  { name: "read_project_file" },
  { name: "list_project_files" },
  { name: "write_project_file", mutates: true },
  { name: "edit_project_file", mutates: true },
  { name: "run_project_script", mutates: true },
  { name: "web_fetch", requiresNetwork: true },
  { name: "delegate_task", isDelegation: true },
  { name: "compare_candidates", mutates: true, isDelegation: true },
  { name: "orchestrator_control", orchestratorOnly: true },
];

const GLOB_CHOICES: readonly (readonly string[] | null)[] = [
  null,
  [],
  ["**"],
  ["**/*"],
  ["src/**"],
  ["src/core/**"],
  ["src/web/**"],
  ["**/*.ts"],
  ["**/*.test.ts"],
  ["tests/**"],
  ["docs/**"],
  ["src/**", "tests/**"],
  ["src/core/**", "**/*.test.ts"],
];

const PATH_CORPUS: readonly string[] = [
  "src/index.ts",
  "src/core/engine.ts",
  "src/core/engine.test.ts",
  "src/web/App.tsx",
  "src/web/App.test.ts",
  "tests/unit.test.ts",
  "docs/guide.md",
  "README.md",
  "package.json",
];

function sampleOptionalBool(rng: SeededRng): boolean | undefined {
  const roll = rng.int(0, 2);
  if (roll === 0) return undefined;
  return roll === 1;
}

function sampleRandomPolicy(rng: SeededRng): RunPolicy {
  const allToolNames = TOOL_UNIVERSE.map((t) => t.name);
  const pickSubset = (): string[] => {
    const count = rng.int(0, 4);
    const chosen = new Set<string>();
    for (let i = 0; i < count; i += 1) {
      chosen.add(rng.pick(allToolNames));
    }
    return [...chosen];
  };

  const readOnly = sampleOptionalBool(rng);
  const network = sampleOptionalBool(rng);
  const allowDelegation = sampleOptionalBool(rng);
  const orchestrator = sampleOptionalBool(rng);
  const maxTurns = rng.bool(0.6) ? rng.int(1, 20) : undefined;
  const timeoutMs = rng.bool(0.6) ? rng.pick([1_000, 5_000, 15_000, 60_000]) : undefined;
  const allowedTools = rng.bool(0.55) ? pickSubset() : undefined;
  const deniedTools = rng.bool(0.5) ? pickSubset() : undefined;
  const requireApprovalFor = rng.bool(0.4) ? pickSubset() : undefined;
  const writableGlobsRaw = rng.pick(GLOB_CHOICES);
  const writableGlobs = writableGlobsRaw !== null ? [...writableGlobsRaw] : undefined;

  return {
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(allowDelegation !== undefined ? { allowDelegation } : {}),
    ...(orchestrator !== undefined ? { orchestrator } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(deniedTools !== undefined ? { deniedTools } : {}),
    ...(requireApprovalFor !== undefined ? { requireApprovalFor } : {}),
    ...(writableGlobs !== undefined ? { writableGlobs } : {}),
  };
}

function checkMonotonicAttenuation(
  parent: RunPolicy,
  requested: RunPolicy,
  child: RunPolicy,
  opts: { readonly expectOrchestratorStripped: boolean },
): true | string {
  // 1. Orchestrator never escalates; stripped to false in mergeChildPolicy
  if (opts.expectOrchestratorStripped && child.orchestrator !== false) {
    return `Child policy failed to strip orchestrator: got ${String(child.orchestrator)}`;
  }
  if (
    !opts.expectOrchestratorStripped &&
    parent.orchestrator !== true &&
    child.orchestrator === true
  ) {
    return `Orchestrator escalated from parent=${String(parent.orchestrator)} to child=true`;
  }

  // 2. Boolean restrictions are strictly monotonic
  if ((parent.readOnly === true || requested.readOnly === true) && child.readOnly !== true) {
    return `readOnly escalation: parent=${String(parent.readOnly)} req=${String(requested.readOnly)} child=${String(child.readOnly)}`;
  }
  if ((parent.network === false || requested.network === false) && child.network !== false) {
    return `network escalation: parent=${String(parent.network)} req=${String(requested.network)} child=${String(child.network)}`;
  }
  if (
    (parent.allowDelegation === false || requested.allowDelegation === false) &&
    child.allowDelegation !== false
  ) {
    return `allowDelegation escalation: parent=${String(parent.allowDelegation)} req=${String(requested.allowDelegation)} child=${String(child.allowDelegation)}`;
  }

  // 3. Numeric ceilings are strictly non-increasing
  if (
    parent.maxTurns !== undefined &&
    (child.maxTurns === undefined || child.maxTurns > parent.maxTurns)
  ) {
    return `maxTurns escalated: parent=${parent.maxTurns} child=${String(child.maxTurns)}`;
  }
  if (
    requested.maxTurns !== undefined &&
    (child.maxTurns === undefined || child.maxTurns > requested.maxTurns)
  ) {
    return `maxTurns exceeded request: req=${requested.maxTurns} child=${String(child.maxTurns)}`;
  }
  if (
    parent.timeoutMs !== undefined &&
    (child.timeoutMs === undefined || child.timeoutMs > parent.timeoutMs)
  ) {
    return `timeoutMs escalated: parent=${parent.timeoutMs} child=${String(child.timeoutMs)}`;
  }
  if (
    requested.timeoutMs !== undefined &&
    (child.timeoutMs === undefined || child.timeoutMs > requested.timeoutMs)
  ) {
    return `timeoutMs exceeded request: req=${requested.timeoutMs} child=${String(child.timeoutMs)}`;
  }

  // 4. deniedTools and requireApprovalFor are supersets
  for (const denied of [...(parent.deniedTools ?? []), ...(requested.deniedTools ?? [])]) {
    if (!child.deniedTools?.includes(denied)) {
      return `deniedTools dropped "${denied}"`;
    }
  }
  for (const reqApp of [
    ...(parent.requireApprovalFor ?? []),
    ...(requested.requireApprovalFor ?? []),
  ]) {
    if (!child.requireApprovalFor?.includes(reqApp)) {
      return `requireApprovalFor dropped "${reqApp}"`;
    }
  }

  // 5. Semantic tool capability attenuation: allowed(child) ⊆ allowed(parent)
  for (const tool of TOOL_UNIVERSE) {
    const childGate = evaluateToolPolicyGate(tool, child);
    if (childGate.allowed) {
      const parentGate = evaluateToolPolicyGate(tool, parent);
      if (!parentGate.allowed) {
        return `Child allowed tool "${tool.name}" that parent denied (${parentGate.code ?? "denied"})`;
      }
      // Also check requested restrictions (except orchestrator when parent lacked it)
      if (!tool.orchestratorOnly) {
        const reqGate = evaluateToolPolicyGate(tool, requested);
        if (!reqGate.allowed) {
          return `Child allowed tool "${tool.name}" that requested policy denied (${reqGate.code ?? "denied"})`;
        }
      }
    }
  }

  // 6. Empty allowedTools never degrades to undefined
  if (parent.allowedTools !== undefined && parent.allowedTools.length === 0) {
    if (!Array.isArray(child.allowedTools) || child.allowedTools.length !== 0) {
      return `Empty parent.allowedTools widened to ${JSON.stringify(child.allowedTools)}`;
    }
  }

  // 7. Semantic writableGlobs attenuation: matches(p, child) => matches(p, parent) && matches(p, requested)
  for (const candidatePath of PATH_CORPUS) {
    if (matchesWritableGlobs(candidatePath, child.writableGlobs)) {
      if (!matchesWritableGlobs(candidatePath, parent.writableGlobs)) {
        return `writableGlobs escape over parent on "${candidatePath}": parent=${JSON.stringify(parent.writableGlobs)} child=${JSON.stringify(child.writableGlobs)}`;
      }
      if (!matchesWritableGlobs(candidatePath, requested.writableGlobs)) {
        return `writableGlobs escape over requested on "${candidatePath}": req=${JSON.stringify(requested.writableGlobs)} child=${JSON.stringify(child.writableGlobs)}`;
      }
    }
  }

  return true;
}

describe("Parent-Child Collaboration (#3) & Worktree Resource Reclamation (#7)", () => {
  describe("Multi-hop Policy Attenuation (intersectRunPolicy & mergeChildPolicy)", () => {
    it("property traces: proves strict monotonic capability attenuation across arbitrary multi-hop policy chains", async () => {
      interface PolicyChainState {
        readonly rootPolicy: RunPolicy;
        currentChildPolicy: RunPolicy;
        currentIntersectPolicy: RunPolicy;
        lastParentChild: RunPolicy;
        lastParentIntersect: RunPolicy;
        lastRequested: RunPolicy;
        hopCount: number;
      }

      const traceRes = await runPropertyTraces<PolicyChainState, RunPolicy>({
        name: "multi-hop-policy-attenuation",
        baseSeed: "policy-attenuation-v1",
        bounds: { runs: 60, maxSteps: 8 },
        fullBounds: { runs: 250, maxSteps: 12 },
        setup(rng) {
          const root = sampleRandomPolicy(rng);
          return {
            rootPolicy: root,
            currentChildPolicy: root,
            currentIntersectPolicy: root,
            lastParentChild: root,
            lastParentIntersect: root,
            lastRequested: {},
            hopCount: 0,
          };
        },
        nextAction(_state, rng) {
          return sampleRandomPolicy(rng);
        },
        apply(state, requested) {
          const prevChild = state.currentChildPolicy;
          const prevIntersect = state.currentIntersectPolicy;
          const nextChild = mergeChildPolicy(prevChild, requested);
          const nextIntersect = intersectRunPolicy(prevIntersect, requested);
          return {
            ...state,
            lastParentChild: prevChild,
            lastParentIntersect: prevIntersect,
            lastRequested: requested,
            currentChildPolicy: nextChild,
            currentIntersectPolicy: nextIntersect,
            hopCount: state.hopCount + 1,
          };
        },
        invariants: [
          {
            name: "mergeChildPolicy_strict_monotonic_hop",
            check(s) {
              if (s.hopCount === 0) return true;
              return checkMonotonicAttenuation(
                s.lastParentChild,
                s.lastRequested,
                s.currentChildPolicy,
                { expectOrchestratorStripped: true },
              );
            },
          },
          {
            name: "mergeChildPolicy_strict_monotonic_from_root",
            check(s) {
              if (s.hopCount === 0) return true;
              return checkMonotonicAttenuation(s.rootPolicy, {}, s.currentChildPolicy, {
                expectOrchestratorStripped: true,
              });
            },
          },
          {
            name: "intersectRunPolicy_strict_monotonic_hop",
            check(s) {
              if (s.hopCount === 0) return true;
              return checkMonotonicAttenuation(
                s.lastParentIntersect,
                s.lastRequested,
                s.currentIntersectPolicy,
                { expectOrchestratorStripped: false },
              );
            },
          },
          {
            name: "intersectRunPolicy_strict_monotonic_from_root",
            check(s) {
              if (s.hopCount === 0) return true;
              return checkMonotonicAttenuation(s.rootPolicy, {}, s.currentIntersectPolicy, {
                expectOrchestratorStripped: false,
              });
            },
          },
        ],
      });

      expect(traceRes.runsExecuted).toBeGreaterThanOrEqual(60);
      expect(traceRes.totalSteps).toBeGreaterThanOrEqual(480);
    });
  });

  describe("Stale-Writeback Guard, 409 Merge Conflict + Retry, and Interleaved Collaboration", () => {
    it("session-level stale-writeback guard prevents superseded/canceled run from clobbering DB or appending stale replies", async () => {
      const ws = initTempGitRepo("mgb-stale-session-", { "file.txt": "v0\n" });
      const clock = createDeterministicVirtualClock();
      const db = openKernelDb(":memory:", { clock });
      onTestFinished(() => db.close());

      db.upsertTopic({ id: "t_stale", title: "Stale Guard", workspacePath: ws });
      db.upsertThread({ id: "th_parent", topicId: "t_stale", title: "Parent" });

      const scheduler = createInterleavingScheduler();
      let llmCalls = 0;
      const engine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.local/v1",
        apiKey: "k",
        model: "m",
        clock,
        maxRetries: 0,
        llmFetch: async () => {
          llmCalls += 1;
          const callNum = llmCalls;
          await scheduler.pause(`llm_call_${callNum}`);
          return sseText(callNum === 1 ? "STALE_LATE_REPLY" : "FRESH_VALID_REPLY");
        },
      });

      // Start older run and park it inside llmFetch
      const staleRunPromise = engine.runTurn({
        threadId: "th_parent",
        workspacePath: ws,
        runId: "run_old",
        inputText: "old task",
      });
      await scheduler.waitFor("llm_call_1");

      // Externally transition run_old to terminal `canceled` before its stream resolves
      db.updateRun("run_old", {
        status: "canceled",
        error: "superseded_externally",
        finishedAt: clock.nowMs(),
      });

      // Release the stale LLM response
      await scheduler.step("llm_call_1");
      const staleResult = await staleRunPromise;

      // Safety: DB status MUST remain `canceled` and NO stale assistant message may be persisted
      expect(db.getRun("run_old")?.status).toBe("canceled");
      expect(staleResult.run.status).toBe("canceled");
      const messagesAfterStale = db.listActiveMessages("th_parent");
      expect(messagesAfterStale.some((m) => m.content.text?.includes("STALE_LATE_REPLY"))).toBe(
        false,
      );

      // Fresh run proceeds cleanly afterwards
      const freshPromise = engine.runTurn({
        threadId: "th_parent",
        workspacePath: ws,
        runId: "run_new",
        inputText: "fresh task",
      });
      await scheduler.waitFor("llm_call_2");
      await scheduler.step("llm_call_2");
      const freshResult = await freshPromise;

      expect(freshResult.run.status).toBe("completed");
      expect(freshResult.replyText).toBe("FRESH_VALID_REPLY");
      expect(clock.pendingDelays()).toEqual([]);
    });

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
      // (a) Newer parent state was NOT clobbered
      expect(readFileSync(path.join(ws, "shared.txt"), "utf8")).toBe(
        "NEWER_PARENT_LINE1\nline2\nline3\nline4\nline5\n",
      );
      // (b) Run stays waiting_decision & decision stays pending
      const runAfterConflict = inst.db.getRun(waitingRunId);
      expect(runAfterConflict?.status).toBe("waiting_decision");
      expect(runAfterConflict?.decision?.status).toBe("pending");
      // (c) Candidate Git refs SURVIVE 409 conflict intact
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
      // Parent workspace STILL untouched by derived child!
      expect(readFileSync(path.join(ws, "notes.txt"), "utf8")).toBe("base-notes\n");
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      // 5. Non-overlapping 3-way merge: applying cand_b (which only edits line5) while parent edited line1
      //    merges cleanly and preserves BOTH newer parent line1 AND cand_b line5!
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
      // Candidate refs cleaned up after successful apply
      expect(listRefsUnder(ws, refsPrefix)).toEqual([]);
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      // 6. Also verify classic conflict -> clear conflict -> retry same candidate succeeds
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

      // Clear conflict back to base snapshot state and retry -> succeeds & cleans refs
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

  describe("Worktree Resource Reclamation (#7) across apply, reject, error, and abort paths", () => {
    it("reclaims 100% of temporary worktrees and candidate refs across all terminal & failure paths", async () => {
      const ws = initTempGitRepo("mgb-wt-reclaim-", {
        "index.ts": "export const value = 0;\n",
      });
      await ensureWorkspaceRepo(ws);
      const clock = createDeterministicVirtualClock();
      const db = openKernelDb(":memory:", { clock });
      onTestFinished(() => db.close());

      db.upsertTopic({ id: "t_wt", title: "Worktree Reclamation", workspacePath: ws });
      const parentThread = db.upsertThread({
        id: "th_wt_parent",
        topicId: "t_wt",
        title: "WT Parent",
      });

      const observedWorktrees: string[] = [];

      // Path 1: compare_candidates -> discard_all (reject)
      const cmpReject = await compareCandidates({
        db,
        engine: {
          async runTurn(req) {
            observedWorktrees.push(req.workspacePath);
            writeFileSync(
              path.join(req.workspacePath, "index.ts"),
              `// ${req.inputText}\n`,
              "utf8",
            );
            return makeStubTurnResult(req, clock.nowMs());
          },
        },
        parentThread,
        workspacePath: ws,
        title: "Reject Path",
        candidates: [
          { id: "c1", label: "C1", prompt: "c1" },
          { id: "c2", label: "C2", prompt: "c2" },
        ],
        clock,
      });
      assertZeroLeakedWorktrees(ws, observedWorktrees);
      expect(listRefsUnder(ws, `refs/desk/candidates/${cmpReject.decisionCard.id}`)).toHaveLength(
        2,
      );

      const discardRes = await resolveCompareDecision({
        decisionId: cmpReject.decisionCard.id,
        optionId: "discard_all",
        threadId: parentThread.id,
        meta: cmpReject.meta,
        clock,
      });
      expect(discardRes.ok).toBe(true);
      expect(readFileSync(path.join(ws, "index.ts"), "utf8")).toBe("export const value = 0;\n");
      expect(listRefsUnder(ws, `refs/desk/candidates/${cmpReject.decisionCard.id}`)).toEqual([]);
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      // Path 2: error path in delegateTask, compareCandidates (partial throw), and deriveCandidate
      await expect(
        delegateTask({
          db,
          engine: {
            async runTurn(req) {
              observedWorktrees.push(req.workspacePath);
              throw new Error("delegate_turn_exploded");
            },
          },
          parentThread,
          workspacePath: ws,
          title: "Exploding Delegate",
          prompt: "boom",
          isolated: true,
          clock,
        }),
      ).rejects.toThrow("delegate_turn_exploded");
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      let notifications = 0;
      await expect(
        compareCandidates({
          db,
          clock,
          parentThread,
          workspacePath: ws,
          title: "Setup failure",
          engine: {
            async runTurn(req) {
              observedWorktrees.push(req.workspacePath);
              return makeStubTurnResult(req, clock.nowMs());
            },
          },
          candidates: [
            { label: "one", prompt: "one" },
            { label: "two", prompt: "two" },
          ],
          onEvent() {
            if (++notifications === 1) throw Error("setup aborted");
          },
        }),
      ).rejects.toThrow("setup aborted");
      expect(listRefsUnder(ws, "refs/desk/candidates")).toEqual([]);
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      const cmpPartialErr = await compareCandidates({
        db,
        engine: {
          async runTurn(req) {
            observedWorktrees.push(req.workspacePath);
            if (req.inputText === "FAIL_ME") {
              throw new Error("candidate_exploded");
            }
            writeFileSync(
              path.join(req.workspacePath, "index.ts"),
              "export const value = 2;\n",
              "utf8",
            );
            return makeStubTurnResult(req, clock.nowMs());
          },
        },
        parentThread,
        workspacePath: ws,
        title: "Partial Error Path",
        candidates: [
          { id: "good", label: "Good", prompt: "SUCCEED" },
          { id: "bad", label: "Bad", prompt: "FAIL_ME" },
        ],
        clock,
      });
      assertZeroLeakedWorktrees(ws, observedWorktrees);
      // Clean up refs by applying the good candidate
      const applyGood = await resolveCompareDecision({
        decisionId: cmpPartialErr.decisionCard.id,
        optionId: "good",
        threadId: parentThread.id,
        meta: cmpPartialErr.meta,
        clock,
      });
      expect(applyGood.ok).toBe(true);
      expect(readFileSync(path.join(ws, "index.ts"), "utf8")).toBe("export const value = 2;\n");
      expect(listRefsUnder(ws, `refs/desk/candidates/${cmpPartialErr.decisionCard.id}`)).toEqual(
        [],
      );
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      const snap = await createSnapshot(ws, parentThread.id, "derive-err-base", undefined, clock);
      await expect(
        deriveCandidate({
          db,
          engine: {
            async runTurn(req) {
              observedWorktrees.push(req.workspacePath);
              throw new Error("derive_turn_exploded");
            },
          },
          parentThread,
          workspacePath: ws,
          snapshotRef: snap.commitSha,
          title: "Exploding Derive",
          prompt: "boom",
          isolated: true,
          clock,
        }),
      ).rejects.toThrow("derive_turn_exploded");
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      // Path 3: mid-flight abort path across delegateTask & compareCandidates via DeterministicGate + InterleavingScheduler
      const scheduler = createInterleavingScheduler();
      const abortCtrl = new AbortController();
      const delegateEntered = createDeterministicGate<void>();

      const abortedDelegatePromise = delegateTask({
        db,
        engine: {
          async runTurn(req) {
            observedWorktrees.push(req.workspacePath);
            delegateEntered.resolve();
            await new Promise<void>((resolve, reject) => {
              if (req.signal?.aborted) {
                reject(new Error("aborted"));
                return;
              }
              const onAbort = () => reject(new Error("aborted"));
              req.signal?.addEventListener("abort", onAbort, { once: true });
              void scheduler.pause("abort_delegate_turn").then(resolve, reject);
            });
            return makeStubTurnResult(req, clock.nowMs());
          },
        },
        parentThread,
        workspacePath: ws,
        title: "Aborted Delegate",
        prompt: "wait",
        isolated: true,
        signal: abortCtrl.signal,
        clock,
      });

      await delegateEntered.promise;
      // Worktree exists while active
      const activeWt = observedWorktrees.at(-1);
      expect(activeWt && existsSync(activeWt)).toBe(true);

      abortCtrl.abort(new Error("user_aborted"));
      await expect(abortedDelegatePromise).rejects.toThrow("aborted");
      await flushMicrotasks(8);
      assertZeroLeakedWorktrees(ws, observedWorktrees);

      // Abort during compareCandidates
      const cmpAbortCtrl = new AbortController();
      let cmpEnteredCount = 0;
      const bothCandidatesEntered = createDeterministicGate<void>();
      const cmpAbortPromise = compareCandidates({
        db,
        engine: {
          async runTurn(req) {
            observedWorktrees.push(req.workspacePath);
            cmpEnteredCount += 1;
            if (cmpEnteredCount >= 2) bothCandidatesEntered.resolve();
            await new Promise<void>((resolve, reject) => {
              if (req.signal?.aborted) {
                reject(new Error("aborted"));
                return;
              }
              req.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
              void scheduler.pause(`abort_cmp_${req.inputText}`).then(resolve, reject);
            });
            return makeStubTurnResult(req, clock.nowMs());
          },
        },
        parentThread,
        workspacePath: ws,
        title: "Aborted Compare",
        candidates: [
          { id: "a1", label: "A1", prompt: "p1" },
          { id: "a2", label: "A2", prompt: "p2" },
        ],
        signal: cmpAbortCtrl.signal,
        clock,
      });

      await bothCandidatesEntered.promise;
      cmpAbortCtrl.abort(new Error("compare_canceled"));
      const abortedCmpRes = await cmpAbortPromise;
      await resolveCompareDecision({
        decisionId: abortedCmpRes.decisionCard.id,
        optionId: "discard_all",
        threadId: parentThread.id,
        meta: abortedCmpRes.meta,
        clock,
      });
      assertZeroLeakedWorktrees(ws, observedWorktrees);
      expect(observedWorktrees.length).toBeGreaterThanOrEqual(8);
      expect(clock.pendingDelays()).toEqual([]);
    });

    it("property traces: randomized delegation/compare/derive sequences leave zero leaked worktrees or candidate refs", async () => {
      type CollabAction =
        | { readonly kind: "delegate"; readonly fail: boolean }
        | {
            readonly kind: "compare";
            readonly resolution: "apply" | "discard";
            readonly partialFail: boolean;
          }
        | { readonly kind: "derive"; readonly fail: boolean };

      interface CollabTraceState {
        readonly ws: string;
        readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
        readonly db: ReturnType<typeof openKernelDb>;
        readonly parentThread: ReturnType<ReturnType<typeof openKernelDb>["upsertThread"]>;
        readonly observedWorktrees: string[];
        lastSnapshotRef: string;
        opsCompleted: number;
      }

      const traceRes = await runPropertyTraces<CollabTraceState, CollabAction>({
        name: "worktree-reclamation-traces",
        baseSeed: "wt-reclaim-v1",
        bounds: { runs: 4, maxSteps: 5 },
        fullBounds: { runs: 8, maxSteps: 7 },
        async setup() {
          const ws = initTempGitRepo("mgb-wt-trace-", { "data.txt": "init\n" });
          await ensureWorkspaceRepo(ws);
          const clock = createDeterministicVirtualClock();
          const db = openKernelDb(":memory:", { clock });
          db.upsertTopic({ id: "t_tr", title: "Trace", workspacePath: ws });
          const parentThread = db.upsertThread({
            id: "th_tr_parent",
            topicId: "t_tr",
            title: "Trace Parent",
          });
          const baseSnap = await createSnapshot(ws, parentThread.id, "init", undefined, clock);
          return {
            ws,
            clock,
            db,
            parentThread,
            observedWorktrees: [],
            lastSnapshotRef: baseSnap.commitSha,
            opsCompleted: 0,
          };
        },
        nextAction(_s, rng) {
          return rng.pick<CollabAction>([
            { kind: "delegate", fail: rng.bool(0.4) },
            {
              kind: "compare",
              resolution: rng.bool(0.5) ? "apply" : "discard",
              partialFail: rng.bool(0.4),
            },
            { kind: "derive", fail: rng.bool(0.4) },
          ]);
        },
        async apply(s, action) {
          s.clock.advanceByMs(1_000);
          if (action.kind === "delegate") {
            try {
              const res = await delegateTask({
                db: s.db,
                engine: {
                  async runTurn(req) {
                    s.observedWorktrees.push(req.workspacePath);
                    if (action.fail) throw new Error("sim_delegate_fail");
                    writeFileSync(
                      path.join(req.workspacePath, "data.txt"),
                      `del-${s.opsCompleted}\n`,
                      "utf8",
                    );
                    return makeStubTurnResult(req, s.clock.nowMs());
                  },
                },
                parentThread: s.parentThread,
                workspacePath: s.ws,
                title: `Del ${s.opsCompleted}`,
                prompt: "do",
                isolated: true,
                clock: s.clock,
              });
              if (res.snapshotRef) s.lastSnapshotRef = res.snapshotRef;
            } catch {
              // expected when action.fail === true
            }
          } else if (action.kind === "compare") {
            const cmp = await compareCandidates({
              db: s.db,
              engine: {
                async runTurn(req) {
                  s.observedWorktrees.push(req.workspacePath);
                  if (action.partialFail && req.inputText === "B") {
                    throw new Error("sim_cand_fail");
                  }
                  writeFileSync(
                    path.join(req.workspacePath, "data.txt"),
                    `cmp-${s.opsCompleted}-${req.inputText}\n`,
                    "utf8",
                  );
                  return makeStubTurnResult(req, s.clock.nowMs());
                },
              },
              parentThread: s.parentThread,
              workspacePath: s.ws,
              title: `Cmp ${s.opsCompleted}`,
              candidates: [
                { id: "a", label: "A", prompt: "A" },
                { id: "b", label: "B", prompt: "B" },
              ],
              clock: s.clock,
            });
            await resolveCompareDecision({
              decisionId: cmp.decisionCard.id,
              optionId: action.resolution === "apply" ? "a" : "discard_all",
              threadId: s.parentThread.id,
              meta: cmp.meta,
              clock: s.clock,
            });
          } else {
            try {
              const drv = await deriveCandidate({
                db: s.db,
                engine: {
                  async runTurn(req) {
                    s.observedWorktrees.push(req.workspacePath);
                    if (action.fail) throw new Error("sim_derive_fail");
                    writeFileSync(
                      path.join(req.workspacePath, "data.txt"),
                      `drv-${s.opsCompleted}\n`,
                      "utf8",
                    );
                    return makeStubTurnResult(req, s.clock.nowMs());
                  },
                },
                parentThread: s.parentThread,
                workspacePath: s.ws,
                snapshotRef: s.lastSnapshotRef,
                title: `Drv ${s.opsCompleted}`,
                prompt: "refine",
                isolated: true,
                clock: s.clock,
              });
              s.lastSnapshotRef = drv.snapshotRef;
            } catch {
              // expected when action.fail === true
            }
          }
          s.opsCompleted += 1;
          return s;
        },
        teardown(s) {
          s.db.close();
        },
        invariants: [
          {
            name: "zero_leaked_worktrees_after_every_step",
            check(s) {
              const gitWts = listGitWorktrees(s.ws);
              if (gitWts.length !== 1) {
                return `Expected 1 git worktree, found ${gitWts.length}: ${gitWts.join(", ")}`;
              }
              for (const wt of s.observedWorktrees) {
                if (
                  normalizePathForCompare(wt) !== normalizePathForCompare(s.ws) &&
                  existsSync(wt)
                ) {
                  return `Leaked worktree directory still exists: ${wt}`;
                }
              }
              return true;
            },
          },
          {
            name: "zero_leaked_candidate_refs",
            check(s) {
              const refs = listRefsUnder(s.ws, "refs/desk/candidates");
              if (refs.length > 0) {
                return `Leaked candidate refs: ${refs.join(", ")}`;
              }
              return true;
            },
          },
        ],
        liveness: [
          {
            name: "zero_leaked_virtual_timers",
            check: (s) =>
              s.clock.pendingDelays().length === 0 ||
              `Leaked virtual timers: ${JSON.stringify(s.clock.pendingDelays())}`,
          },
        ],
      });

      expect(traceRes.runsExecuted).toBeGreaterThanOrEqual(4);
      expect(traceRes.totalSteps).toBeGreaterThanOrEqual(20);
    }, 120_000);

    it("snapshots isolated worktree, destroys temp worktree, and propagates decisionId & waiting_decision outcome when delegated child pauses for decision", async () => {
      const ws = initTempGitRepo("mgb-wt-del-wait-", { "feature.txt": "base\n" });
      await ensureWorkspaceRepo(ws);
      const clock = createDeterministicVirtualClock();
      const db = openKernelDb(":memory:", { clock });
      onTestFinished(() => db.close());

      db.upsertTopic({ id: "t_wait", title: "Wait Topic", workspacePath: ws });
      const parentThread = db.upsertThread({
        id: "th_wait_parent",
        topicId: "t_wait",
        title: "Wait Parent",
      });

      const observedWorktrees: string[] = [];
      const childDecision: DecisionCard = {
        id: "dec_child_isolated_1",
        title: "Confirm migration?",
        blocks: [{ kind: "markdown", text: "Prepared migration file in isolated worktree." }],
        options: [
          { id: "approve", label: "Approve", tone: "primary" },
          { id: "reject", label: "Reject", tone: "danger" },
        ],
        status: "pending",
      };

      const stubEngine = {
        async runTurn(req: CoreRunTurnRequest) {
          observedWorktrees.push(req.workspacePath);
          writeFileSync(path.join(req.workspacePath, "feature.txt"), "child-wip-before-decision\n");
          return makeStubTurnResult(req, clock.nowMs(), {
            status: "waiting_decision",
            replyText: "Need approval to proceed",
            decisionCard: childDecision,
          });
        },
      };

      const res = await delegateTask({
        db,
        engine: stubEngine,
        parentThread,
        workspacePath: ws,
        title: "Isolated Migration",
        prompt: "Prepare migration",
        isolated: true,
        clock,
      });

      // 1. Valid snapshotRef & diff captured before worktree destruction
      expect(res.snapshotRef).toMatch(/^[0-9a-f]{40}$/);
      expect(res.changedFiles).toContain("feature.txt");
      expect(res.diff).toContain("child-wip-before-decision");
      expect(res.thread.headRef).toBe(res.snapshotRef);

      // 2. waiting_decision status, decisionId, and outcome propagated cleanly
      expect(res.status).toBe("waiting_decision");
      expect(res.decisionId).toBe(childDecision.id);
      expect(res.outcome.kind).toBe("waiting_decision");
      if (res.outcome.kind === "waiting_decision") {
        expect(res.outcome.decisionId).toBe(childDecision.id);
        expect(res.outcome.decision.id).toBe(childDecision.id);
      }
      expect(res.outcome.evidence.snapshotRef).toBe(res.snapshotRef);

      // 3. Temporary isolated worktree MUST be destroyed immediately & main workspace untouched
      assertZeroLeakedWorktrees(ws, observedWorktrees);
      expect(readFileSync(path.join(ws, "feature.txt"), "utf8")).toBe("base\n");
    });
  });
});
