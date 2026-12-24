import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExecutionJob, ExecutionTraceSummary } from "../shared/protocol.js";
import { normalizeWorkspaceRelPath } from "../shared/workspace-path.js";
import { createKernelApp, type KernelAppInstance } from "./app.js";
import { compareCandidates } from "./collaboration/delegation.js";
import { grantModuleStorage } from "./core/capabilities.js";
import { createSpawnTurn } from "./core/execution.js";
import { createDeterministicGate, flushMicrotasks } from "./infra/sim-harness.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "./infra/virtual-clock.js";
import { createSchedulesModule, SCHEDULE_TABLES } from "./schedules/module.js";
import { GLOBAL_THREAD_ID } from "./secretary/module.js";
import { subtaskTools } from "./tools/subtask-tools.js";
import { createSnapshot, rmSafeSync } from "./workspace.js";

function makeTempDir(prefix = "fp-app-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function trackApp(inst: KernelAppInstance): KernelAppInstance {
  let closed = false;
  onTestFinished(async () => {
    if (!closed) {
      closed = true;
      await inst.close();
    }
  });
  return {
    ...inst,
    async close() {
      if (!closed) {
        closed = true;
        await inst.close();
      }
    },
  };
}

function sseTextResponse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function sseToolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  const payload = [
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

describe("M2.1 HTTP app, delegation, compare_candidates, and schedules", () => {
  const TOKEN = "test-secret-token";
  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

  it("enforces Bearer auth, Cache-Control: no-store, and rejects NUL/lone-surrogate JSON with 400", async () => {
    const ws = makeTempDir();
    const dbPath = path.join(ws, ".desk", "test.sqlite");
    const inst = trackApp(
      createKernelApp({
        dbPath,
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async () => sseTextResponse("ok"),
      }),
    );

    const unauth = await inst.app.request("/api/state");
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("no-store");

    const okRes = await inst.app.request("/api/state", { headers: auth });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");

    const nulRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: '{"title":"bad\\u0000name"}'.replace("\\u0000", "\0"),
    });
    expect(nulRes.status).toBe(400);

    const surrRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: '{"title":"bad\\uD800surr"}',
    });
    expect(surrRes.status).toBe(400);
  });

  it("creates topic, runs turn with checkpoint, rewinds files+context, and edits RULES/MEMORY", async () => {
    const ws = makeTempDir();
    writeFileSync(path.join(ws, "README.md"), "# Original\n", "utf8");
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async () => sseTextResponse("done"),
      }),
    );

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Demo", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic, thread } = (await topicRes.json()) as {
      topic: { id: string };
      thread: { id: string };
    };

    // Update RULES.md and MEMORY.md via human endpoints
    const rulesRes = await inst.app.request(`/api/topics/${topic.id}/rules`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ scope: "workspace", content: "No force push." }),
    });
    expect(rulesRes.status).toBe(200);
    expect(readFileSync(path.join(ws, ".desk", "RULES.md"), "utf8")).toBe("No force push.");

    const msgRes = await inst.app.request(`/api/threads/${thread.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "hello" }),
    });
    expect(msgRes.status).toBe(200);

    const listRes = await inst.app.request(`/api/threads/${thread.id}/messages`, { headers: auth });
    const { messages } = (await listRes.json()) as {
      messages: Array<{ id: number; checkpointRef: string | null }>;
    };
    const cpMsg = messages.find((m) => m.checkpointRef);
    expect(cpMsg).toBeDefined();

    // Mutate file then rewind
    writeFileSync(path.join(ws, "README.md"), "# Dirty\n", "utf8");
    const rewindRes = await inst.app.request(`/api/threads/${thread.id}/rewind`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ messageId: cpMsg?.id, mode: "files_and_context" }),
    });
    expect(rewindRes.status).toBe(200);
    expect(readFileSync(path.join(ws, "README.md"), "utf8")).toBe("# Original\n");
  });

  it("supports delegate_task policy tightening and compare_candidates universal DecisionCard apply", async () => {
    const ws = makeTempDir();
    writeFileSync(path.join(ws, "calc.js"), "export const v = 0;\n", "utf8");
    await createSnapshot(ws, "parent", "init");

    let callIdx = 0;
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async (_url, init) => {
          const body = String(init.body ?? "");
          // Candidate 1 writes v = 1; Candidate 2 writes v = 2; subsequent tool results return text
          if (body.includes('"role":"tool"')) {
            return sseTextResponse("updated");
          }
          if (body.includes("CANDIDATE_A")) {
            return sseToolCallResponse(`c_${callIdx++}`, "write_project_file", {
              path: "calc.js",
              content: "export const v = 1;\n",
            });
          }
          if (body.includes("CANDIDATE_B")) {
            return sseToolCallResponse(`c_${callIdx++}`, "write_project_file", {
              path: "calc.js",
              content: "export const v = 2;\n",
            });
          }
          return sseToolCallResponse(`c_${callIdx++}`, "write_project_file", {
            path: "calc.js",
            content: "export const v = 99;\n",
          });
        },
      }),
    );

    const parent = inst.db.getThread("global");
    expect(parent).toBeTruthy();
    if (!parent) return;

    // Parent is readOnly -> delegate cannot escalate write
    const delegateTool = subtaskTools[0]!;
    const delToolRes = await delegateTool.execute(
      { title: "Readonly check", prompt: "try write", readOnly: false },
      {
        db: inst.db,
        threadId: parent.id,
        runId: "run_test_ro",
        workspacePath: ws,
        policy: parent.defaultPolicy,
        signal: new AbortController().signal,
        delegationDepth: 0,
        spawnTurn: createSpawnTurn({
          badge: "subtask",
          db: inst.db,
          getJobs: () => inst.jobs,
          callerPolicy: parent.defaultPolicy,
        }),
      },
      { fail: (content, code) => ({ content, isError: true, errorCode: code }) },
    );
    const delRes = JSON.parse(delToolRes.content) as { changedFiles: string[] };
    expect(delRes.changedFiles).toEqual([]);
    expect(readFileSync(path.join(ws, "calc.js"), "utf8")).toBe("export const v = 0;\n");

    // Non-readOnly parent runs compare_candidates across 2 isolated worktrees
    const writableParent = inst.db.upsertThread({
      ...parent,
      id: "parent-write",
      defaultPolicy: { readOnly: false },
    });
    const cmp = await compareCandidates({
      db: inst.db,
      engine: inst.engine,
      parentThread: writableParent,
      workspacePath: ws,
      title: "Pick calc value",
      candidates: [
        { id: "cand_a", label: "Candidate A", prompt: "CANDIDATE_A" },
        { id: "cand_b", label: "Candidate B", prompt: "CANDIDATE_B" },
      ],
    });
    expect(cmp.decisionCard.blocks.some((b) => b.kind === "diff")).toBe(true);
    expect(cmp.decisionCard.options).toHaveLength(3); // A, B, Discard

    // Park decision on a run and resolve via universal HTTP endpoint
    const run = inst.db.insertRun({
      id: "run_cmp_1",
      threadId: writableParent.id,
      status: "waiting_decision",
      policy: {},
      decision: cmp.decisionCard,
      usage: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    });
    const resolveRes = await inst.app.request(`/api/runs/${run.id}/decision`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ optionId: "cand_b" }),
    });
    expect(resolveRes.status).toBe(200);
    expect(readFileSync(path.join(ws, "calc.js"), "utf8")).toBe("export const v = 2;\n");

    // Candidate metadata persists git ref (no leaked local worktree path)
    for (const c of cmp.meta.candidates) {
      expect(c.ref).toMatch(/^refs\/desk\/candidates\//);
    }
  });

  it("persists compare_candidates DecisionCard across full app restart and applies winner", async () => {
    const tmpRoot = makeTempDir();
    const ws = path.join(tmpRoot, "ws");
    const dbPath = path.join(tmpRoot, "desk.sqlite");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "calc.js"), "export const v = 0;\n", "utf8");
    await createSnapshot(ws, "parent", "init");

    let callIdx = 0;
    const app1 = trackApp(
      createKernelApp({
        dbPath,
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async (_url, init) => {
          const body = String(init.body ?? "");
          if (body.includes('"role":"tool"')) return sseTextResponse("done");
          const val = body.includes("CAND_A") ? 10 : 20;
          return sseToolCallResponse(`r_${callIdx++}`, "write_project_file", {
            path: "calc.js",
            content: `export const v = ${val};\n`,
          });
        },
      }),
    );
    const parent = app1.db.upsertThread({
      id: "parent-restart",
      title: "Restart parent",
      defaultPolicy: { readOnly: false },
    });
    const cmp = await compareCandidates({
      db: app1.db,
      engine: app1.engine,
      parentThread: parent,
      workspacePath: ws,
      title: "Restart compare",
      candidates: [
        { id: "opt_a", label: "A", prompt: "CAND_A" },
        { id: "opt_b", label: "B", prompt: "CAND_B" },
      ],
    });
    app1.db.insertRun({
      id: "run_restart_cmp",
      threadId: parent.id,
      status: "waiting_decision",
      policy: {},
      decision: cmp.decisionCard,
      usage: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    });
    // Simulate full process restart
    await app1.close();

    const app2 = trackApp(
      createKernelApp({
        dbPath,
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
      }),
    );
    const res = await app2.app.request("/api/runs/run_restart_cmp/decision", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ optionId: "opt_b" }),
    });
    expect(res.status).toBe(200);
    expect(readFileSync(path.join(ws, "calc.js"), "utf8")).toBe("export const v = 20;\n");
  });

  it("auto-continues ask_user decision with human selection and original policy", async () => {
    const ws = makeTempDir();
    const capturedPolicies: string[] = [];
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async (_url, init) => {
          const body = String(init.body ?? "");
          capturedPolicies.push(body);
          if (body.includes("opt_continue")) {
            return sseTextResponse("FOLLOWUP_COMPLETED");
          }
          return sseToolCallResponse("ask_1", "ask_user", {
            title: "Confirm",
            markdown: "Pick one",
            options: [{ id: "opt_continue", label: "Continue" }],
          });
        },
      }),
    );
    const th = inst.db.upsertThread({
      id: "th_ask",
      title: "Ask thread",
      defaultPolicy: { readOnly: true },
    });
    const first = await inst.engine.runTurn({
      threadId: th.id,
      workspacePath: ws,
      inputText: "start",
      policy: { readOnly: true },
    });
    expect(first.run.status).toBe("waiting_decision");

    const res = await inst.app.request(`/api/runs/${first.run.id}/decision`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ optionId: "opt_continue", text: "go ahead" }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      replyText: string | null;
      continuedRun: { policy: { readOnly?: boolean } } | null;
    };
    expect(json.replyText).toBe("FOLLOWUP_COMPLETED");
    expect(json.continuedRun?.policy.readOnly).toBe(true);
  });

  it("recovers orphan running runs on disk SQLite restart and blocks traversal paths", async () => {
    expect(normalizeWorkspaceRelPath("a/../b.txt").ok).toBe(false);

    const tmpRoot = makeTempDir();
    const dbPath = path.join(tmpRoot, "orphan.sqlite");
    const app1 = trackApp(
      createKernelApp({
        dbPath,
        accessToken: TOKEN,
        defaultWorkspacePath: tmpRoot,
        disableScheduleRunner: true,
      }),
    );
    app1.db.insertRun({
      id: "run_orphan",
      threadId: "global",
      status: "running",
      policy: {},
      decision: null,
      usage: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
    });
    await app1.close();

    const app2 = trackApp(
      createKernelApp({
        dbPath,
        accessToken: TOKEN,
        defaultWorkspacePath: tmpRoot,
        disableScheduleRunner: true,
      }),
    );
    expect(app2.db.getRun("run_orphan")?.status).toBe("failed");
  });

  it("does not add unignored .env files into .git/objects in a real git repo", async () => {
    const ws = makeTempDir();
    execFileSync("git", ["init"], { cwd: ws, stdio: "ignore" });
    writeFileSync(path.join(ws, "app.ts"), "export const ok = true;\n", "utf8");
    writeFileSync(path.join(ws, ".env"), "SECRET_KEY=topsecret\n", "utf8");

    const snap = await createSnapshot(ws, "th_env", "env-check");
    const treeFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", snap.commitSha], {
      cwd: ws,
      encoding: "utf8",
    });
    expect(treeFiles).toContain("app.ts");
    expect(treeFiles).not.toContain(".env");
  });

  it("deduplicates schedules by workspace tree digest", async () => {
    const ws = makeTempDir();
    writeFileSync(path.join(ws, "a.txt"), "v1\n", "utf8");
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async () => sseTextResponse("checked"),
      }),
    );

    inst.db.upsertTopic({
      id: "top_s",
      title: "Sched Topic",
      workspacePath: ws,
    });
    const schedulesMod = createSchedulesModule({
      spawnTurn: createSpawnTurn({
        badge: "schedules",
        db: inst.db,
        getJobs: () => inst.jobs,
      }),
      db: grantModuleStorage(
        inst.db,
        "schedules",
        SCHEDULE_TABLES,
        "transaction",
        "afterCommit",
        "getTopic",
        "getThread",
        "upsertThread",
      ),
      autoStart: false,
      trackInFlight: (p) => p,
    });
    onTestFinished(() => schedulesMod.close?.());
    schedulesMod.start?.();

    const sch = schedulesMod.manager.create({
      topicId: "top_s",
      title: "Digest check",
      prompt: "check changes",
      kind: "interval",
      intervalMs: 60_000,
    });

    const first = await schedulesMod.manager.runNow(sch.id, { dedupeByDigest: true });
    expect(first.triggered).toBe(true);

    const second = await schedulesMod.manager.runNow(sch.id, { dedupeByDigest: true });
    expect(second.triggered).toBe(false);
    expect(second.skippedReason).toBe("workspace_unchanged");

    writeFileSync(path.join(ws, "a.txt"), "v2\n", "utf8");
    const third = await schedulesMod.manager.runNow(sch.id, { dedupeByDigest: true });
    expect(third.triggered).toBe(true);
  });

  it("serializes concurrent HTTP /api/decisions/:id/resolve and Secretary answer_decision_on_behalf so strictly 1 wins and approved tool runs once", async () => {
    const ws = makeTempDir("fp-race-dec-");
    let turnNum = 0;
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async (_url, init) => {
          turnNum += 1;
          const body = String(init.body ?? "");
          if (turnNum === 1) {
            return sseToolCallResponse("call_write_1", "write_project_file", {
              path: "approved-once.txt",
              content: "executed once\n",
            });
          }
          expect(body).toContain("Approved tool");
          return sseTextResponse("Tool execution confirmed.");
        },
      }),
    );

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        title: "Race Topic",
        workspacePath: ws,
        defaultPolicy: { requireApprovalFor: ["write_project_file"] },
      }),
    });
    expect(topicRes.status).toBe(201);
    const { thread } = (await topicRes.json()) as { thread: { id: string } };

    // Pause thread on tool_approval decision
    const firstTurn = await inst.engine.runTurn({
      threadId: thread.id,
      workspacePath: ws,
      inputText: "Write approved-once.txt",
      policy: { requireApprovalFor: ["write_project_file"] },
    });
    expect(firstTurn.run.status).toBe("waiting_decision");
    const decisionId = firstTurn.decisionCard?.id;
    expect(decisionId).toBeTruthy();

    // Hold the first entrant inside executeApprovedTool so both HTTP and Secretary truly overlap
    const toolEntered = createDeterministicGate<void>();
    const releaseTool = createDeterministicGate<void>();
    let approvedToolExecCount = 0;
    const origExec = inst.engine.executeApprovedTool.bind(inst.engine);
    inst.engine.executeApprovedTool = async (params) => {
      approvedToolExecCount += 1;
      toolEntered.resolve();
      await releaseTool.promise;
      return await origExec(params);
    };

    const httpPromise = inst.app.request(`/api/decisions/${decisionId}/resolve`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ optionId: "approve", answeredBy: "user" }),
    });

    const secPromise = inst.engine.toolRegistry.execute(
      {
        db: inst.db,
        threadId: GLOBAL_THREAD_ID,
        runId: "run_sec_race",
        workspacePath: ws,
        policy: { orchestrator: true, readOnly: true },
        signal: new AbortController().signal,
      },
      "answer_decision_on_behalf",
      {
        decisionId: decisionId!,
        optionId: "approve",
        text: "Secretary approving concurrently",
      },
    );

    await toolEntered.promise;
    await flushMicrotasks(8);
    // While first settlement holds the shared DecisionService lock, approved tool ran only once
    expect(approvedToolExecCount).toBe(1);

    releaseTool.resolve();
    const [httpRes, secRes] = await Promise.all([httpPromise, secPromise]);

    const httpWon = httpRes.status === 200;
    const secWon = !secRes.isError;
    expect(Number(httpWon) + Number(secWon)).toBe(1);

    if (httpWon) {
      expect(secRes.isError).toBe(true);
      expect(secRes.blockedCode).toBe("decision_already_resolved");
    } else {
      expect(httpRes.status).toBe(409);
      const httpErr = (await httpRes.json()) as { error: string };
      expect(httpErr.error).toBe("decision_already_resolved");
    }

    expect(approvedToolExecCount).toBe(1);
    expect(readFileSync(path.join(ws, "approved-once.txt"), "utf8")).toBe("executed once\n");
    expect(inst.db.getDecision(decisionId!)?.status).toBe("resolved");
    expect(inst.db.listPendingDecisions()).toEqual([]);
  });

  it("links message turn -> tool call -> decision -> resolve -> continuation under one traceId with redaction and diagnostics HTTP APIs", async () => {
    const ws = makeTempDir("fp-trace-e2e-");
    writeFileSync(path.join(ws, "README.md"), "# Trace E2E\n", "utf8");
    const clock = createDeterministicVirtualClock(10_000, 1_770_000_000_000);

    let llmStep = 0;
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        clock,
        llmFetch: async () => {
          llmStep += 1;
          clock.advanceByMs(25);
          if (llmStep === 1) {
            return sseToolCallResponse("tc_read_1", "read_project_file", {
              path: "README.md",
              apiKey: "sk-live-secret-999",
              authorization: "Bearer top-secret-token",
            });
          }
          if (llmStep === 2) {
            return sseToolCallResponse("tc_ask_1", "ask_user", {
              title: "Confirm deployment?",
              prompt: "Proceed with release?",
              options: [
                { id: "yes", label: "Yes", tone: "primary" },
                { id: "no", label: "No", tone: "danger" },
              ],
            });
          }
          return sseTextResponse("Deployment confirmed and finished.");
        },
      }),
    );

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Trace Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { thread } = (await topicRes.json()) as { thread: { id: string } };

    // Missing trace / run lookups return 404
    const missingTraceRes = await inst.app.request("/api/traces/tr_does_not_exist", {
      headers: auth,
    });
    expect(missingTraceRes.status).toBe(404);
    expect(await missingTraceRes.json()).toEqual({ error: "Trace not found" });

    const missingRunTraceRes = await inst.app.request("/api/runs/run_does_not_exist/trace", {
      headers: auth,
    });
    expect(missingRunTraceRes.status).toBe(404);
    expect(await missingRunTraceRes.json()).toEqual({ error: "Trace not found" });

    // Initial turn triggers tool call + ask_user decision pause
    const msgRes = await inst.app.request(`/api/threads/${thread.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "Check README and confirm deployment" }),
    });
    expect(msgRes.status).toBe(200);
    const msgBody = (await msgRes.json()) as {
      run: { id: string; status: string };
      decisionCard: { id: string } | null;
      traceId?: string;
    };
    expect(msgBody.run.status).toBe("waiting_decision");
    expect(msgBody.decisionCard?.id).toBeTruthy();
    expect(msgBody.traceId).toMatch(/^tr_[0-9a-f]{16}$/);

    const traceId = msgBody.traceId!;
    const initialRunId = msgBody.run.id;
    const decisionId = msgBody.decisionCard!.id;

    // Query trace before decision resolution
    const pausedTraceRes = await inst.app.request(`/api/traces/${traceId}`, { headers: auth });
    expect(pausedTraceRes.status).toBe(200);
    const pausedTrace = (await pausedTraceRes.json()) as ExecutionTraceSummary;
    expect(pausedTrace.traceId).toBe(traceId);
    expect(pausedTrace.terminalStatus).toBe("waiting_decision");

    // Advance clock and resolve decision -> continuation run must share the exact same traceId
    clock.advanceByMs(100);
    const resolveRes = await inst.app.request(`/api/decisions/${decisionId}/resolve`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ optionId: "yes", answeredBy: "operator" }),
    });
    expect(resolveRes.status).toBe(200);
    const resolveBody = (await resolveRes.json()) as {
      ok: boolean;
      continuedRun: { id: string; status: string } | null;
      replyText: string | null;
    };
    expect(resolveBody.ok).toBe(true);
    expect(resolveBody.continuedRun?.status).toBe("completed");
    expect(resolveBody.replyText).toBe("Deployment confirmed and finished.");
    const continuedRunId = resolveBody.continuedRun!.id;

    // Query via GET /api/traces/:traceId AND GET /api/runs/:id/trace for both initial and continued runs
    const byTraceRes = await inst.app.request(`/api/traces/${traceId}`, { headers: auth });
    const byInitialRunRes = await inst.app.request(`/api/runs/${initialRunId}/trace`, {
      headers: auth,
    });
    const byContRunRes = await inst.app.request(`/api/runs/${continuedRunId}/trace`, {
      headers: auth,
    });
    expect(byTraceRes.status).toBe(200);
    expect(byInitialRunRes.status).toBe(200);
    expect(byContRunRes.status).toBe(200);

    const traceById = (await byTraceRes.json()) as ExecutionTraceSummary;
    const traceByInitialRun = (await byInitialRunRes.json()) as ExecutionTraceSummary;
    const traceByContRun = (await byContRunRes.json()) as ExecutionTraceSummary;

    expect(traceByInitialRun).toEqual(traceById);
    expect(traceByContRun).toEqual(traceById);
    expect(traceById.traceId).toBe(traceId);
    expect(traceById.terminalStatus).toBe("completed");
    expect(traceById.totalDurationMs).toBeGreaterThan(0);

    // Strictly monotonic seq [1..N]
    expect(traceById.events.map((e) => e.seq)).toEqual(traceById.events.map((_e, idx) => idx + 1));

    // Causal event sequence across initial run, tool calls, decision lifecycle, and continuation job/run
    const eventTypes = traceById.events.map((e) => e.eventType);
    expect(eventTypes).toEqual([
      "run.started",
      "tool.started",
      "tool.completed",
      "tool.started",
      "tool.completed",
      "decision.created",
      "run.waiting_decision",
      "decision.resolved",
      "job.submitted",
      "job.started",
      "run.started",
      "run.completed",
      "job.completed",
    ]);

    // Non-negative durationMs on all timed events, and positive on runs/decisions where clock advanced
    for (const evt of traceById.events) {
      if (evt.durationMs !== null) {
        expect(evt.durationMs).toBeGreaterThanOrEqual(0);
      }
    }
    const completedRunEvent = traceById.events.find((e) => e.eventType === "run.completed");
    expect(completedRunEvent?.runId).toBe(continuedRunId);
    expect(completedRunEvent?.durationMs).toBeGreaterThan(0);

    const decisionResolvedEvent = traceById.events.find((e) => e.eventType === "decision.resolved");
    expect(decisionResolvedEvent?.decisionId).toBe(decisionId);
    expect(decisionResolvedEvent?.durationMs).toBeGreaterThan(0);

    // Sensitive keys in tool arguments must be redacted and raw secrets must never appear
    const serialized = JSON.stringify(traceById);
    expect(serialized).not.toContain("sk-live-secret-999");
    expect(serialized).not.toContain("top-secret-token");
    const firstToolStarted = traceById.events.find((e) => e.eventType === "tool.started");
    expect(firstToolStarted?.summary.toolName).toBe("read_project_file");
    expect((firstToolStarted?.summary.args as Record<string, unknown>)?.apiKey).toBe("[REDACTED]");
    expect((firstToolStarted?.summary.args as Record<string, unknown>)?.authorization).toBe(
      "[REDACTED]",
    );
  });

  it("propagates parent traceId and records delegation.created / delegation.completed for delegate_task", async () => {
    const ws = makeTempDir("fp-trace-deleg-");
    writeFileSync(path.join(ws, "note.txt"), "hello\n", "utf8");
    const clock = createDeterministicVirtualClock(10_000, 1_770_000_000_000);

    let callCount = 0;
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        clock,
        llmFetch: async (_url, init) => {
          callCount += 1;
          clock.advanceByMs(15);
          const body = String(init.body ?? "");
          if (callCount === 1) {
            return sseToolCallResponse("tc_deleg_1", "delegate_task", {
              title: "Subtask",
              prompt: "CHILD_SUBTASK_PROMPT",
              readOnly: true,
            });
          }
          if (body.includes("CHILD_SUBTASK_PROMPT")) {
            return sseTextResponse("child subtask done");
          }
          return sseTextResponse("parent finished with child result");
        },
      }),
    );

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Deleg Trace Topic", workspacePath: ws }),
    });
    const { thread } = (await topicRes.json()) as { thread: { id: string } };

    const msgRes = await inst.app.request(`/api/threads/${thread.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "Delegate a quick check" }),
    });
    expect(msgRes.status).toBe(200);
    const { traceId, run } = (await msgRes.json()) as { traceId: string; run: { id: string } };
    expect(traceId).toMatch(/^tr_[0-9a-f]{16}$/);

    const traceRes = await inst.app.request(`/api/runs/${run.id}/trace`, { headers: auth });
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as ExecutionTraceSummary;
    expect(trace.traceId).toBe(traceId);
    expect(trace.terminalStatus).toBe("completed");
    const types = trace.events.map((e) => e.eventType);
    expect(types).toContain("delegation.created");
    expect(types).toContain("delegation.completed");
    // Both parent run and child delegated run share the exact same traceId
    const startedRuns = trace.events.filter((e) => e.eventType === "run.started");
    expect(startedRuns).toHaveLength(2);
    expect(startedRuns.every((e) => e.traceId === traceId)).toBe(true);
    expect(startedRuns[1]?.runId).not.toBe(startedRuns[0]?.runId);
  });

  it("exposes GET /api/jobs, GET /api/jobs/:id, POST /api/jobs/:id/cancel, and records job.* events in GET /api/traces/:traceId", async () => {
    const ws = makeTempDir("fp-jobs-http-");
    const clock = createDeterministicVirtualClock(10_000, 1_771_000_000_000);
    const slowTurnEntered = createDeterministicGate<void>();
    const releaseSlowTurn = createDeterministicGate<void>();

    let llmCalls = 0;
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        clock,
        llmFetch: async (_url, init) => {
          llmCalls += 1;
          clock.advanceByMs(10);
          if (llmCalls === 1) {
            return sseTextResponse("quick turn done");
          }
          slowTurnEntered.resolve();
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            if (init.signal?.aborted) {
              resolve();
              return;
            }
            init.signal?.addEventListener("abort", onAbort, { once: true });
            void releaseSlowTurn.promise.then(resolve);
          });
          if (init.signal?.aborted) {
            throw new Error("aborted");
          }
          return sseTextResponse("should not finish");
        },
      }),
    );

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "Jobs HTTP Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { thread } = (await topicRes.json()) as { thread: { id: string } };

    // Unknown job returns 404
    const missingGet = await inst.app.request("/api/jobs/job_missing", { headers: auth });
    expect(missingGet.status).toBe(404);
    expect(await missingGet.json()).toEqual({ error: "Job not found" });

    const missingCancel = await inst.app.request("/api/jobs/job_missing/cancel", {
      method: "POST",
      headers: auth,
    });
    expect(missingCancel.status).toBe(404);

    // 1. Submit a built-in "turn" job and inspect via GET /api/jobs/:id + GET /api/traces/:traceId
    const fastTraceId = "tr_job_http_fast_01";
    const fastSub = inst.jobs.submit({
      traceId: fastTraceId,
      kind: "turn",
      targetThreadId: thread.id,
      payload: {
        threadId: thread.id,
        workspacePath: ws,
        inputText: "Run quick job turn",
      },
    });
    const fastSettled = await inst.jobs.waitForJob(fastSub.job.id);
    expect(fastSettled?.status).toBe("completed");
    expect(fastSettled?.runId).toBeTruthy();

    const getFastRes = await inst.app.request(`/api/jobs/${fastSub.job.id}`, { headers: auth });
    expect(getFastRes.status).toBe(200);
    const { job: inspectedFast } = (await getFastRes.json()) as { job: ExecutionJob };
    expect(inspectedFast.id).toBe(fastSub.job.id);
    expect(inspectedFast.status).toBe("completed");
    expect(inspectedFast.outcome?.replyText).toBe("quick turn done");

    const fastTraceRes = await inst.app.request(`/api/traces/${fastTraceId}`, { headers: auth });
    expect(fastTraceRes.status).toBe(200);
    const fastTrace = (await fastTraceRes.json()) as ExecutionTraceSummary;
    expect(fastTrace.terminalStatus).toBe("completed");
    expect(fastTrace.events.map((e) => e.eventType)).toEqual([
      "job.submitted",
      "job.started",
      "run.started",
      "run.completed",
      "job.completed",
    ]);

    // 2. Submit a slow "turn" job and cancel it via POST /api/jobs/:id/cancel
    const slowTraceId = "tr_job_http_cancel_02";
    const slowSub = inst.jobs.submit({
      traceId: slowTraceId,
      kind: "turn",
      targetThreadId: thread.id,
      payload: {
        threadId: thread.id,
        workspacePath: ws,
        inputText: "Run slow cancellable turn",
      },
    });

    await slowTurnEntered.promise;
    const cancelRes = await inst.app.request(`/api/jobs/${slowSub.job.id}/cancel`, {
      method: "POST",
      headers: auth,
    });
    expect(cancelRes.status).toBe(200);
    const cancelBody = (await cancelRes.json()) as { ok: boolean; job: ExecutionJob };
    expect(cancelBody.ok).toBe(true);
    expect(cancelBody.job.id).toBe(slowSub.job.id);
    expect(cancelBody.job.status).toBe("canceled");
    expect(cancelBody.job.error).toBe("user_canceled");

    releaseSlowTurn.resolve();
    await inst.jobs.waitForIdle();

    // GET /api/jobs supports filtering by status & traceId
    const listCanceledRes = await inst.app.request(
      `/api/jobs?status=canceled&traceId=${slowTraceId}`,
      { headers: auth },
    );
    expect(listCanceledRes.status).toBe(200);
    const { jobs: canceledJobs } = (await listCanceledRes.json()) as { jobs: ExecutionJob[] };
    expect(canceledJobs.map((j) => j.id)).toEqual([slowSub.job.id]);

    const slowTraceRes = await inst.app.request(`/api/traces/${slowTraceId}`, { headers: auth });
    expect(slowTraceRes.status).toBe(200);
    const slowTrace = (await slowTraceRes.json()) as ExecutionTraceSummary;
    const slowTypes = slowTrace.events.map((e) => e.eventType);
    expect(slowTypes).toContain("job.submitted");
    expect(slowTypes).toContain("job.started");
    expect(slowTypes).toContain("job.canceled");
  });

  it("executes approved delegate_task with spawnTurn and still blocks RULES.md via executeApprovedTool", async () => {
    const ws = makeTempDir("fp-approve-delegate-");
    writeFileSync(path.join(ws, "RULES.md"), "immutable owner rule", "utf8");
    let subtaskExecuted = false;
    let step = 0;
    const inst = trackApp(
      createKernelApp({
        dbPath: ":memory:",
        accessToken: TOKEN,
        defaultWorkspacePath: ws,
        disableScheduleRunner: true,
        llmFetch: async (_url, init) => {
          const body = String(init.body ?? "");
          if (body.includes("APPROVED_SUBTASK")) {
            subtaskExecuted = true;
            return sseTextResponse("subtask-succeeded");
          }
          step += 1;
          if (step === 1) {
            return sseToolCallResponse("tc_approve_del", "delegate_task", {
              title: "Approved Child",
              prompt: "APPROVED_SUBTASK",
              readOnly: true,
            });
          }
          return sseTextResponse("parent-finished");
        },
      }),
    );

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ title: "ApproveDelegate", workspacePath: ws }),
    });
    const { thread } = (await topicRes.json()) as { thread: { id: string } };
    inst.db.upsertThread({
      ...inst.db.getThread(thread.id)!,
      defaultPolicy: { requireApprovalFor: ["delegate_task"] },
    });

    const msgRes = await inst.app.request(`/api/threads/${thread.id}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "delegate please" }),
    });
    expect(msgRes.status).toBe(200);
    const msgBody = (await msgRes.json()) as { decisionCard?: { id: string } };
    expect(msgBody.decisionCard?.id).toBeTruthy();

    const resolveRes = await inst.app.request(
      `/api/decisions/${msgBody.decisionCard!.id}/resolve`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ optionId: "approve" }),
      },
    );
    expect(resolveRes.status).toBe(200);
    expect(subtaskExecuted).toBe(true);

    // Direct executeApprovedTool MUST still block RULES.md writes
    const rulesBlocked = await inst.engine.executeApprovedTool({
      threadId: thread.id,
      runId: "run_approve_rules",
      workspacePath: ws,
      policy: {},
      toolName: "write_project_file",
      args: { path: "RULES.md", content: "hacked" },
    });
    expect(rulesBlocked.isError).toBe(true);
    expect(rulesBlocked.blockedCode).toBe("rules_write_forbidden");
    expect(readFileSync(path.join(ws, "RULES.md"), "utf8")).toBe("immutable owner rule");
  });
});
