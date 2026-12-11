import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService } from "../../../dist/transport/service.js";
import { sseText, startOpenAiFixture } from "../openai-fixture.mjs";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "schedule-runner-token";

async function api(app, method, path, body) {
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function verifyScheduleRunner() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-schedule-"));
  const dbPath = join(dir, "desk.sqlite");
  const wsSched = join(dir, "ws-sched");
  await mkdir(join(wsSched, ".grokbot", "workflows"), { recursive: true });
  await writeFile(
    join(wsSched, ".grokbot", "workflows", "nightly-audit.yaml"),
    [
      "id: nightly-audit",
      'title: "夜间巡检 {{target}}"',
      "entryNodeId: inspect",
      "nodes:",
      "  - kind: task",
      "    nodeId: inspect",
      "    title: 只读巡检",
      "    agentType: scout",
      "    sandboxMode: readonly_shared",
      '    promptTemplate: "只读巡检模块 {{target}}"',
      "edges: []",
      "",
    ].join("\n"),
    "utf8",
  );
  const fixture = await startOpenAiFixture(async ({ res, model }) => {
    await sseText(res, "定时只读巡检完毕，模块状态正常。", { model });
  });
  const service = createService({
    dbPath,
    accessToken: TOKEN,
    env: {
      ...TEST_LIVE_ENV,
      ...fixture.env,
      DESK_SCHEDULE_POLL_MS: "40",
      DESK_FOCUS_LEASE_MS: "220",
    },
  });

  try {
    const topicRes = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "定时巡检测试主题",
      autoDispatch: false,
      memoryDoc: "初始记忆基线 v1",
    });
    assert.equal(topicRes.status, 201);
    const topicId = topicRes.json.id;

    // 1. Reject bad cadence (409) & lone surrogate (400)
    const badCadence = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId,
      kind: "recurring",
      cronExpr: "invalid-cron-syntax",
      taskPrompt: "非法周期测试",
    });
    assert.equal(badCadence.status, 409);
    assert.equal(badCadence.json.error.code, "invalid_schedule_cadence");

    const badSurrogate = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "bad-\ud800-prompt",
    });
    assert.equal(badSurrogate.status, 400);
    assert.equal(badSurrogate.json.error.code, "invalid_request");

    // 2. Real background ScheduleRunner fires due `once` schedule -> transitions to completed once
    const onceRes = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId,
      kind: "once",
      runAt: new Date(Date.now() + 25).toISOString(),
      taskPrompt: "一次性巡检任务",
    });
    assert.equal(onceRes.status, 201);
    const onceId = onceRes.json.id;

    let onceDone = null;
    for (let i = 0; i < 60; i++) {
      const list = await api(service.app, "GET", `/api/v1/desk/schedules?topicId=${topicId}`);
      const found = list.json.schedules.find((s) => s.id === onceId);
      if (found?.status === "completed") {
        onceDone = found;
        break;
      }
      await sleep(25);
    }
    assert(onceDone, "once schedule must complete via background ScheduleRunner");
    assert.equal(onceDone.nextRunAt, null);

    // Wait several poll cycles -> no duplicate wakeups for completed once schedule
    const snapAfterOnce = await api(service.app, "GET", "/api/v1/desk");
    const attnCountAfterOnce = snapAfterOnce.json.attentionItems.length;
    assert.equal(attnCountAfterOnce, 1);
    await sleep(120);
    const snapLater = await api(service.app, "GET", "/api/v1/desk");
    assert.equal(snapLater.json.attentionItems.length, 1);

    // Attempting to resume completed schedule returns 409
    const resumeCompleted = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "resume",
      scheduleId: onceId,
    });
    assert.equal(resumeCompleted.status, 409);
    assert.equal(resumeCompleted.json.error.code, "schedule_already_completed");

    // 3. Recurring digest dedupe: unchanged = 0 new attention items, changed = 1 new attention item
    const recRes = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "周期巡检记忆变化",
    });
    assert.equal(recRes.status, 201);
    const recId = recRes.json.id;

    const run1 = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: recId,
    });
    assert.equal(run1.status, 200);
    assert.equal(run1.json.executed, true);
    assert.equal(run1.json.changed, true);
    assert.equal(run1.json.attentionCreated, true);

    const run2 = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: recId,
    });
    assert.equal(run2.status, 200);
    assert.equal(run2.json.executed, true);
    assert.equal(run2.json.changed, false);
    assert.equal(run2.json.attentionCreated, false);

    // Add topic memory item -> digest changes -> next run creates 1 attention item
    const addMemory = await api(service.app, "POST", "/api/v1/desk/memory", {
      action: "create",
      scope: "topic",
      topicId,
      kind: "experience",
      summary: "更新后的记忆 v2（触发巡检变化提醒）",
      detail: "更新后的记忆 v2（触发巡检变化提醒）",
    });
    assert.equal(addMemory.status, 201);

    const run3 = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: recId,
    });
    assert.equal(run3.status, 200);
    assert.equal(run3.json.executed, true);
    assert.equal(run3.json.changed, true);
    assert.equal(run3.json.attentionCreated, true);

    // 4. Focus Lease protection: touching focus lease blocks schedule until expiry
    service.desk.touchTopicFocusLease(topicId);
    const blockedByLease = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: recId,
      digestInput: "lease-test-digest",
    });
    assert.equal(blockedByLease.status, 200);
    assert.equal(blockedByLease.json.executed, false);
    assert.equal(blockedByLease.json.reason, "focus_lease_active");

    await sleep(260);
    const afterLease = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: recId,
      digestInput: "lease-test-digest",
    });
    assert.equal(afterLease.status, 200);
    assert.equal(afterLease.json.executed, true);
    assert.equal(afterLease.json.attentionCreated, true);

    // 5. Single-turn human focus preemption: active owner_kind='human' run blocks schedule execution cleanly
    const worker = service.desk.store.createWorkerSession({
      topicId,
      name: "人工焦点测试助手",
      workerState: "running",
    });
    const humanRun = service.desk.store.transaction(() =>
      service.desk.store.startRun({
        threadId: worker.id,
        submissionId: "sched-human-busy-1",
        userText: "人工正在排查",
        ownerKind: "human",
      }),
    );
    const blockedByTakeover = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: recId,
      digestInput: "takeover-digest",
    });
    assert.equal(blockedByTakeover.status, 200);
    assert.equal(blockedByTakeover.json.executed, false);
    assert.equal(blockedByTakeover.json.reason, "worker_human_busy");
    service.desk.store.transaction(() => {
      service.desk.store.failRun(worker.id, humanRun.runId, "interrupted");
      service.desk.store.updateWorkerState(worker.id, "done");
    });

    // 6. Pause, resume, delete REST CRUD
    const paused = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "pause",
      scheduleId: recId,
    });
    assert.equal(paused.status, 200);
    assert.equal(paused.json.status, "paused");

    const resumed = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "resume",
      scheduleId: recId,
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.status, "active");

    const deleted = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "delete",
      scheduleId: recId,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.deleted, true);
    const listAfterDelete = await api(service.app, "GET", "/api/v1/desk/schedules");
    assert.equal(listAfterDelete.status, 200);
    assert.equal(
      listAfterDelete.json.schedules.some((s) => s.id === recId),
      false,
    );

    // 7. Headless scheduled WorkflowRun launch from project YAML blueprint + args substitution
    const wfTopicRes = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "定时工作流巡检主题",
      workspacePath: wsSched,
      autoDispatch: true,
      memoryDoc: "夜间自动巡检",
    });
    assert.equal(wfTopicRes.status, 201);
    const wfTopicId = wfTopicRes.json.id;

    const wfSchedRes = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId: wfTopicId,
      kind: "once",
      runAt: new Date(Date.now() + 25).toISOString(),
      workflowPresetId: "nightly-audit",
      workflowArgs: { target: "auth-gateway" },
    });
    assert.equal(wfSchedRes.status, 201);
    const wfSchedId = wfSchedRes.json.id;
    assert.equal(wfSchedRes.json.workflowPresetId, "nightly-audit");

    let launchedWf = null;
    for (let i = 0; i < 100; i++) {
      const wfList = await api(
        service.app,
        "GET",
        `/api/v1/desk/projects/${encodeURIComponent(wfTopicId)}?view=workflows`,
      );
      const run = wfList.json.workflowRuns?.find((r) => r.scheduleId === wfSchedId);
      if (run?.status === "completed") {
        launchedWf = run;
        break;
      }
      await sleep(30);
    }
    assert(launchedWf, "scheduled headless workflow must launch and complete without HumanGate");
    assert.equal(launchedWf.triggerSource, "schedule");
    assert.equal(launchedWf.presetSource, "project");
    assert.equal(launchedWf.scheduleId, wfSchedId);
    assert.equal(launchedWf.title, "夜间巡检 auth-gateway");

    console.log(
      "schedule-runner: background runner, digest dedupe, lease/takeover gates, headless workflow, and CRUD PASS",
    );
  } finally {
    const closeStart = performance.now();
    service.close();
    const closeElapsedMs = performance.now() - closeStart;
    assert(closeElapsedMs < 2_000, `service.close() must finish < 2s, took ${closeElapsedMs}ms`);
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
  }
}
