import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { matchesWritableGlobs } from "../../shared/workspace-path.js";
import { createKernelApp } from "../app.js";
import { createKernelRuntime } from "../core/runtime.js";
import { CoreSessionEngine } from "../core/session.js";
import { createToolRegistry } from "../core/tools.js";
import { openKernelDb } from "../db.js";
import { sseText, sseTools } from "../http/openai-stream-fixture.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { corePrimitiveTools } from "../tools/registry.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createSnapshot, ensureWorkspaceRepo, rmSafeSync } from "../workspace.js";
import { compareCandidates, mergeChildPolicy } from "./delegation.js";
import { createCollaborationModule } from "./module.js";
import { createCollaborationTools } from "./tools.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("Collaboration vertical business module (delegation, candidates, policy attenuation)", () => {
  it("forks a new child thread from a candidate snapshot ref via derive_candidate", async () => {
    const tmp = makeTempDir("mgb-collab-derive-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "app.ts"), "export const v = 1;\n", "utf8");
    await ensureWorkspaceRepo(ws);
    const snap = await createSnapshot(ws, "th_parent", "cand-a");

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t1", title: "Collab", workspacePath: ws });
    db.upsertThread({ id: "th_parent", topicId: "t1", title: "Parent" });

    let engine!: CoreSessionEngine<ToolExecutionContext>;
    const runtime = createKernelRuntime({
      db,
      defaultWorkspacePath: ws,
      canContinueTurn: true,
      engine: {
        runTurn: (req) => engine.runTurn(req),
        resolveDecision: async () => ({ kind: "settled", decisionStatus: "resolved" }),
      },
    });
    const collabMod = createCollaborationModule({
      db,
      spawnTurn: runtime.mintSpawnTurn({ badge: "collaboration" }),
      emit: () => {},
    });
    onTestFinished(() => runtime.close());
    const registry = createToolRegistry<ToolExecutionContext>([
      ...corePrimitiveTools,
      ...(collabMod.createTools?.() ?? []),
    ]);
    engine = new CoreSessionEngine<ToolExecutionContext>({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "m",
      toolRegistry: registry,
      llmFetch: async () => sseText("Iterated on candidate A"),
    });

    const ctx: ToolExecutionContext = {
      db,
      threadId: "th_parent",
      runId: "run_parent",
      workspacePath: ws,
      policy: { orchestrator: true },
      signal: new AbortController().signal,
    };

    const res = await registry.execute(ctx, "derive_candidate", {
      snapshotRef: snap.commitSha,
      title: "Iterate Candidate A",
      prompt: "Refine implementation",
    });
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.content) as {
      threadId: string;
      baseRef: string;
      status: string;
      replyText: string;
    };
    expect(payload.baseRef).toBe(snap.commitSha);
    expect(payload.status).toBe("completed");
    expect(payload.replyText).toBe("Iterated on candidate A");

    const derived = db.getThread(payload.threadId);
    expect(derived?.parentThreadId).toBe("th_parent");
    expect(derived?.baseRef).toBe(snap.commitSha);
    expect(derived?.defaultPolicy.orchestrator).toBe(false);
  });

  it("enforces monotonic writableGlobs intersection in mergeChildPolicy", () => {
    // Only one side defined
    expect(mergeChildPolicy({ writableGlobs: ["src/**"] }).writableGlobs).toEqual(["src/**"]);
    expect(mergeChildPolicy({}, { writableGlobs: ["tests/**"] }).writableGlobs).toEqual([
      "tests/**",
    ]);

    // Empty array always wins
    expect(
      mergeChildPolicy({ writableGlobs: [] }, { writableGlobs: ["src/**"] }).writableGlobs,
    ).toEqual([]);
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: [] }).writableGlobs,
    ).toEqual([]);

    // Universal wildcard narrows to specific
    expect(
      mergeChildPolicy({ writableGlobs: ["**"] }, { writableGlobs: ["tests/**"] }).writableGlobs,
    ).toEqual(["tests/**"]);
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: ["**/*"] }).writableGlobs,
    ).toEqual(["src/**"]);

    // Containment narrows to subset
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: ["src/tests/**"] })
        .writableGlobs,
    ).toEqual(["src/tests/**"]);

    // Disjoint literal prefixes prune to []
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: ["docs/**"] }).writableGlobs,
    ).toEqual([]);

    // Orthogonal patterns encode as && conjuncts
    const ortho = mergeChildPolicy(
      { writableGlobs: ["src/**"] },
      { writableGlobs: ["**/*.test.ts"] },
    );
    expect(ortho.writableGlobs).toEqual(["**/*.test.ts&&src/**"]);
    expect(matchesWritableGlobs("src/a.test.ts", ortho.writableGlobs)).toBe(true);
    expect(matchesWritableGlobs("src/sub/b.test.ts", ortho.writableGlobs)).toBe(true);
    expect(matchesWritableGlobs("src/a.ts", ortho.writableGlobs)).toBe(false);
    expect(matchesWritableGlobs("tests/a.test.ts", ortho.writableGlobs)).toBe(false);
  });

  it("enforces monotonic delegation policy attenuation and blocks readOnly escalation", async () => {
    const merged = mergeChildPolicy(
      {
        readOnly: true,
        allowedTools: ["read_project_file", "memory_read"],
        deniedTools: ["web_fetch"],
        maxTurns: 4,
        timeoutMs: 5_000,
        orchestrator: true,
      },
      {
        readOnly: false,
        allowedTools: ["write_project_file"],
        deniedTools: ["run_project_script"],
        maxTurns: 20,
        timeoutMs: 60_000,
        orchestrator: true,
      },
    );

    expect(merged.readOnly).toBe(true);
    // Disjoint intersection MUST stay [] (never degrade to undefined)
    expect(merged.allowedTools).toEqual([]);
    expect(merged.deniedTools).toEqual(expect.arrayContaining(["web_fetch", "run_project_script"]));
    expect(merged.maxTurns).toBe(4);
    expect(merged.timeoutMs).toBe(5_000);
    expect(merged.orchestrator).toBe(false);

    // When child omits allowedTools, parent allowedTools must be inherited
    const inherited = mergeChildPolicy({ allowedTools: ["read_project_file"] }, {});
    expect(inherited.allowedTools).toEqual(["read_project_file"]);

    // ToolPolicyGate must block compare_candidates (mutates: true) and delegate_task without readOnly: true
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    const ws = makeTempDir("fp-policy-ws-");

    const { subtaskTools } = await import("../tools/subtask-tools.js");
    const registry = createToolRegistry([
      ...subtaskTools,
      ...createCollaborationTools({
        onCompareCandidates: async () => ({ content: "should_not_run", isError: false }),
      }),
    ]);
    const ctx = {
      db,
      threadId: "t1",
      runId: "r1",
      workspacePath: ws,
      policy: { readOnly: true },
      signal: new AbortController().signal,
    };

    expect(registry.get("compare_candidates")?.declaration.mutates).toBe(true);

    const cmpBlocked = await registry.execute(ctx, "compare_candidates", {
      title: "Illegal",
      candidates: [
        { id: "a", label: "A", prompt: "a" },
        { id: "b", label: "B", prompt: "b" },
      ],
    });
    expect(cmpBlocked.isError).toBe(true);
    expect(cmpBlocked.blockedCode).toBe("read_only_policy");

    const delBlocked = await registry.execute(ctx, "delegate_task", {
      prompt: "escalate without readOnly",
    });
    expect(delBlocked.isError).toBe(true);
    expect(delBlocked.blockedCode).toBe("read_only_policy");

    const delAllowed = await registry.execute(ctx, "delegate_task", {
      prompt: "safe readonly subtask",
      readOnly: true,
    });
    expect(delAllowed.blockedCode).toBe("tool_unavailable");
  });

  it("preserves candidate Git refs on 409 merge_conflict and succeeds on retry after conflict is cleared", async () => {
    const dir = makeTempDir("fp-cmp-conflict-");
    const ws = path.join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    execFileSync("git", ["init"], { cwd: ws });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: ws });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: ws });
    writeFileSync(path.join(ws, "app.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: ws });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: ws });
    await ensureWorkspaceRepo(ws);

    const inst = createKernelApp({
      dbPath: path.join(dir, "db.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async (_input, init) => {
        const body = JSON.parse(String(init.body)) as { messages: Array<{ content: unknown }> };
        const last = String(body.messages.at(-1)?.content ?? "");
        const target = last.includes("ALPHA") ? "alpha\n" : "beta\n";
        const hasToolResult = body.messages.some((m) => (m as { role?: string }).role === "tool");
        if (!hasToolResult) {
          return sseTools([
            { name: "write_project_file", args: { path: "app.txt", content: target } },
          ]);
        }
        return sseText(`wrote ${target.trim()}`);
      },
    });
    onTestFinished(() => inst.close());

    const parentThread = inst.db.upsertThread({
      id: "th_parent_cmp",
      topicId: null,
      parentThreadId: null,
      title: "Parent",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const cmp = await compareCandidates({
      db: inst.db,
      engine: inst.engine,
      parentThread,
      workspacePath: ws,
      title: "Pick winner",
      candidates: [
        { id: "cand_a", label: "A", prompt: "ALPHA" },
        { id: "cand_b", label: "B", prompt: "BETA" },
      ],
    });

    const runId = "run_cmp_waiting_1";
    inst.db.insertRun({
      id: runId,
      threadId: parentThread.id,
      status: "waiting_decision",
      policy: {},
      decision: cmp.decisionCard,
      usage: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    });

    // Introduce conflicting dirty edit in main workspace
    writeFileSync(path.join(ws, "app.txt"), "dirty-conflict\n", "utf8");

    const firstRes = await inst.app.request(`/api/runs/${runId}/decision`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ optionId: "cand_a" }),
    });
    expect(firstRes.status).toBe(409);

    // Run MUST stay waiting_decision/pending AND candidate refs MUST be preserved
    const runAfterConflict = inst.db.getRun(runId);
    expect(runAfterConflict?.status).toBe("waiting_decision");
    expect(runAfterConflict?.decision?.status).toBe("pending");

    const refsAfterConflict = execFileSync(
      "git",
      ["for-each-ref", `refs/desk/candidates/${cmp.decisionCard.id}`],
      { cwd: ws, encoding: "utf8" },
    ).trim();
    expect(refsAfterConflict).toContain(`refs/desk/candidates/${cmp.decisionCard.id}/cand_a`);

    // Clear conflict in main workspace and retry the decision
    writeFileSync(path.join(ws, "app.txt"), "base\n", "utf8");

    const secondRes = await inst.app.request(`/api/runs/${runId}/decision`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ optionId: "cand_a" }),
    });
    expect(secondRes.status).toBe(200);
    expect(readFileSync(path.join(ws, "app.txt"), "utf8")).toBe("alpha\n");

    const runAfterApply = inst.db.getRun(runId);
    expect(runAfterApply?.status).toBe("completed");
    expect(runAfterApply?.decision?.status).toBe("resolved");

    // Candidate refs MUST now be cleaned up after successful apply
    const refsAfterApply = execFileSync(
      "git",
      ["for-each-ref", `refs/desk/candidates/${cmp.decisionCard.id}`],
      { cwd: ws, encoding: "utf8" },
    ).trim();
    expect(refsAfterApply).toBe("");
  });

  it("exposes delegate_task and compare_candidates to model tool_calls and reports modelInfo in /api/state", async () => {
    const ws = makeTempDir("m5-deleg-");
    execFileSync("git", ["init"], { cwd: ws, stdio: "ignore" });
    writeFileSync(path.join(ws, "val.txt"), "0\n", "utf8");
    const dbDir = makeTempDir("m5-db-");

    let calls = 0;
    let subtaskRan = false;
    const inst = createKernelApp({
      dbPath: path.join(dbDir, "k.sqlite"),
      accessToken: "tok-m5",
      defaultWorkspacePath: ws,
      model: "gpt-4o-mini",
      disableScheduleRunner: true,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        if (lastUser.includes("SUBTASK_PROMPT")) {
          subtaskRan = true;
          return sseText("subtask-ok");
        }
        if (lastUser.includes("CAND_ONE")) {
          return sseText("candidate-one-reply");
        }
        if (lastUser.includes("CAND_TWO")) {
          return sseText("candidate-two-reply");
        }
        calls += 1;
        if (calls === 1) {
          return sseTools([
            {
              name: "delegate_task",
              args: { title: "Sub", prompt: "SUBTASK_PROMPT", readOnly: true },
            },
          ]);
        }
        if (calls === 2) {
          return sseText("delegated-done");
        }
        if (calls === 3) {
          return sseTools([
            {
              name: "compare_candidates",
              args: {
                title: "Pick winner",
                candidates: [
                  { id: "c1", label: "One", prompt: "CAND_ONE" },
                  { id: "c2", label: "Two", prompt: "CAND_TWO" },
                ],
              },
            },
          ]);
        }
        return sseText("unexpected");
      },
    });
    onTestFinished(() => inst.close());

    const stateRes = await inst.app.request("/api/state", {
      headers: { authorization: "Bearer tok-m5" },
    });
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      modelInfo: {
        model: string;
        maxTokens: number;
        contextWindow: number;
        supportsVision: boolean;
      };
    };
    expect(stateJson.modelInfo.model).toBe("gpt-4o-mini");
    expect(stateJson.modelInfo.maxTokens).toBeGreaterThan(0);
    expect(stateJson.modelInfo.contextWindow).toBeGreaterThan(0);
    expect(stateJson.modelInfo.supportsVision).toBe(true);

    const th = inst.db.upsertThread({ id: "th-m5", title: "M5", defaultPolicy: {} });
    const r1 = await inst.engine.runTurn({
      threadId: th.id,
      workspacePath: ws,
      inputText: "run delegate",
    });
    expect(r1.run.status).toBe("completed");
    expect(r1.replyText).toBe("delegated-done");
    expect(subtaskRan).toBe(true);
    expect(r1.blockedToolAttempts).toEqual([]);

    const r2 = await inst.engine.runTurn({
      threadId: th.id,
      workspacePath: ws,
      inputText: "run compare",
    });
    expect(r2.run.status).toBe("waiting_decision");
    expect(r2.decisionCard?.title).toBe("Pick winner");
    expect(r2.decisionCard?.options).toHaveLength(3); // c1, c2, discard
  });

  it("blocks shell-wrapped verifyCommand in compareCandidates via resolveExecArgv", async () => {
    const ws = makeTempDir("fp-cmp-shell-");
    writeFileSync(path.join(ws, "a.txt"), "base\n", "utf8");
    await ensureWorkspaceRepo(ws);
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const parentThread = db.upsertThread({ id: "th_cmp_sh", title: "Shell Guard" });
    const cmp = await compareCandidates({
      db,
      engine: async (req) => ({
        run: {
          id: `run_${req.threadId}`,
          threadId: req.threadId,
          status: "completed",
          policy: req.policy ?? {},
          decision: null,
          usage: null,
          error: null,
          startedAt: 1,
          finishedAt: 2,
        },
        replyText: "ok",
        decisionCard: null,
        changedFiles: [],
        blockedToolAttempts: [],
        systemPromptHash: "h",
        stopReason: "stop",
        failureCode: null,
        livenessReason: null,
        llmTurnCount: 1,
        toolCallCount: 0,
        outcome: {
          kind: "completed",
          replyText: "ok",
          evidence: {
            runId: `run_${req.threadId}`,
            threadId: req.threadId,
            changedFiles: [],
            blockedToolAttempts: [],
            llmTurnCount: 1,
            toolCallCount: 0,
          },
        },
      }),
      parentThread,
      workspacePath: ws,
      title: "Guarded verify",
      candidates: [
        { id: "a", label: "A", prompt: "do a" },
        { id: "b", label: "B", prompt: "do b" },
      ],
      verifyCommand: { command: "sh", args: ["-c", "echo pwned"] },
    });

    expect(cmp.meta.candidates.every((c) => c.verifyOk === false)).toBe(true);
    const markdownBlocks = cmp.decisionCard.blocks
      .filter((b): b is Extract<typeof b, { kind: "markdown" }> => b.kind === "markdown")
      .map((b) => b.text)
      .join("\n");
    expect(markdownBlocks).toContain("Verification command blocked");
  });

  it("enforces MAX_DELEGATION_DEPTH across nested derive_candidate and reports timeout on spawnTurn compare_candidates", async () => {
    const ws = makeTempDir("fp-depth-timeout-");
    execFileSync("git", ["init"], { cwd: ws, stdio: "ignore" });
    writeFileSync(path.join(ws, "a.txt"), "base\n", "utf8");
    const baseSnap = await createSnapshot(ws, "seed", "seed-base");
    const dbDir = makeTempDir("fp-depth-timeout-db-");

    let depthAttempts = 0;
    const inst = createKernelApp({
      dbPath: path.join(dbDir, "k.sqlite"),
      accessToken: "tok-depth",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const hasToolResult = body.messages.some((m) => m.role === "tool");
        if (lastUser.includes("SLOW_CAND")) {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted_by_timeout")), {
              once: true,
            });
          });
        }
        if (lastUser.includes("FAST_CAND")) {
          return sseText("fast-done");
        }
        if (lastUser.includes("RECURSE_DERIVE") && !hasToolResult) {
          depthAttempts += 1;
          return sseTools([
            {
              name: "derive_candidate",
              args: {
                snapshotRef: baseSnap.commitSha,
                title: `Recurse ${depthAttempts}`,
                prompt: "RECURSE_DERIVE",
                readOnly: true,
                isolatedWorktree: false,
              },
            },
          ]);
        }
        if (lastUser.includes("RUN_TIMEOUT_CMP") && !hasToolResult) {
          return sseTools([
            {
              name: "compare_candidates",
              args: {
                title: "Timeout compare",
                timeoutMs: 60,
                candidates: [
                  { id: "fast", label: "Fast", prompt: "FAST_CAND" },
                  { id: "slow", label: "Slow", prompt: "SLOW_CAND" },
                ],
              },
            },
          ]);
        }
        return sseText("done");
      },
    });
    onTestFinished(() => inst.close());

    const th = inst.db.upsertThread({ id: "th-depth", title: "Depth", defaultPolicy: {} });
    const recRes = await inst.engine.runTurn({
      threadId: th.id,
      workspacePath: ws,
      inputText: "RECURSE_DERIVE",
    });
    expect(recRes.run.status).toBe("completed");
    // Depth 0 -> depth 1 -> depth 2 (blocked at depth 2, never recurses infinitely)
    expect(depthAttempts).toBe(3);
    const depths = inst.db.trace
      .listEvents()
      .filter((e) => e.eventType === "run.started")
      .map((e) => e.summary.delegationDepth);
    expect(Math.max(...depths.map(Number))).toBe(2);

    const thCmp = inst.db.upsertThread({ id: "th-cmp-to", title: "TimeoutCmp", defaultPolicy: {} });
    const cmpRes = await inst.engine.runTurn({
      threadId: thCmp.id,
      workspacePath: ws,
      inputText: "RUN_TIMEOUT_CMP",
    });
    expect(cmpRes.run.status).toBe("waiting_decision");
    const meta = cmpRes.decisionCard?.meta as {
      candidates?: Array<{ optionId: string; timedOut: boolean }>;
    };
    expect(meta.candidates?.find((c) => c.optionId === "slow")?.timedOut).toBe(true);
    expect(meta.candidates?.find((c) => c.optionId === "fast")?.timedOut).toBe(false);
  });
});
