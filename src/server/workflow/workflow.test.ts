import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionOutcome, Run, RunPolicy, SseEvent } from "../../shared/protocol.js";
import { createKernelApp } from "../app.js";
import { grantModuleStorage } from "../core/capabilities.js";
import { openPendingDecision } from "../core/decisions.js";
import { createCoreRoutes } from "../core/routes.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "../core/session.js";
import { type KernelDb, openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { systemClock } from "../infra/timers.js";
import { rmSafeSync } from "../workspace.js";
import { workflowDecisions } from "./decision-fixture.js";
import { WorkflowEngine } from "./engine.js";
import { createWorkflowModule } from "./module.js";
import { WORKFLOW_TABLES, workflowData } from "./store.js";
import {
  findWorkflowTemplate,
  loadWorkflowTemplates,
  parseWorkflowTemplateYaml,
} from "./template.js";

const tempDirs: string[] = [];
const openDbs: KernelDb[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackDb(db: KernelDb): KernelDb {
  openDbs.push(db);
  return db;
}

function makeStubTurnResult(
  req: CoreRunTurnRequest,
  opts?: {
    replyText?: string;
    status?: Run["status"];
    failureCode?: CoreRunTurnResult["failureCode"];
    error?: string | null;
  },
): CoreRunTurnResult {
  const now = Date.now();
  const run: Run = {
    id: `run_${Math.random().toString(36).slice(2, 10)}`,
    threadId: req.threadId,
    status: opts?.status ?? "completed",
    policy: req.policy ?? {},
    decision: null,
    usage: null,
    error: opts?.error ?? null,
    startedAt: now,
    finishedAt: now,
  };
  const replyText = opts?.replyText ?? "ok";
  const evidence = {
    runId: run.id,
    threadId: req.threadId,
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
  };
  const outcome: ExecutionOutcome =
    run.status === "failed"
      ? {
          kind: "failed",
          failureCode: opts?.failureCode ?? "error",
          error: opts?.error ?? "failed",
          retryable: false,
          replyText,
          evidence,
        }
      : run.status === "canceled"
        ? {
            kind: "canceled",
            reason: opts?.error ?? "canceled",
            replyText,
            evidence,
          }
        : {
            kind: "completed",
            replyText,
            evidence,
          };
  return {
    run,
    outcome,
    replyText,
    failureCode: opts?.failureCode ?? null,
    stopReason: run.status === "failed" ? "error" : run.status === "canceled" ? "aborted" : "stop",
    livenessReason: null,
    systemPromptHash: "stub-hash",
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    decisionCard: null,
  };
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSafeSync(dir, true);
  }
});

describe("Workflow Module (src/server/workflow/)", () => {
  it("parses and validates YAML templates and loads workspace .desk/workflows/*.yaml", () => {
    const validYaml = `
name: feature-ship
description: Implement, verify, and confirm release
steps:
  - id: implement
    title: Implement feature
    kind: agent
    prompt: Write the implementation
    policy:
      writableGlobs:
        - "src/**"
  - id: test
    title: Run test script
    kind: verify
    command:
      - node
      - -e
      - "process.exit(0)"
    onFail:
      goto: implement
      maxRetries: 2
  - id: approve
    title: Human release gate
    kind: decision
    options:
      - id: approve
        label: Ship
        tone: primary
      - id: reject
        label: Abort
        tone: danger
`;
    const parsed = parseWorkflowTemplateYaml(validYaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.template.name).toBe("feature-ship");
    expect(parsed.template.steps).toHaveLength(3);
    expect(parsed.template.steps[1]?.onFail).toEqual({ goto: "implement", maxRetries: 2 });

    // Rejects unknown onFail.goto
    const badGoto = parseWorkflowTemplateYaml(`
name: bad-goto
steps:
  - id: verify
    title: Check
    kind: verify
    command: ["node", "-e", "process.exit(0)"]
    onFail:
      goto: nonexistent
`);
    expect(badGoto.ok).toBe(false);

    // Rejects shell interpreter in verify command
    const badShell = parseWorkflowTemplateYaml(`
name: bad-shell
steps:
  - id: verify
    title: Shell check
    kind: verify
    command: ["bash", "-c", "echo hi"]
`);
    expect(badShell.ok).toBe(false);

    // Rejects duplicate step IDs
    const dupStep = parseWorkflowTemplateYaml(`
name: dup-steps
steps:
  - id: s1
    title: Step 1
    kind: agent
    prompt: Do A
  - id: s1
    title: Step 2
    kind: agent
    prompt: Do B
`);
    expect(dupStep.ok).toBe(false);

    // Loads *.yaml and *.yml from <workspace>/.desk/workflows/
    const ws = makeTempDir("mgb-wf-tpl-");
    const wfDir = path.join(ws, ".desk", "workflows");
    mkdirSync(wfDir, { recursive: true });
    writeFileSync(path.join(wfDir, "ship.yaml"), validYaml, "utf8");
    writeFileSync(
      path.join(wfDir, "quick.yml"),
      "name: quick-check\nsteps:\n  - id: v1\n    title: Quick\n    kind: verify\n    command: [node, -e, 'process.exit(0)']\n",
      "utf8",
    );
    writeFileSync(path.join(wfDir, "broken.yaml"), "name: broken\nsteps: []\n", "utf8");

    const loaded = loadWorkflowTemplates(ws);
    expect(loaded.templates.map((t) => t.name)).toEqual(["quick-check", "feature-ship"]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]?.file).toBe(".desk/workflows/broken.yaml");
    expect(findWorkflowTemplate(ws, "feature-ship")?.sourcePath).toBe(".desk/workflows/ship.yaml");
  });

  it("executes automatic verification rejection loop (verify fail -> goto agent with failure summary -> retry passes)", async () => {
    const tmp = makeTempDir("mgb-wf-loop-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const db = trackDb(openKernelDb(path.join(tmp, "kernel.sqlite")));

    const topic = db.upsertTopic({
      id: "topic_wf_1",
      title: "Workflow Loop",
      workspacePath: ws,
      defaultPolicy: { network: false, writableGlobs: ["src/**"] },
    });

    const receivedInputs: string[] = [];
    const receivedPolicies: RunPolicy[] = [];
    let attempt = 0;

    const wfModule = createWorkflowModule({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      defaultWorkspacePath: ws,
      engine: {
        async runTurn(req) {
          attempt += 1;
          receivedInputs.push(req.inputText);
          receivedPolicies.push(req.policy ?? {});
          // First attempt writes broken output; second attempt fixes it after seeing verification failure
          writeFileSync(path.join(ws, "status.txt"), attempt === 1 ? "BROKEN" : "PASS", "utf8");
          return makeStubTurnResult(req, { replyText: `Attempt ${attempt} completed` });
        },
      },
    });
    wfModule.initDb?.();

    const parsed = parseWorkflowTemplateYaml(`
name: auto-reject-loop
steps:
  - id: implement
    title: Implement fix
    kind: agent
    prompt: Write status.txt so verification passes.
    policy:
      network: true
      orchestrator: true
      writableGlobs:
        - "**"
  - id: verify
    title: Verify status.txt
    kind: verify
    command:
      - "${process.execPath.replaceAll("\\", "\\\\")}"
      - -e
      - "const fs=require('node:fs'); const v=fs.readFileSync('status.txt','utf8').trim(); if(v!=='PASS'){console.error('Expected PASS, got '+v); process.exit(1);} console.log('VERIFIED_OK');"
    onFail:
      goto: implement
      maxRetries: 2
`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const run = await wfModule.workflowEngine.startRun({
      topicId: topic.id,
      template: parsed.template,
    });

    expect(run.status).toBe("completed");
    expect(run.steps[0]?.attempts).toBe(2);
    expect(run.steps[0]?.status).toBe("passed");
    expect(run.steps[1]?.attempts).toBe(2);
    expect(run.steps[1]?.status).toBe("passed");
    expect(run.steps[1]?.outputSummary).toContain("VERIFIED_OK");

    // Second agent invocation received the automatic verification rejection summary
    expect(receivedInputs).toHaveLength(2);
    expect(receivedInputs[1]).toContain("Automatic verification rejection");
    expect(receivedInputs[1]).toContain("Expected PASS, got BROKEN");

    // Monotonic policy intersection: topic policy ceiling was strictly preserved
    expect(receivedPolicies[0]?.network).toBe(false);
    expect(receivedPolicies[0]?.orchestrator).toBe(false);
    expect(receivedPolicies[0]?.writableGlobs).toEqual(["src/**"]);
  });

  it("fails workflow cleanly when verification retries are exhausted", async () => {
    const tmp = makeTempDir("mgb-wf-exhaust-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const db = trackDb(openKernelDb(path.join(tmp, "kernel.sqlite")));
    const topic = db.upsertTopic({ id: "topic_wf_2", title: "Exhaust", workspacePath: ws });

    const wfModule = createWorkflowModule({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      defaultWorkspacePath: ws,
      engine: {
        async runTurn(req) {
          return makeStubTurnResult(req, { replyText: "tried" });
        },
      },
      verifyRunner: async () => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "always failing",
        summary: "Verification command failed: always failing",
        timedOut: false,
      }),
    });
    wfModule.initDb?.();

    const parsed = parseWorkflowTemplateYaml(`
name: exhaust-test
steps:
  - id: fix
    title: Fix
    kind: agent
    prompt: Fix it
  - id: check
    title: Check
    kind: verify
    command: ["node", "-e", "process.exit(1)"]
    onFail:
      goto: fix
      maxRetries: 1
`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const run = await wfModule.workflowEngine.startRun({
      topicId: topic.id,
      template: parsed.template,
    });

    expect(run.status).toBe("failed");
    expect(run.steps[0]?.attempts).toBe(2);
    expect(run.steps[1]?.attempts).toBe(2);
    expect(run.steps[1]?.status).toBe("failed");
    expect(run.error).toContain("always failing");
  });

  it("pauses at human decision gate, appears in /api/inbox, resumes via /api/decisions/:id/resolve, and survives DB restart", async () => {
    const tmp = makeTempDir("mgb-wf-gate-");
    const dbPath = path.join(tmp, "kernel.sqlite");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });

    const db = trackDb(openKernelDb(dbPath));
    const topic = db.upsertTopic({ id: "topic_gate", title: "Gate Topic", workspacePath: ws });

    const emitted: SseEvent[] = [];
    const agentPrompts: string[] = [];
    const stubEngine = {
      async runTurn(req: CoreRunTurnRequest) {
        agentPrompts.push(req.inputText);
        return makeStubTurnResult(req, { replyText: `Done step #${agentPrompts.length}` });
      },
      async runWithThreadLock<T>(_threadId: string, fn: () => Promise<T>) {
        return await fn();
      },
      resetThreadPrefix() {},
    };

    const wfModule = createWorkflowModule({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      defaultWorkspacePath: ws,
      engine: stubEngine,
      emit: (e) => emitted.push(e),
    });
    wfModule.initDb?.();

    const runtime = workflowDecisions(db, wfModule.workflowEngine);
    onTestFinished(() => runtime.close());
    const api = new Hono();
    const coreRoutes = createCoreRoutes({
      db,
      engine: stubEngine,
      clock: systemClock,
      defaultWorkspacePath: ws,
      listeners: new Set(),
      emit: (e) => emitted.push(e),
      registerThreadAbort() {},
      unregisterThreadAbort() {},
      abortThreadRuns: () => 0,
      trackInFlight: (p) => p,

      decisionService: runtime.decisionService,
    });
    api.route("/api", coreRoutes);
    const wfRoutes = wfModule.createRoutes?.();
    if (wfRoutes) api.route("/api", wfRoutes);

    const yaml = `
name: gated-deploy
steps:
  - id: prepare
    title: Prepare release
    kind: agent
    prompt: Prepare release artifacts
  - id: confirm
    title: Confirm production deploy
    kind: decision
    prompt: Review artifacts before deploying
  - id: deploy
    title: Run deploy
    kind: agent
    prompt: Deploy to production
`;

    // Start via HTTP route with inline YAML
    const startRes = await api.request("http://local/api/workflows/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topicId: topic.id, yaml }),
    });
    expect(startRes.status).toBe(201);
    const { run: pausedRun } = (await startRes.json()) as {
      run: { id: string; status: string; decisionId: string | null };
    };
    expect(pausedRun.status).toBe("waiting_decision");
    expect(pausedRun.decisionId).toBeTruthy();

    // Pending workflow decision appears in global Inbox
    const inboxRes = await api.request("http://local/api/inbox");
    expect(inboxRes.status).toBe(200);
    const { decisions } = (await inboxRes.json()) as {
      decisions: Array<{ id: string; owner: { kind: string; id: string } }>;
    };
    expect(
      decisions.some((d) => d.id === pausedRun.decisionId && d.owner.kind === "workflow"),
    ).toBe(true);

    // Resolve decision via universal /api/decisions/:id/resolve
    const resolveRes = await api.request(
      `http://local/api/decisions/${pausedRun.decisionId}/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optionId: "approve", text: "Ship to prod now!" }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // Inspect workflow run via GET /api/workflows/runs/:id
    const getRes = await api.request(`http://local/api/workflows/runs/${pausedRun.id}`);
    expect(getRes.status).toBe(200);
    const { run: finalRun } = (await getRes.json()) as {
      run: { status: string; steps: Array<{ status: string }> };
    };
    expect(finalRun.status).toBe("completed");
    expect(finalRun.steps.map((s) => s.status)).toEqual(["passed", "passed", "passed"]);
    expect(agentPrompts).toHaveLength(2);
    expect(agentPrompts[1]).toContain("Ship to prod now!");
    expect(emitted.some((e) => e.type === "decision.upsert")).toBe(true);

    // Start a second run and cancel it while waiting at decision gate
    const start2 = await api.request("http://local/api/workflows/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topicId: topic.id, yaml }),
    });
    const { run: pausedRun2 } = (await start2.json()) as {
      run: { id: string; decisionId: string };
    };
    const cancelRes = await api.request(`http://local/api/workflows/runs/${pausedRun2.id}/cancel`, {
      method: "POST",
    });
    expect(cancelRes.status).toBe(200);
    const { run: canceledRun } = (await cancelRes.json()) as { run: { status: string } };
    expect(canceledRun.status).toBe("canceled");
    expect(db.getDecision(pausedRun2.decisionId)?.status).toBe("canceled");

    // Verify clean restart compatibility with workflow_runs table present
    db.close();
    const reopened = trackDb(openKernelDb(dbPath, { moduleTables: WORKFLOW_TABLES }));
    const wfModule2 = createWorkflowModule({
      db: workflowData(
        grantModuleStorage(
          reopened,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(reopened, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      defaultWorkspacePath: ws,
      engine: stubEngine,
    });
    wfModule2.initDb?.();
    const persistedRuns = wfModule2.store.listRuns({ topicId: topic.id });
    expect(persistedRuns).toHaveLength(2);
    expect(persistedRuns.some((r) => r.id === pausedRun.id && r.status === "completed")).toBe(true);
  });

  it("loads templates via HTTP route, launches by templateName, and cancels workflow when decision gate is rejected", async () => {
    const tmp = makeTempDir("mgb-wf-reject-");
    const ws = path.join(tmp, "ws");
    const wfDir = path.join(ws, ".desk", "workflows");
    mkdirSync(wfDir, { recursive: true });
    writeFileSync(
      path.join(wfDir, "gated.yaml"),
      `name: gated-check
description: Requires human approval
steps:
  - id: gate
    title: Approve action
    kind: decision
  - id: after
    title: Should not run on reject
    kind: agent
    prompt: Execute after approval
`,
      "utf8",
    );

    const db = trackDb(openKernelDb(path.join(tmp, "kernel.sqlite")));
    const topic = db.upsertTopic({ id: "topic_rej", title: "Reject Topic", workspacePath: ws });

    let afterRan = false;
    const stubEngine = {
      async runTurn(req: CoreRunTurnRequest) {
        afterRan = true;
        return makeStubTurnResult(req);
      },
      async runWithThreadLock<T>(_threadId: string, fn: () => Promise<T>) {
        return await fn();
      },
      resetThreadPrefix() {},
    };

    const wfModule = createWorkflowModule({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      defaultWorkspacePath: ws,
      engine: stubEngine,
    });
    wfModule.initDb?.();

    const runtime = workflowDecisions(db, wfModule.workflowEngine);
    onTestFinished(() => runtime.close());
    const api = new Hono();
    api.route(
      "/api",
      createCoreRoutes({
        db,
        engine: stubEngine,
        clock: systemClock,
        defaultWorkspacePath: ws,
        listeners: new Set(),
        emit() {},
        registerThreadAbort() {},
        unregisterThreadAbort() {},
        abortThreadRuns: () => 0,
        trackInFlight: (p) => p,

        decisionService: runtime.decisionService,
      }),
    );
    const wfRoutes = wfModule.createRoutes?.();
    if (wfRoutes) api.route("/api", wfRoutes);

    const tplRes = await api.request(`http://local/api/workflows/templates?topicId=${topic.id}`);
    expect(tplRes.status).toBe(200);
    const { templates } = (await tplRes.json()) as { templates: Array<{ name: string }> };
    expect(templates.map((t) => t.name)).toEqual(["gated-check"]);

    const startRes = await api.request("http://local/api/workflows/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topicId: topic.id, templateName: "gated-check" }),
    });
    expect(startRes.status).toBe(201);
    const { run } = (await startRes.json()) as {
      run: { id: string; status: string; decisionId: string };
    };
    expect(run.status).toBe("waiting_decision");

    const rejectRes = await api.request(`http://local/api/decisions/${run.decisionId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "reject", text: "Not ready yet" }),
    });
    expect(rejectRes.status).toBe(200);
    expect(afterRan).toBe(false);

    const listRes = await api.request(`http://local/api/workflows/runs?topicId=${topic.id}`);
    expect(listRes.status).toBe(200);
    const { runs } = (await listRes.json()) as { runs: Array<{ id: string; status: string }> };
    expect(runs[0]?.status).toBe("canceled");
    expect(db.getDecision(run.decisionId)?.status).toBe("canceled");
  });

  it("supports declarative named verifiers (built-in file_exists and custom verifiers) from pure YAML", async () => {
    const tmp = makeTempDir("mgb-wf-verifiers-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const db = trackDb(openKernelDb(":memory:"));

    const topic = db.upsertTopic({ id: "t-ver", title: "Verifiers", workspacePath: ws });
    const yaml = [
      "name: artifact-check",
      "steps:",
      "  - id: produce",
      "    title: Produce artifact",
      "    kind: agent",
      "    prompt: Write dist/out.txt",
      "  - id: check_file",
      "    title: Verify artifact exists",
      "    kind: verify",
      "    verifier: file_exists",
      "    verifierConfig:",
      "      paths:",
      "        - dist/out.txt",
      "    onFail:",
      "      goto: produce",
      "      maxRetries: 2",
      "  - id: check_custom",
      "    title: Custom pure-data verifier",
      "    kind: verify",
      "    verifier: custom_marker",
      "    verifierConfig:",
      "      expected: ready",
    ].join("\n");

    const parsed = parseWorkflowTemplateYaml(yaml, ".desk/workflows/artifact-check.yaml");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    let attempts = 0;
    const engine = new WorkflowEngine({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      executor: {
        async runTurn(req) {
          attempts += 1;
          if (attempts >= 2) {
            mkdirSync(path.join(ws, "dist"), { recursive: true });
            writeFileSync(path.join(ws, "dist", "out.txt"), "ready\n", "utf8");
          }
          return makeStubTurnResult(req, { replyText: `attempt ${attempts}` });
        },
      },
      verifiers: {
        custom_marker: async ({ step }) => {
          const ok = step.verifierConfig?.expected === "ready";
          return {
            ok,
            exitCode: ok ? 0 : 1,
            stdout: ok ? "marker ok" : "",
            stderr: ok ? "" : "marker mismatch",
            summary: ok ? "marker ok" : "marker mismatch",
            timedOut: false,
          };
        },
      },
    });

    const run = await engine.startRun({ topicId: topic.id, template: parsed.template });
    expect(run.status).toBe("completed");
    expect(attempts).toBe(2);
    expect(run.steps[1]?.status).toBe("passed");
    expect(run.steps[2]?.status).toBe("passed");
  });

  it("AC-14: workflow auto-reject loop runs cleanly in isolation and via app composition", async () => {
    const tmp = makeTempDir("mgb-wf-ac14-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "index.ts"), "export const v = 1;\n", "utf8");

    // 1. Standalone workflow auto-reject loop with only KernelDb + stub executor + stub verifyRunner
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t_iso", title: "IsolatedWF", workspacePath: ws });
    const prompts: string[] = [];
    let verifyCalls = 0;
    const wfMod = createWorkflowModule({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      defaultWorkspacePath: ws,
      engine: {
        async runTurn(req) {
          prompts.push(req.inputText);
          return makeStubTurnResult(req, { replyText: `attempt ${prompts.length}` });
        },
      },
      verifyRunner: async () => {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "unit test failed: expected 2",
            summary: "unit test failed: expected 2",
            timedOut: false,
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: "all tests passed",
          stderr: "",
          summary: "all tests passed",
          timedOut: false,
        };
      },
    });
    wfMod.initDb?.();

    const parsedTemplate = parseWorkflowTemplateYaml(
      [
        "name: auto-reject-demo",
        "description: Agent + verify rejection loop",
        "steps:",
        "  - id: impl",
        "    title: Implement",
        "    kind: agent",
        "    prompt: Fix the bug",
        "  - id: verify",
        "    title: Verify",
        "    kind: verify",
        "    command: [node, -e, 'process.exit(0)']",
        "    onFail:",
        "      goto: impl",
        "      maxRetries: 2",
      ].join("\n"),
    );
    expect(parsedTemplate.ok).toBe(true);
    if (!parsedTemplate.ok) throw new Error(parsedTemplate.error);

    const wfRun = await wfMod.workflowEngine.startRun({
      topicId: "t_iso",
      template: parsedTemplate.template,
    });
    expect(wfRun.status).toBe("completed");
    expect(verifyCalls).toBe(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("unit test failed: expected 2");

    // 2. Verify app.ts mounts workflow routes cleanly
    const inst = createKernelApp({
      dbPath: path.join(tmp, "app.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
    });
    onTestFinished(() => inst.close());

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Composed", workspacePath: ws }),
    });
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const wfTemplatesRes = await inst.app.request(`/api/workflows/templates?topicId=${topic.id}`, {
      headers: { Authorization: "Bearer tok" },
    });
    expect(wfTemplatesRes.status).toBe(200);
  });
});
it("replays only the unstarted step at a durable boundary after restart", async () => {
  const tmp = makeTempDir("wf-boundary-");
  const db = trackDb(openKernelDb(":memory:"));
  db.upsertTopic({ id: "p", title: "p", workspacePath: tmp });
  const snapshot = path.join(tmp, "boundary.sqlite");
  const data = workflowData(
    grantModuleStorage(
      db,
      "workflow",
      WORKFLOW_TABLES,
      "getTopic",
      "getThread",
      "upsertThread",
      "transaction",
      "afterCommit",
    ),
    {
      requestGate: (input) => openPendingDecision(db, input),
      cancelDecision: (id, _reason, now) => {
        db.transitionDecisionStatus({
          id,
          expectedStatuses: ["pending"],
          status: "canceled",
          updatedAt: now,
        });
      },
    },
  );
  const save = data.store.upsertRun;
  data.store.upsertRun = (run, next) => {
    const result = save(run, next);
    if (next?.startIndex === 1) db.raw.prepare("VACUUM INTO ?").run(snapshot);
    return result;
  };
  const engine = new WorkflowEngine({
    db: data,
    executor: { runTurn: async (req) => makeStubTurnResult(req, { replyText: "ok" }) },
  });
  const original = await engine.startRun({
    topicId: "p",
    template: {
      name: "boundary",
      steps: [
        { id: "a", kind: "agent", title: "A", prompt: "first" },
        { id: "b", kind: "agent", title: "B", prompt: "second" },
      ],
    },
  });
  engine.close();
  expect(original.status).toBe("completed");
  const restored = trackDb(openKernelDb(snapshot, { moduleTables: WORKFLOW_TABLES }));
  const cols = restored.raw
    .prepare("PRAGMA table_info(workflow_runs)")
    .all()
    .map((r) => String(r.name));
  expect(cols).not.toContain("advance_json");
});

it("rejects symlinked .desk, .desk/workflows, and workflow YAML files escaping workspace root", () => {
  const outside = makeTempDir("wf-outside-");
  const validYaml = [
    "name: outside-wf",
    "steps:",
    "  - id: s1",
    "    title: Step 1",
    "    kind: agent",
    "    prompt: Do something",
    "",
  ].join("\n");
  writeFileSync(path.join(outside, "outside.yaml"), validYaml, "utf8");

  // Case 1: .desk/workflows is a symlink/junction pointing outside workspace
  const wsLinkWf = makeTempDir("wf-sym-dir-");
  mkdirSync(path.join(wsLinkWf, ".desk"), { recursive: true });
  symlinkSync(
    outside,
    path.join(wsLinkWf, ".desk", "workflows"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const resDir = loadWorkflowTemplates(wsLinkWf);
  expect(resDir.templates).toEqual([]);
  expect(resDir.errors.length).toBeGreaterThan(0);
  expect(findWorkflowTemplate(wsLinkWf, "outside-wf")).toBeNull();

  // Case 2: .desk itself is a symlink/junction pointing outside workspace
  const wsLinkDesk = makeTempDir("wf-sym-desk-");
  const outsideDesk = makeTempDir("wf-outside-desk-");
  mkdirSync(path.join(outsideDesk, "workflows"), { recursive: true });
  writeFileSync(path.join(outsideDesk, "workflows", "outside.yaml"), validYaml, "utf8");
  symlinkSync(
    outsideDesk,
    path.join(wsLinkDesk, ".desk"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const resDesk = loadWorkflowTemplates(wsLinkDesk);
  expect(resDesk.templates).toEqual([]);
  expect(resDesk.errors.length).toBeGreaterThan(0);

  // Case 3: .desk/workflows/evil.yaml is a file symlink pointing outside workspace
  const wsLinkFile = makeTempDir("wf-sym-file-");
  mkdirSync(path.join(wsLinkFile, ".desk", "workflows"), { recursive: true });
  try {
    symlinkSync(
      path.join(outside, "outside.yaml"),
      path.join(wsLinkFile, ".desk", "workflows", "evil.yaml"),
      "file",
    );
    const resFile = loadWorkflowTemplates(wsLinkFile);
    expect(resFile.templates).toEqual([]);
    expect(resFile.errors.length).toBeGreaterThan(0);
  } catch (err) {
    if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
      throw err;
    }
  }
});
