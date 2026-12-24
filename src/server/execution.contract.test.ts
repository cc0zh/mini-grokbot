import { existsSync, mkdtempSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createKernelApp, type KernelAppInstance, type KernelAppTestHooks } from "./app.js";
import { grantModuleStorage } from "./core/capabilities.js";
import { createSpawnTurn } from "./core/execution.js";
import { sseText, sseToolCall } from "./http/openai-stream-fixture.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { createSchedulesModule, SCHEDULE_TABLES } from "./schedules/module.js";
import { rmSafeSync } from "./workspace.js";

function attachSchedules(instance: KernelAppInstance) {
  const mod = createSchedulesModule({
    spawnTurn: createSpawnTurn({
      badge: "schedules",
      db: instance.db,
      getJobs: () => instance.jobs,
    }),
    db: grantModuleStorage(
      instance.db,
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
  onTestFinished(() => mod.close?.());
  mod.start?.();
  return mod.manager;
}

const ask = () =>
  sseToolCall("ask_user", {
    title: "Question",
    markdown: "Continue?",
    options: [{ id: "yes", label: "Yes" }],
  });

function setup(
  reply: (call: number) => Response | Promise<Response> = (n) =>
    n === 1 ? ask() : sseText("done"),
  initialHooks?: KernelAppTestHooks,
) {
  const ws = mkdtempSync(path.join(os.tmpdir(), "exec-contract-"));
  onTestFinished(() => rmSafeSync(ws, true));
  let calls = 0;
  function open(dbPath: string, testHooks?: KernelAppTestHooks) {
    const instance = createKernelApp({
      dbPath,
      accessToken: "test",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      ...(testHooks ? { testHooks } : {}),
      llmFetch: async () => reply(++calls),
    });
    onTestFinished(() => instance.close());
    return instance;
  }
  const instance = open(":memory:", initialHooks);
  const { db, app } = instance;
  db.upsertTopic({ id: "p", title: "project", workspacePath: ws });
  db.upsertThread({ id: "child", title: "target", topicId: "p", defaultPolicy: {} });
  async function post(route: string, body: unknown = {}) {
    const res = await app.request("/api/" + route, {
      method: "POST",
      headers: { authorization: "Bearer test", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error(await res.text());
    return res.json();
  }
  const submit = () =>
    instance.jobs.submit({ kind: "turn", targetThreadId: "child", payload: { inputText: "hello" } })
      .job;
  return {
    ...instance,
    schedules: attachSchedules(instance),
    open,
    ws,
    post,
    submit,
    calls: () => calls,
  };
}

it("settles the source job after a chain of two questions", async () => {
  const { jobs, submit, post, db } = setup((n) => (n <= 2 ? ask() : sseText("done")));
  const root = submit();
  await jobs.waitForJob(root.id);
  for (let i = 0; i < 2; i++) {
    const d = db.listPendingDecisions()[0]!;
    await post(`decisions/${d.id}/resolve`, { optionId: "yes" });
  }
  expect(jobs.inspect(root.id)?.status).toBe("completed");
  expect(jobs.list().map((j) => j.status)).toEqual(["completed", "completed", "completed"]);
  expect(jobs.list()[1]?.parentJobId).toBe(root.id);
  expect(jobs.list({ executionId: root.id }).map((job) => job.continuationOf)).toEqual([
    null,
    root.id,
    jobs.list()[1]?.id,
  ]);
});

it("rolls back job cancellation when decision cancellation fails", async () => {
  let failCancel = true;
  const { jobs, db, submit } = setup(undefined, {
    beforeDecisionTransition({ status }) {
      if (failCancel && status === "canceled") throw Error("stop_cancel");
    },
  });
  const root = submit();
  const wait = await jobs.waitForJob(root.id);
  expect(() => jobs.cancel(root.id)).toThrow(/stop_cancel/);
  expect(jobs.inspect(root.id)?.status).toBe("waiting_decision");
  failCancel = false;
  jobs.cancel(root.id);
  expect(db.getRun(wait!.runId!)?.status).toBe("canceled");
});

it("does not execute an approved tool before durable approval", async () => {
  let failResolve = true;
  const { post, ws } = setup(
    (n) =>
      n === 1
        ? sseToolCall("write_project_file", { path: "answer.txt", content: "ok" })
        : sseText("ok"),
    {
      beforeDecisionTransition({ status }) {
        if (failResolve && status === "resolved") throw Error("stop_resolve");
      },
    },
  );
  const msg = await post("threads/child/messages", {
    text: "please write",
    policy: { requireApprovalFor: ["write_project_file"] },
  });
  const route = `decisions/${msg.decisionCard.id}/resolve`;
  await expect(post(route, { optionId: "approve" })).rejects.toThrow();
  expect(existsSync(path.join(ws, "answer.txt"))).toBe(false);
  failResolve = false;
  await post(route, { optionId: "approve" });
  expect(existsSync(path.join(ws, "answer.txt"))).toBe(true);
});

it("one schedule occurrence survives repeated ticks while waiting and completes once", async () => {
  const { schedules, db, post, calls } = setup();
  const s = schedules.create({ kind: "once", topicId: "p", title: "once", prompt: "ask" });
  await schedules.tick();
  await schedules.tick();
  expect(calls()).toBe(1);
  await post(`decisions/${db.listPendingDecisions()[0]!.id}/resolve`, { optionId: "yes" });
  await schedules.tick();
  expect(calls()).toBe(2);
  expect(schedules.get(s.id)?.enabled).toBe(false);
});

it("canceling a paused workflow settles the bound run", async () => {
  const { post, db } = setup();
  const { run } = await post("workflows/runs", {
    topicId: "p",
    template: { name: "x", steps: [{ id: "one", kind: "agent", title: "A", prompt: "ask" }] },
  });
  const d = db.getDecision(run.decisionId)!;
  await post("workflows/runs/" + run.id + "/cancel");
  expect(db.getDecision(d.id)?.status).toBe("canceled");
  expect(db.getRun(d.runId!)?.status).toBe("canceled");
});

it.each(["gate", "agent"])(
  "recovers a committed %s continuation before its wakeup",
  async (mode) => {
    let targetDecisionId: string | null = null;
    let snapshotPath: string | null = null;
    const { post, ws, open, calls } = setup(
      (n) => (mode === "agent" && n === 1 ? ask() : sseText("done")),
      {
        afterCommit(committedDb) {
          if (
            targetDecisionId &&
            snapshotPath &&
            !existsSync(snapshotPath) &&
            committedDb.getDecision(targetDecisionId)?.status === "resolved"
          ) {
            committedDb.snapshotTo(snapshotPath);
          }
        },
      },
    );
    const agent = { id: "one", kind: "agent", title: "A", prompt: "ask" };
    const steps =
      mode === "agent" ? [agent] : [{ id: "gate", kind: "decision", title: "Gate" }, agent];
    const { run } = await post("workflows/runs", { topicId: "p", template: { name: "x", steps } });
    targetDecisionId = run.decisionId;
    snapshotPath = path.join(ws, "at-commit.sqlite");
    await post(`decisions/${run.decisionId}/resolve`, {
      optionId: mode === "agent" ? "yes" : "approve",
    });
    expect(existsSync(snapshotPath)).toBe(true);
    const previous = calls();
    const restored = open(snapshotPath);
    await restored.jobs.waitForIdle();
    const wfRes = await restored.app.request(`/api/workflows/runs/${run.id}`, {
      headers: { authorization: "Bearer test" },
    });
    expect(wfRes.status).toBe(200);
    expect(((await wfRes.json()) as { run: { status: string } }).run.status).toBe("completed");
    expect(calls()).toBe(previous + 1);
  },
);

it("binds a secretary child to its parent trace and target stop scope", async () => {
  let stopped = false;
  const { post, db } = setup(async (n) => {
    if (n === 1)
      return sseToolCall("dispatch_to_project", {
        topicId: "p",
        threadId: "child",
        prompt: "hello",
      });
    if (n === 2) stopped = (await post("threads/child/stop")).aborted;
    return sseText("ok");
  });
  await post("threads/global/messages", { text: "go" });
  const runs = db.trace.listEvents().filter((e) => e.eventType === "run.started");
  expect(runs).toHaveLength(2);
  expect(runs[1]?.traceId).toBe(runs[0]?.traceId);
  expect(runs[1]?.parentSpanId).toBeTruthy();
  expect(stopped).toBe(true);
});

it("increments delegation depth through the production module", async () => {
  const { post, db } = setup((n) =>
    n === 1 ? sseToolCall("delegate_task", { prompt: "summarize", readOnly: true }) : sseText("ok"),
  );
  await post("threads/child/messages", { text: "go" });
  expect(
    db.trace
      .listEvents()
      .filter((e) => e.eventType === "run.started")
      .map((e) => e.summary.delegationDepth),
  ).toEqual([0, 1]);
});

it("reconciles a paused once occurrence across a disk restart and consumes its result once", async () => {
  const { schedules, db, ws, open, calls } = setup();
  const s = schedules.create({ kind: "once", topicId: "p", title: "once", prompt: "ask" });
  await schedules.tick();
  const decision = db.listPendingDecisions()[0]!;
  const snapshot = path.join(ws, "paused.sqlite");
  db.snapshotTo(snapshot);
  const restored = open(snapshot);
  const restoredSchedules = attachSchedules(restored);
  await restoredSchedules.tick();
  expect(calls()).toBe(1);
  const res = await restored.app.request(`/api/decisions/${decision.id}/resolve`, {
    method: "POST",
    headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ optionId: "yes" }),
  });
  expect(res.status).toBe(200);
  await restoredSchedules.tick();
  expect(calls()).toBe(2);
  expect(restoredSchedules.get(s.id)?.enabled).toBe(false);
  expect(restoredSchedules.activeOccurrence(s.id)).toBeNull();
});

it("suppresses duplicate automatic submissions but allows explicit manual runs", async () => {
  const { schedules, calls } = setup(() => sseText("done"));
  const s = schedules.create({ kind: "once", topicId: "p", title: "one", prompt: "hello" });
  await Promise.all(Array.from({ length: 8 }, () => schedules.runNow(s.id, { automatic: true })));
  expect(calls()).toBe(1);
  await schedules.runNow(s.id);
  expect(calls()).toBe(2);
});

it("committed approvals survive a restart but an interrupted effect is never blindly reissued", async () => {
  let targetDecisionId: string | null = null;
  let snapshotPath: string | null = null;
  const { ws, open, post } = setup(
    (n) =>
      n === 1
        ? sseToolCall("write_project_file", { path: "approved.txt", content: "once" })
        : sseText("done"),
    {
      afterCommit(committedDb) {
        if (
          targetDecisionId &&
          snapshotPath &&
          !existsSync(snapshotPath) &&
          committedDb.getDecision(targetDecisionId)?.status === "resolved"
        ) {
          committedDb.snapshotTo(snapshotPath);
        }
      },
    },
  );
  const { decisionCard } = await post("threads/child/messages", {
    text: "write",
    policy: { requireApprovalFor: ["write_project_file"] },
  });
  targetDecisionId = decisionCard.id;
  snapshotPath = path.join(ws, "before-effect.sqlite");
  await post(`decisions/${decisionCard.id}/resolve`, { optionId: "approve" });
  const target = path.join(ws, "approved.txt");
  expect(existsSync(target)).toBe(true);
  unlinkSync(target);

  // Capture a real mid-effect snapshot while decision_continue is running before the tool completes
  const during = path.join(ws, "during-effect.sqlite");
  let restoredRef: KernelAppInstance | null = null;
  const restored = open(snapshotPath, {
    wrapExecuteApprovedTool: async (params, next) => {
      if (!existsSync(during)) restoredRef?.db.snapshotTo(during);
      return await next(params);
    },
  });
  restoredRef = restored;
  await restored.jobs.waitForIdle();
  expect(existsSync(target)).toBe(true);
  expect(existsSync(during)).toBe(true);

  unlinkSync(target);
  const interrupted = open(during);
  await interrupted.jobs.waitForIdle();
  expect(existsSync(target)).toBe(false);
  expect(interrupted.jobs.list()[0]).toMatchObject({
    status: "failed",
    error: "effect_outcome_unknown",
  });
});

it("preserves a dispatched child across restart and groups its continuation by execution ID", async () => {
  const { post, ws, db, jobs, open } = setup((n) =>
    n === 1
      ? sseToolCall("dispatch_to_project", { topicId: "p", prompt: "review" })
      : n === 2
        ? ask()
        : sseText("ok"),
  );
  await post("threads/global/messages", { text: "dispatch" });
  const [child] = jobs.list();
  expect(child?.status).toBe("waiting_decision");
  const file = path.join(ws, "child.sqlite");
  db.snapshotTo(file);
  const next = open(file);
  const headers = { authorization: "Bearer test", "content-type": "application/json" };
  const done = await next.app.request(`/api/decisions/${child?.decisionId}/resolve`, {
    method: "POST",
    headers,
    body: JSON.stringify({ optionId: "yes" }),
  });
  expect(done.status).toBe(200);
  const list = await next.app.request(`/api/jobs?executionId=${child?.executionId}`, { headers });
  const { jobs: chain } = await list.json();
  expect(chain).toMatchObject([
    { status: "completed", id: child?.id },
    { status: "completed", executionId: child?.id, continuationOf: child?.id },
  ]);
});

it("rejects project and target thread mismatches before reserving work", async () => {
  const { db, post, calls, jobs } = setup();
  db.upsertTopic({ id: "q", title: "Different", workspacePath: db.getTopic("p")!.workspacePath });
  await expect(
    post("schedules", { topicId: "q", threadId: "child", prompt: "wrong", kind: "once" }),
  ).rejects.toThrow(/thread/i);
  await expect(
    post("workflows/runs", {
      topicId: "q",
      threadId: "child",
      template: { name: "bad", steps: [{ id: "one", title: "A", kind: "agent", prompt: "wrong" }] },
    }),
  ).rejects.toThrow(/thread/i);
  expect(calls()).toBe(0);
  expect(jobs.list()).toEqual([]);
});
