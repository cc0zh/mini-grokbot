import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SseEvent } from "../shared/protocol.js";
import { INITIAL_STATE, reduceSseEvent } from "../web/store.js";
import { createKernelApp } from "./app.js";
import { compareCandidates, mergeChildPolicy } from "./collaboration/delegation.js";
import { openKernelDb } from "./db.js";
import { createCompletionEncoder } from "./http/openai-stream-fixture.js";
import { SessionEngine } from "./session.js";
import { executeToolCall, getToolDefinition } from "./tools.js";
import { ensureWorkspaceRepo } from "./workspace.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

function chunksToStream(chunks: Iterable<Uint8Array>): ReadableStream<Uint8Array> {
  const list = [...chunks];
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of list) controller.enqueue(c);
      controller.close();
    },
  });
}

function sseTextResponse(text: string): Response {
  const encode = createCompletionEncoder(
    "test-model",
    `cmp_${Math.random().toString(36).slice(2)}`,
  );
  const chunks = [encode({ content: text }), encode({}, "stop")];
  return new Response(chunksToStream(chunks), {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Stage 1 remediation regression locks", () => {
  it("1. enforces monotonic delegation policy attenuation and blocks readOnly escalation", async () => {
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
    const ws = makeTempDir("fp-policy-ws-");
    try {
      const ctx = {
        db,
        threadId: "t1",
        runId: "r1",
        workspacePath: ws,
        policy: { readOnly: true },
        signal: new AbortController().signal,
        onDelegateTask: async () => ({ content: "should_not_run", isError: false }),
        onCompareCandidates: async () => ({ content: "should_not_run", isError: false }),
      };

      expect(getToolDefinition("compare_candidates")?.declaration.mutates).toBe(true);

      const cmpBlocked = await executeToolCall(ctx, "compare_candidates", {
        title: "Illegal",
        candidates: [
          { id: "a", label: "A", prompt: "a" },
          { id: "b", label: "B", prompt: "b" },
        ],
      });
      expect(cmpBlocked.isError).toBe(true);
      expect(cmpBlocked.blockedCode).toBe("read_only_policy");

      const delBlocked = await executeToolCall(ctx, "delegate_task", {
        prompt: "escalate without readOnly",
      });
      expect(delBlocked.isError).toBe(true);
      expect(delBlocked.blockedCode).toBe("read_only_policy");

      const delAllowed = await executeToolCall(ctx, "delegate_task", {
        prompt: "safe readonly subtask",
        readOnly: true,
      });
      expect(delAllowed.isError).toBe(false);
      expect(delAllowed.content).toBe("should_not_run");
    } finally {
      db.close();
    }
  });

  it("2. emits run.delta.reset on mid-stream TCP EOF retry and reducer clears stale partial text", async () => {
    const db = openKernelDb(":memory:");
    const ws = makeTempDir("fp-reset-ws-");
    await ensureWorkspaceRepo(ws);
    db.upsertTopic({
      id: "topic_r",
      title: "Reset Test",
      workspacePath: ws,
      createdAt: 1000,
      updatedAt: 1000,
    });
    db.upsertThread({
      id: "th_r",
      topicId: "topic_r",
      parentThreadId: null,
      title: "Main",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      createdAt: 1000,
      updatedAt: 1000,
    });

    const events: SseEvent[] = [];
    let calls = 0;
    const engine = new SessionEngine({
      db,
      baseUrl: "https://mock.local/v1",
      apiKey: "k",
      model: "m",
      retryBaseMs: 1,
      retryRandom: () => 0.5,
      onEvent: (ev) => events.push(ev),
      llmFetch: async () => {
        calls += 1;
        if (calls === 1) {
          const encode = createCompletionEncoder("m", "eof_1");
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encode({ content: "STALE_PARTIAL_" }));
              controller.error(new Error("unexpected EOF"));
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return sseTextResponse("CLEAN_FINAL_REPLY");
      },
    });

    try {
      const res = await engine.runTurn({
        threadId: "th_r",
        workspacePath: ws,
        inputText: "hello",
        runId: "run_reset_1",
      });
      expect(res.run.status).toBe("completed");
      expect(res.replyText).toBe("CLEAN_FINAL_REPLY");

      // Confirm run.delta.reset sits between the partial delta and clean retry delta
      const resetIdx = events.findIndex((e) => e.type === "run.delta.reset");
      expect(resetIdx).toBeGreaterThan(0);

      // Feed all events into the frontend reducer and confirm zero doubled/stale text
      let state = INITIAL_STATE;
      let peakRunningText = "";
      for (const ev of events) {
        state = reduceSseEvent(state, ev);
        const cur = state.streamingTextByRun.run_reset_1;
        if (cur) peakRunningText = cur;
      }
      expect(peakRunningText).toBe("CLEAN_FINAL_REPLY");
      expect(state.streamingTextByRun.run_reset_1).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("3. auto-compacts on context_overflow (including tool results) and recovers on retry", async () => {
    const db = openKernelDb(":memory:");
    const ws = makeTempDir("fp-overflow-ws-");
    await ensureWorkspaceRepo(ws);
    writeFileSync(path.join(ws, "spec.txt"), "LARGE_SPEC_CONTENT", "utf8");
    db.upsertTopic({
      id: "topic_o",
      title: "Overflow Test",
      workspacePath: ws,
      createdAt: 1000,
      updatedAt: 1000,
    });
    db.upsertThread({
      id: "th_o",
      topicId: "topic_o",
      parentThreadId: null,
      title: "Main",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      createdAt: 1000,
      updatedAt: 1000,
    });

    let call = 0;
    const engine = new SessionEngine({
      db,
      baseUrl: "https://mock.local/v1",
      apiKey: "k",
      model: "m",
      llmFetch: async () => {
        call += 1;
        if (call === 1) {
          const encode = createCompletionEncoder("m", "o_1");
          return new Response(
            chunksToStream([
              encode({
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    type: "function",
                    function: { name: "read_project_file", arguments: '{"path":"spec.txt"}' },
                  },
                ],
              }),
              encode({}, "tool_calls"),
            ]),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (call === 2) {
          return Response.json(
            {
              error: {
                code: "context_length_exceeded",
                message: "maximum context length exceeded",
              },
            },
            { status: 400 },
          );
        }
        return sseTextResponse("RECOVERED_AFTER_COMPACT");
      },
    });

    try {
      const res = await engine.runTurn({
        threadId: "th_o",
        workspacePath: ws,
        inputText: "read and analyze",
      });
      expect(res.run.status).toBe("completed");
      expect(res.failureCode).toBeNull();
      expect(res.replyText).toBe("RECOVERED_AFTER_COMPACT");
      expect(call).toBe(3);

      const updatedThread = db.getThread("th_o");
      expect(updatedThread?.compactedSummary).toBeTruthy();
      expect(updatedThread?.compactedBeforeId).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("4. preserves candidate Git refs on 409 merge_conflict and succeeds on retry after conflict is cleared", async () => {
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
        const encode = createCompletionEncoder("m", "cand");
        const hasToolResult = body.messages.some((m) => (m as { role?: string }).role === "tool");
        if (!hasToolResult) {
          return new Response(
            chunksToStream([
              encode({
                tool_calls: [
                  {
                    index: 0,
                    id: `w_${Math.random().toString(36).slice(2)}`,
                    type: "function",
                    function: {
                      name: "write_project_file",
                      arguments: JSON.stringify({ path: "app.txt", content: target }),
                    },
                  },
                ],
              }),
              encode({}, "tool_calls"),
            ]),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return sseTextResponse(`wrote ${target.trim()}`);
      },
    });

    try {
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
    } finally {
      await inst.close();
    }
  });
});
