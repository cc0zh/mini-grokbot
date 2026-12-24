import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DecisionRecord } from "../../shared/protocol.js";
import type { WorkflowRun } from "../../shared/workflow.js";
import { createKernelApp } from "../app.js";
import { sseText, sseTools } from "../http/openai-stream-fixture.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";

const ACTIVE_STEP_STATUSES = new Set(["running", "waiting_decision", "retrying"]);

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("Workflow Contract: KernelApp HTTP, restart recovery, and stop cascades", () => {
  it("survives full KernelApp process restart and resumes via /api/decisions/:id/resolve (approve + reject + idempotent 409)", async () => {
    const tmp = makeTempDir("mgb-wf-http-restart-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "marker.txt"), "initial\n", "utf8");
    const dbPath = path.join(tmp, "desk.sqlite");
    const clock = createDeterministicVirtualClock(10_000, Date.UTC(2026, 6, 1, 0, 0, 0));

    const authHeaders = {
      Authorization: "Bearer tok-wf",
      "Content-Type": "application/json",
    };

    const templateYaml = `
name: release-gate
steps:
  - id: draft
    title: Draft release notes
    kind: agent
    prompt: Draft the release notes
  - id: approve_gate
    title: Release Confirmation
    kind: decision
    prompt: Confirm shipping release
    options:
      - id: approve
        label: Ship Now
        tone: primary
      - id: reject
        label: Reject Release
        tone: danger
  - id: publish
    title: Publish release
    kind: agent
    prompt: Publish the release
`;

    // Boot App Instance #1, start two workflows (one to approve after restart, one to reject after restart)
    const app1 = createKernelApp({
      dbPath,
      accessToken: "tok-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => sseText("drafted release notes"),
    });
    let app1Closed = false;
    onTestFinished(async () => {
      if (!app1Closed) await app1.close();
    });

    const topicRes = await app1.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Release Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const start1Res = await app1.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml, input: "v1.0" }),
    });
    expect(start1Res.status).toBe(201);
    const { run: wfApprove } = (await start1Res.json()) as { run: WorkflowRun };
    expect(wfApprove.status).toBe("waiting_decision");
    expect(wfApprove.decisionId).toBeTruthy();

    const start2Res = await app1.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml, input: "v1.1" }),
    });
    expect(start2Res.status).toBe(201);
    const { run: wfReject } = (await start2Res.json()) as { run: WorkflowRun };
    expect(wfReject.status).toBe("waiting_decision");
    expect(wfReject.decisionId).toBeTruthy();

    // Crash / shutdown App Instance #1 completely
    await app1.close();
    app1Closed = true;
    clock.advanceByMs(5_000);

    // Boot fresh App Instance #2 against the SAME disk SQLite file
    let postRestartLlmCalls = 0;
    const app2 = createKernelApp({
      dbPath,
      accessToken: "tok-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => {
        postRestartLlmCalls += 1;
        return sseText("published successfully after restart");
      },
    });
    onTestFinished(async () => {
      await app2.close();
    });

    // Both paused workflows and their pending decisions MUST survive restart
    const inboxRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    expect(inboxRes.status).toBe(200);
    const { decisions } = (await inboxRes.json()) as { decisions: DecisionRecord[] };
    const decisionIds = decisions.map((d) => d.id);
    expect(decisionIds).toContain(wfApprove.decisionId);
    expect(decisionIds).toContain(wfReject.decisionId);

    // 1. Approve first workflow via HTTP /api/decisions/:id/resolve -> runs `publish` -> completed
    const approveRes = await app2.app.request(`/api/decisions/${wfApprove.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve", text: "LGTM ship it" }),
    });
    expect(approveRes.status).toBe(200);
    expect(postRestartLlmCalls).toBe(1);

    const wfApproveAfterRes = await app2.app.request(`/api/workflows/runs/${wfApprove.id}`, {
      headers: authHeaders,
    });
    expect(wfApproveAfterRes.status).toBe(200);
    const { run: wfApproveAfter } = (await wfApproveAfterRes.json()) as { run: WorkflowRun };
    expect(wfApproveAfter.status).toBe("completed");
    expect(wfApproveAfter.decisionId).toBeNull();
    expect(wfApproveAfter.finishedAt).not.toBeNull();
    expect(wfApproveAfter.steps.every((st) => st.status === "passed")).toBe(true);

    // Double-resolve MUST be rejected with 409 decision_already_resolved
    const dupRes = await app2.app.request(`/api/decisions/${wfApprove.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve" }),
    });
    expect(dupRes.status).toBe(409);

    // 2. Reject second workflow via HTTP /api/decisions/:id/resolve -> canceled with ZERO orphan active steps
    const rejectRes = await app2.app.request(`/api/decisions/${wfReject.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "reject", text: "Aborting release" }),
    });
    expect(rejectRes.status).toBe(200);
    expect(postRestartLlmCalls).toBe(1);

    const wfRejectAfterRes = await app2.app.request(`/api/workflows/runs/${wfReject.id}`, {
      headers: authHeaders,
    });
    expect(wfRejectAfterRes.status).toBe(200);
    const { run: wfRejectAfter } = (await wfRejectAfterRes.json()) as { run: WorkflowRun };
    expect(wfRejectAfter.status).toBe("canceled");
    expect(wfRejectAfter.decisionId).toBeNull();
    expect(wfRejectAfter.finishedAt).not.toBeNull();
    expect(wfRejectAfter.steps.some((st) => ACTIVE_STEP_STATUSES.has(st.status))).toBe(false);
    expect(wfRejectAfter.steps[1]?.status).toBe("canceled");
    expect(wfRejectAfter.steps[2]?.status).toBe("pending");

    // Global inbox MUST now be empty
    const inboxAfterRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    const inboxAfter = (await inboxAfterRes.json()) as { decisions: DecisionRecord[] };
    expect(inboxAfter.decisions).toEqual([]);
  });

  it("pauses workflow when agent step calls ask_user, survives KernelApp restart, and resumes to completed via /api/decisions/:id/resolve", async () => {
    const tmp = makeTempDir("mgb-wf-ask-user-restart-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, "desk.sqlite");
    const clock = createDeterministicVirtualClock(20_000, Date.UTC(2026, 6, 2, 0, 0, 0));
    const authHeaders = {
      Authorization: "Bearer tok-ask-wf",
      "Content-Type": "application/json",
    };

    const templateYaml = `
name: agent-ask-user-wf
steps:
  - id: implement
    title: Implement feature
    kind: agent
    prompt: Ask the user which target environment to configure, then implement it.
  - id: ship
    title: Ship release
    kind: agent
    prompt: Finalize deployment.
`;

    // App Instance #1: agent step calls ask_user -> workflow pauses in waiting_decision
    const app1 = createKernelApp({
      dbPath,
      accessToken: "tok-ask-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () =>
        sseTools([
          {
            name: "ask_user",
            args: {
              title: "Choose deployment environment",
              markdown: "Should we target staging or production?",
              options: [
                { id: "staging", label: "Staging" },
                { id: "prod", label: "Production" },
              ],
            },
          },
        ]),
    });
    let app1Closed = false;
    onTestFinished(async () => {
      if (!app1Closed) await app1.close();
    });

    const topicRes = await app1.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "AskUser WF Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const startRes = await app1.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml }),
    });
    expect(startRes.status).toBe(201);
    const { run: pausedRun } = (await startRes.json()) as { run: WorkflowRun };
    expect(pausedRun.status).toBe("waiting_decision");
    expect(pausedRun.currentStepId).toBe("implement");
    expect(pausedRun.decisionId).toBeTruthy();
    expect(pausedRun.steps[0]?.status).toBe("waiting_decision");
    expect(pausedRun.steps[0]?.decisionId).toBe(pausedRun.decisionId);
    expect(pausedRun.steps[1]?.status).toBe("pending");

    // Simulate full KernelApp restart
    await app1.close();
    app1Closed = true;
    clock.advanceByMs(3_000);

    const postRestartPrompts: string[] = [];
    let postRestartCalls = 0;
    const app2 = createKernelApp({
      dbPath,
      accessToken: "tok-ask-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async (_url, init) => {
        postRestartCalls += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
        postRestartPrompts.push(lastUser?.content ?? "");
        if (postRestartCalls === 1) {
          return sseText("Configured staging environment.");
        }
        return sseText("Deployed to staging.");
      },
    });
    onTestFinished(async () => {
      await app2.close();
    });

    // Pending decision and paused workflow survive restart
    const inboxRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    expect(inboxRes.status).toBe(200);
    const { decisions } = (await inboxRes.json()) as { decisions: DecisionRecord[] };
    expect(decisions.map((d) => d.id)).toContain(pausedRun.decisionId);

    // Resolve the run-bound ask_user decision via universal HTTP endpoint
    const resolveRes = await app2.app.request(`/api/decisions/${pausedRun.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "staging", text: "Start with staging first" }),
    });
    expect(resolveRes.status).toBe(200);
    const resolveBody = (await resolveRes.json()) as {
      ok: boolean;
      decision: DecisionRecord;
      applyResult: { workflowRunId: string; status: string; workflowRun: WorkflowRun } | null;
    };
    expect(resolveBody.ok).toBe(true);
    expect(resolveBody.decision.status).toBe("resolved");
    expect(resolveBody.applyResult?.workflowRunId).toBe(pausedRun.id);
    expect(resolveBody.applyResult?.status).toBe("completed");
    expect(postRestartCalls).toBe(2);
    expect(postRestartPrompts[0]).toContain("Staging");
    expect(postRestartPrompts[0]).toContain("Start with staging first");

    // Verify persisted WorkflowRun converged cleanly to completed
    const afterRes = await app2.app.request(`/api/workflows/runs/${pausedRun.id}`, {
      headers: authHeaders,
    });
    expect(afterRes.status).toBe(200);
    const { run: finalRun } = (await afterRes.json()) as { run: WorkflowRun };
    expect(finalRun.status).toBe("completed");
    expect(finalRun.decisionId).toBeNull();
    expect(finalRun.finishedAt).not.toBeNull();
    expect(finalRun.steps.map((s) => s.status)).toEqual(["passed", "passed"]);

    // Duplicate resolution rejected with 409 & inbox empty
    const dupRes = await app2.app.request(`/api/decisions/${pausedRun.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "staging" }),
    });
    expect(dupRes.status).toBe(409);

    const inboxAfterRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    const inboxAfter = (await inboxAfterRes.json()) as { decisions: DecisionRecord[] };
    expect(inboxAfter.decisions).toEqual([]);
  });

  it("commits workflow_gate decision as resolved in SQLite BEFORE advanceRun starts executing post-gate step", async () => {
    const tmp = makeTempDir("mgb-wf-gate-commit-order-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, "commit-order.sqlite");
    const clock = createDeterministicVirtualClock(30_000, Date.UTC(2026, 6, 3, 0, 0, 0));
    const authHeaders = {
      Authorization: "Bearer tok-order",
      "Content-Type": "application/json",
    };

    let gateDecisionId: string | null = null;
    let wfRunId: string | null = null;
    const observedAtPostGateStart: {
      decision: DecisionRecord | null;
      runStatus: string | null;
      runDecisionId: string | null;
    } = {
      decision: null,
      runStatus: null,
      runDecisionId: null,
    };

    const app = createKernelApp({
      dbPath,
      accessToken: "tok-order",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => {
        if (gateDecisionId) {
          observedAtPostGateStart.decision = app.db.getDecision(gateDecisionId);
        }
        if (wfRunId) {
          const wfRes = await app.app.request(`/api/workflows/runs/${wfRunId}`, {
            headers: authHeaders,
          });
          if (wfRes.status === 200) {
            const { run } = (await wfRes.json()) as { run: WorkflowRun };
            observedAtPostGateStart.runStatus = run.status;
            observedAtPostGateStart.runDecisionId = run.decisionId;
          }
        }
        return sseText("post-gate step completed");
      },
    });
    onTestFinished(async () => {
      await app.close();
    });

    const topicRes = await app.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Commit Order Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const templateYaml = `
name: gate-commit-order
steps:
  - id: approve_gate
    title: Human Gate
    kind: decision
  - id: post_gate
    title: Post Gate Step
    kind: agent
    prompt: Execute after approval
`;

    const startRes = await app.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml }),
    });
    expect(startRes.status).toBe(201);
    const { run: paused } = (await startRes.json()) as { run: WorkflowRun };
    expect(paused.status).toBe("waiting_decision");
    expect(paused.decisionId).toBeTruthy();
    gateDecisionId = paused.decisionId;
    wfRunId = paused.id;

    const resolveRes = await app.app.request(`/api/decisions/${gateDecisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve", text: "Approved!" }),
    });
    expect(resolveRes.status).toBe(200);

    // At the exact moment post_gate began executing, SQLite already had the decision committed as resolved
    expect(observedAtPostGateStart.decision?.status).toBe("resolved");
    expect(observedAtPostGateStart.decision?.resolution?.optionId).toBe("approve");
    expect(observedAtPostGateStart.runStatus).toBe("running");
    expect(observedAtPostGateStart.runDecisionId).toBeNull();

    const finalRes = await app.app.request(`/api/workflows/runs/${paused.id}`, {
      headers: authHeaders,
    });
    const { run: finalRun } = (await finalRes.json()) as { run: WorkflowRun };
    expect(finalRun.status).toBe("completed");

    // Single traceId links workflow gate decision, step events, and post-gate agent run
    expect(finalRun.traceId).toMatch(/^tr_[0-9a-f]{16}$/);
    const traceRes = await app.app.request(`/api/traces/${finalRun.traceId}`, {
      headers: authHeaders,
    });
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as {
      traceId: string;
      terminalStatus: string | null;
      events: Array<{
        seq: number;
        eventType: string;
        durationMs: number | null;
        runId: string | null;
        decisionId: string | null;
      }>;
    };
    expect(trace.traceId).toBe(finalRun.traceId);
    expect(trace.terminalStatus).toBe("completed");
    expect(trace.events.map((e) => e.seq)).toEqual(trace.events.map((_e, idx) => idx + 1));

    const eventTypes = trace.events.map((e) => e.eventType);
    expect(eventTypes).toEqual([
      "job.submitted",
      "job.started",
      "step.started",
      "decision.created",
      "step.waiting_decision",
      "decision.resolved",
      "step.completed",
      "job.submitted",
      "job.started",
      "step.started",
      "job.submitted",
      "job.started",
      "run.started",
      "run.completed",
      "job.completed",
      "step.completed",
      "job.completed",
      "job.completed",
    ]);

    const postGateRunId = finalRun.steps[1]?.runId;
    expect(postGateRunId).toBeTruthy();
    const runTraceRes = await app.app.request(`/api/runs/${postGateRunId}/trace`, {
      headers: authHeaders,
    });
    expect(runTraceRes.status).toBe(200);
    const runTrace = (await runTraceRes.json()) as { traceId: string };
    expect(runTrace.traceId).toBe(finalRun.traceId);
  });

  it("recovers orphan running workflow runs to failed (interrupted_by_restart) on createKernelApp startup while preserving valid waiting_decision runs", async () => {
    const tmp = makeTempDir("mgb-wf-restart-recovery-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, "wf-recovery.sqlite");
    const crashDbPath = path.join(tmp, "wf-recovery-crash.sqlite");
    const clock = createDeterministicVirtualClock(50_000, Date.UTC(2026, 6, 4, 0, 0, 0));
    const authHeaders = {
      Authorization: "Bearer tok-wf-rec",
      "Content-Type": "application/json",
    };

    // Phase 1: Boot app1 and create ALL three real production workflows through HTTP (zero fabricated execution_jobs):
    // 1. A real waiting_decision workflow preserved across restart
    // 2. A real waiting_decision workflow whose decision expires before restart
    // 3. A real running workflow snapshotted mid-step to simulate process crash
    let enteredRunningStep!: () => void;
    const runningStepEntered = new Promise<void>((r) => {
      enteredRunningStep = r;
    });
    let releaseRunningStep!: () => void;
    const runningStepReleased = new Promise<void>((r) => {
      releaseRunningStep = r;
    });
    const app1 = createKernelApp({
      dbPath,
      accessToken: "tok-wf-rec",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async (_url, init) => {
        const body = String(init.body ?? "");
        if (body.includes("Build project")) {
          enteredRunningStep();
          await runningStepReleased;
        }
        return sseText("step completed");
      },
    });

    let waitingWfId: string;
    let waitingDecisionId: string;
    let expiredWfId: string;
    let orphanWfId: string;
    let topicId: string;
    try {
      const topicRes = await app1.app.request("/api/topics", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "WF Recovery Topic", workspacePath: ws }),
      });
      expect(topicRes.status).toBe(201);
      topicId = ((await topicRes.json()) as { topic: { id: string } }).topic.id;

      const gateYaml = `
name: gate-survives-restart
steps:
  - id: confirm
    title: Confirm Release
    kind: decision
  - id: ship
    title: Ship Release
    kind: agent
    prompt: Finalize release
`;
      const startRes = await app1.app.request("/api/workflows/runs", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ topicId, yaml: gateYaml }),
      });
      expect(startRes.status).toBe(201);
      const { run: paused } = (await startRes.json()) as { run: WorkflowRun };
      expect(paused.status).toBe("waiting_decision");
      expect(paused.decisionId).toBeTruthy();
      waitingWfId = paused.id;
      waitingDecisionId = paused.decisionId!;

      // Real waiting_decision workflow whose gate decision expires before restart
      const expStartRes = await app1.app.request("/api/workflows/runs", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          topicId,
          template: {
            name: "expired-gate-wf",
            steps: [{ id: "confirm", title: "Confirm", kind: "decision" }],
          },
        }),
      });
      expect(expStartRes.status).toBe(201);
      const { run: expPaused } = (await expStartRes.json()) as { run: WorkflowRun };
      expect(expPaused.status).toBe("waiting_decision");
      expect(expPaused.decisionId).toBeTruthy();
      expiredWfId = expPaused.id;
      const now = clock.nowMs();
      const expDecision = app1.db.getDecision(expPaused.decisionId!);
      expect(expDecision).not.toBeNull();
      app1.db.upsertDecision({ ...expDecision!, expiresAt: now + 1_000 });

      // Real in-flight running workflow captured mid-step via SQLite disk snapshot (simulates SIGKILL crash)
      const runningReq = app1.app.request("/api/workflows/runs", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          topicId,
          template: {
            name: "orphan-running-wf",
            steps: [
              { id: "build", title: "Build", kind: "agent", prompt: "Build project" },
              { id: "verify", title: "Verify", kind: "verify", command: ["echo", "ok"] },
            ],
          },
        }),
      });
      await runningStepEntered;
      const runsRes = await app1.app.request(`/api/workflows/runs?topicId=${topicId}`, {
        headers: authHeaders,
      });
      expect(runsRes.status).toBe(200);
      const { runs } = (await runsRes.json()) as { runs: WorkflowRun[] };
      const runningRow = runs.find((r) => r.templateName === "orphan-running-wf");
      expect(runningRow?.id).toBeTruthy();
      orphanWfId = runningRow!.id;
      app1.db.snapshotTo(crashDbPath);
      releaseRunningStep();
      await runningReq;
    } finally {
      await app1.close();
    }

    // Phase 2: Advance clock past expiration and restart with a fresh KernelApp on the crash snapshot
    clock.advanceByMs(5_000);
    const restartTime = clock.nowMs();
    const app2 = createKernelApp({
      dbPath: crashDbPath,
      accessToken: "tok-wf-rec",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => sseText("shipped after restart"),
    });
    onTestFinished(async () => {
      await app2.close();
    });

    // 1. Orphan `running` workflow recovered to `failed` with `interrupted_by_restart`
    const orphanRes = await app2.app.request(`/api/workflows/runs/${orphanWfId}`, {
      headers: authHeaders,
    });
    expect(orphanRes.status).toBe(200);
    const { run: recoveredOrphan } = (await orphanRes.json()) as { run: WorkflowRun };
    expect(recoveredOrphan.status).toBe("failed");
    expect(recoveredOrphan.error).toBe("interrupted_by_restart");
    expect(recoveredOrphan.finishedAt).toBe(restartTime);
    expect(recoveredOrphan.steps[0]?.status).toBe("failed");
    expect(recoveredOrphan.steps[0]?.lastError).toBe("interrupted_by_restart");
    expect(recoveredOrphan.steps[1]?.status).toBe("pending");

    // 2. Expired waiting_decision workflow transitioned to `canceled` (`decision_expired`)
    const expiredWfRes = await app2.app.request(`/api/workflows/runs/${expiredWfId}`, {
      headers: authHeaders,
    });
    expect(expiredWfRes.status).toBe(200);
    const { run: recoveredExpired } = (await expiredWfRes.json()) as { run: WorkflowRun };
    expect(recoveredExpired.status).toBe("canceled");
    expect(recoveredExpired.error).toBe("decision_expired");
    expect(recoveredExpired.decisionId).toBeNull();
    expect(recoveredExpired.finishedAt).toBe(restartTime);
    expect(recoveredExpired.steps[0]?.status).toBe("canceled");

    // 3. Valid waiting_decision workflow is PRESERVED and still resolvable after restart
    const preservedRes = await app2.app.request(`/api/workflows/runs/${waitingWfId}`, {
      headers: authHeaders,
    });
    expect(preservedRes.status).toBe(200);
    const { run: preservedWf } = (await preservedRes.json()) as { run: WorkflowRun };
    expect(preservedWf.status).toBe("waiting_decision");
    expect(preservedWf.decisionId).toBe(waitingDecisionId);

    const resolveRes = await app2.app.request(`/api/decisions/${waitingDecisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve" }),
    });
    expect(resolveRes.status).toBe(200);

    const completedRes = await app2.app.request(`/api/workflows/runs/${waitingWfId}`, {
      headers: authHeaders,
    });
    const { run: completedWf } = (await completedRes.json()) as { run: WorkflowRun };
    expect(completedWf.status).toBe("completed");
  });

  it("cascades POST /api/threads/:id/stop to cancel a workflow paused on a thread decision", async () => {
    const tmp = makeTempDir("wf-stop-cascade-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const authHeaders = {
      Authorization: "Bearer tok-wf-stop",
      "Content-Type": "application/json",
    };
    const app = createKernelApp({
      dbPath: ":memory:",
      accessToken: "tok-wf-stop",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async () => sseText("unused"),
    });
    onTestFinished(async () => {
      await app.close();
    });

    const topicRes = await app.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Stop Cascade", workspacePath: ws }),
    });
    const { topic, thread } = (await topicRes.json()) as {
      topic: { id: string };
      thread: { id: string };
    };
    const startRes = await app.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        topicId: topic.id,
        threadId: thread.id,
        template: {
          name: "thread-bound-gate",
          steps: [{ id: "gate", title: "Gate", kind: "decision" }],
        },
      }),
    });
    expect(startRes.status).toBe(201);
    const { run: paused } = (await startRes.json()) as { run: WorkflowRun };
    expect(paused.status).toBe("waiting_decision");
    expect(paused.decisionId).toBeTruthy();

    const stopRes = await app.app.request(`/api/threads/${thread.id}/stop`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { aborted: boolean; canceledDecisions: number };
    expect(stopBody.aborted).toBe(true);
    expect(stopBody.canceledDecisions).toBeGreaterThanOrEqual(1);

    const afterRes = await app.app.request(`/api/workflows/runs/${paused.id}`, {
      headers: authHeaders,
    });
    const { run: afterWf } = (await afterRes.json()) as { run: WorkflowRun };
    expect(afterWf.status).toBe("canceled");
    expect(app.db.getDecision(paused.decisionId!)?.status).toBe("canceled");
  });
});
