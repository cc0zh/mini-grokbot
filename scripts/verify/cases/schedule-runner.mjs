import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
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
  let patrolCalls = 0;
  const fixture = await startOpenAiFixture(async ({ res, body, model }) => {
    const raw = JSON.stringify(body?.messages ?? []);
    if (raw.includes("巡检 status.log 是否有异常")) patrolCalls += 1;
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

    // 8. A2 regression: autoDispatch + bound workspace + omitted workerSessionId
    const wsPatrolDir = join(dir, "ws-patrol");
    await mkdir(wsPatrolDir, { recursive: true });
    await writeFile(join(wsPatrolDir, ".gitignore"), "ignored.tmp\n", "utf8");
    await writeFile(join(wsPatrolDir, "ignored.tmp"), "noise-0\n", "utf8");
    await writeFile(join(wsPatrolDir, "status.log"), "2026-12-14 ok errors=0\n", "utf8");

    const patrolTopicRes = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "A2 自动巡检闭环主题",
      workspacePath: wsPatrolDir,
      autoDispatch: true,
    });
    assert.equal(patrolTopicRes.status, 201);
    const patrolTopicId = patrolTopicRes.json.id;

    const patrolSchedRes = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId: patrolTopicId,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "巡检 status.log 是否有异常",
    });
    assert.equal(patrolSchedRes.status, 201);
    assert.equal(patrolSchedRes.json.workerSessionId, null);
    const patrolSchedId = patrolSchedRes.json.id;

    const waitPatrolWorkerDone = async (expectedMinCalls) => {
      for (let i = 0; i < 100; i++) {
        const snap = await api(service.app, "GET", "/api/v1/desk");
        const topic = snap.json.topics.find((t) => t.id === patrolTopicId);
        const workers = topic?.workers ?? [];
        const allDone =
          workers.length > 0 &&
          workers.every((w) => w.workerState === "done" && w.lastReceipt !== null);
        if (allDone && patrolCalls >= expectedMinCalls) {
          return workers;
        }
        await sleep(30);
      }
      throw new Error(
        `Timed out waiting for patrol worker completion (patrolCalls=${patrolCalls})`,
      );
    };

    // Run 1: auto-creates & binds 1 patrol worker
    const patrolRun1 = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: patrolSchedId,
    });
    assert.equal(patrolRun1.status, 200);
    assert.equal(patrolRun1.json.executed, true);
    assert.equal(patrolRun1.json.changed, true);
    const boundWorkerId = patrolRun1.json.schedule.workerSessionId;
    assert(boundWorkerId, "1st autoDispatch patrol must bind schedules.worker_session_id");
    const workersAfterRun1 = await waitPatrolWorkerDone(1);
    assert.equal(workersAfterRun1.length, 1);
    assert.equal(workersAfterRun1[0].id, boundWorkerId);
    const callsAfterRun1 = patrolCalls;

    // Simulate background idle compaction writing an agent_inferred experience
    service.desk.store.transaction(() =>
      service.desk.store.memory.recordExperience({
        topicId: patrolTopicId,
        summary: "上轮巡检自动压缩经验",
        detail: "自动提炼经验详情",
        keywords: "巡检",
      }),
    );

    // Run 2 (0 business file changes, 0 owner memory changes): changed=false, +0 LLM calls, still 1 worker
    const patrolRun2 = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: patrolSchedId,
    });
    assert.equal(patrolRun2.status, 200);
    assert.equal(patrolRun2.json.executed, true);
    assert.equal(
      patrolRun2.json.changed,
      false,
      "unchanged workspace + agent_inferred memory must dedup with changed=false",
    );
    await sleep(120);
    assert.equal(patrolCalls, callsAfterRun1, "unchanged Run 2 must add 0 upstream LLM calls");

    // Touch gitignored file and read-only mirror file -> still changed=false, +0 LLM calls
    await writeFile(join(wsPatrolDir, "ignored.tmp"), "noise-1\n", "utf8");
    await writeFile(join(wsPatrolDir, "RULES.md"), "mirror-noise\n", "utf8");
    const patrolRunNoise = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: patrolSchedId,
    });
    assert.equal(patrolRunNoise.status, 200);
    assert.equal(
      patrolRunNoise.json.changed,
      false,
      "ignored/mirror files must not trigger patrol",
    );
    assert.equal(patrolCalls, callsAfterRun1);

    // Run 3: modify real business file -> changed=true, reuses the exact same boundWorkerId
    await writeFile(join(wsPatrolDir, "status.log"), "2026-12-14 alert errors=3\n", "utf8");
    const patrolRun3 = await api(service.app, "POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: patrolSchedId,
    });
    assert.equal(patrolRun3.status, 200);
    assert.equal(patrolRun3.json.executed, true);
    assert.equal(patrolRun3.json.changed, true, "business file change must trigger patrol");
    assert.equal(patrolRun3.json.schedule.workerSessionId, boundWorkerId);
    const workersAfterRun3 = await waitPatrolWorkerDone(callsAfterRun1 + 1);
    assert.equal(workersAfterRun3.length, 1, "Run 3 must reuse bound worker without slot leak");
    assert.equal(workersAfterRun3[0].id, boundWorkerId);

    // 9. ScheduleExternalProbePort: 0-Token external digest pre-check + change wakeup + safe error fallback
    let currentExternalEtag = 'W/"etag-v1"';
    let shouldThrowProbeError = false;
    let probeInvocations = 0;
    let externalProbeLlmCalls = 0;
    const probeFixture = await startOpenAiFixture(async ({ res, body, model }) => {
      const raw = JSON.stringify(body?.messages ?? []);
      if (raw.includes("外部源 ETag 变更巡检")) externalProbeLlmCalls += 1;
      await sseText(res, "已处理外部源变更巡检。", { model });
    });
    const probeService = createService({
      dbPath: join(dir, "probe-desk.sqlite"),
      accessToken: TOKEN,
      env: {
        ...TEST_LIVE_ENV,
        ...probeFixture.env,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
      },
      externalProbe: {
        async probe({ schedule, topic }) {
          probeInvocations += 1;
          assert(topic?.title === "外部探针预检主题");
          assert(schedule.taskPrompt.includes("外部源 ETag 变更巡检"));
          await sleep(10);
          if (shouldThrowProbeError) {
            throw new Error("simulated_upstream_head_timeout");
          }
          return { "https://feed.example.local/releases": currentExternalEtag };
        },
      },
    });
    try {
      const extTopicRes = await api(probeService.app, "POST", "/api/v1/desk/topics", {
        title: "外部探针预检主题",
        workspacePath: wsPatrolDir,
        autoDispatch: true,
      });
      assert.equal(extTopicRes.status, 201);
      const extTopicId = extTopicRes.json.id;

      const extSchedRes = await api(probeService.app, "POST", "/api/v1/desk/schedules", {
        action: "create",
        topicId: extTopicId,
        kind: "recurring",
        cronExpr: "every:1h",
        taskPrompt: "外部源 ETag 变更巡检",
      });
      assert.equal(extSchedRes.status, 201);
      const extSchedId = extSchedRes.json.id;

      const waitExtWorkersSettled = async (expectedCalls) => {
        for (let i = 0; i < 100; i++) {
          const snap = await api(probeService.app, "GET", "/api/v1/desk");
          const workers = snap.json.topics.find((t) => t.id === extTopicId)?.workers ?? [];
          if (
            workers.length > 0 &&
            workers.every((w) => w.workerState === "done" && w.lastReceipt !== null) &&
            externalProbeLlmCalls >= expectedCalls
          ) {
            return workers;
          }
          await sleep(25);
        }
        throw new Error(
          `Timed out waiting for externalProbe worker (calls=${externalProbeLlmCalls})`,
        );
      };

      // 9A: Initial ETag v1 -> changed: true, 1 LLM turn
      const extRun1 = await api(probeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: extSchedId,
      });
      assert.equal(extRun1.status, 200);
      assert.equal(extRun1.json.executed, true);
      assert.equal(extRun1.json.changed, true);
      await waitExtWorkersSettled(1);
      assert.equal(probeInvocations, 1);
      const baselineExtCalls = externalProbeLlmCalls;

      // 9B: Unchanged ETag v1 -> 0-Token noop (changed: false, +0 LLM calls)
      const extRun2 = await api(probeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: extSchedId,
      });
      assert.equal(extRun2.status, 200);
      assert.equal(extRun2.json.executed, true);
      assert.equal(extRun2.json.changed, false, "unchanged external digest must 0-Token noop");
      await sleep(80);
      assert.equal(externalProbeLlmCalls, baselineExtCalls);
      assert.equal(probeInvocations, 2);

      // 9C: Changed ETag v2 (local workspace untouched) -> changed: true, wakes worker!
      currentExternalEtag = 'W/"etag-v2"';
      const extRun3 = await api(probeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: extSchedId,
      });
      assert.equal(extRun3.status, 200);
      assert.equal(extRun3.json.executed, true);
      assert.equal(extRun3.json.changed, true, "changed external digest must wake patrol");
      await waitExtWorkersSettled(baselineExtCalls + 1);
      assert.equal(probeInvocations, 3);

      // 9D: Probe throws network timeout -> safe degradation without 500 or crashing patrol
      shouldThrowProbeError = true;
      const extRunErr = await api(probeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: extSchedId,
      });
      assert.equal(extRunErr.status, 200, "throwing externalProbe must degrade safely");
      assert.equal(extRunErr.json.executed, true);
      assert.equal(probeInvocations, 4);
    } finally {
      probeService.close();
      await probeFixture.close();
    }

    // 10. Built-in HTTP HEAD ScheduleExternalProbePort adapter (loopback 200 -> ETag 304 -> ETag change -> timeout -> Last-Modified 304)
    let feedMode = "etag";
    let feedEtag = '"rel-etag-v1"';
    const feedLastModified = "Wed, 16 Dec 2026 00:00:00 GMT";
    let feedDelayMs = 0;
    const observedHeadReqs = [];
    const feedServer = createServer(async (req, res) => {
      observedHeadReqs.push({
        method: req.method,
        url: req.url,
        ifNoneMatch: req.headers["if-none-match"] ?? null,
        ifModifiedSince: req.headers["if-modified-since"] ?? null,
      });
      if (feedDelayMs > 0) {
        await sleep(feedDelayMs);
      }
      if (feedMode === "etag") {
        if (req.headers["if-none-match"] === feedEtag) {
          res.writeHead(304, { ETag: feedEtag });
          res.end();
          return;
        }
        res.writeHead(200, { ETag: feedEtag, "Content-Length": "128" });
        res.end();
        return;
      }
      if (req.headers["if-modified-since"] === feedLastModified) {
        res.writeHead(304, { "Last-Modified": feedLastModified });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Last-Modified": feedLastModified,
        "Content-Length": "256",
      });
      res.end();
    });
    await once(feedServer.listen(0, "127.0.0.1"), "listening");
    const feedPort = feedServer.address().port;
    const feedEtagUrl = `http://127.0.0.1:${feedPort}/releases?channel=stable`;
    const feedLmUrl = `http://127.0.0.1:${feedPort}/changelog`;

    let httpProbeLlmCalls = 0;
    const httpProbeFixture = await startOpenAiFixture(async ({ res, body, model }) => {
      const raw = JSON.stringify(body?.messages ?? []);
      if (raw.includes("HTTP_HEAD_PROBE_PATROL")) httpProbeLlmCalls += 1;
      await sseText(res, "已完成 HTTP HEAD 探针巡检。", { model });
    });
    const httpProbeService = createService({
      dbPath: join(dir, "http-head-probe.sqlite"),
      accessToken: TOKEN,
      env: {
        ...TEST_LIVE_ENV,
        ...httpProbeFixture.env,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
      },
      externalProbeOptions: {
        timeoutMs: 120,
        allowedLoopbackOriginsForTesting: new Set([`http://127.0.0.1:${feedPort}`]),
      },
    });
    try {
      const hpTopicRes = await api(httpProbeService.app, "POST", "/api/v1/desk/topics", {
        title: "HTTP HEAD 探针回环验证主题",
        workspacePath: wsPatrolDir,
        autoDispatch: true,
      });
      assert.equal(hpTopicRes.status, 201);
      const hpTopicId = hpTopicRes.json.id;

      const waitHpWorkersSettled = async (expectedCalls) => {
        for (let i = 0; i < 100; i++) {
          const snap = await api(httpProbeService.app, "GET", "/api/v1/desk");
          const workers = snap.json.topics.find((t) => t.id === hpTopicId)?.workers ?? [];
          if (
            workers.length > 0 &&
            workers.every((w) => w.workerState === "done" && w.lastReceipt !== null) &&
            httpProbeLlmCalls >= expectedCalls
          ) {
            return workers;
          }
          await sleep(25);
        }
        throw new Error(`Timed out waiting for HTTP probe worker (calls=${httpProbeLlmCalls})`);
      };

      const hpSchedRes = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "create",
        topicId: hpTopicId,
        kind: "recurring",
        cronExpr: "every:1h",
        taskPrompt: `HTTP_HEAD_PROBE_PATROL ${feedEtagUrl}`,
      });
      assert.equal(hpSchedRes.status, 201);
      const hpSchedId = hpSchedRes.json.id;

      // 10A: Initial 200 HEAD -> changed: true, wakes worker
      const hpRun1 = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: hpSchedId,
      });
      assert.equal(hpRun1.status, 200);
      assert.equal(hpRun1.json.changed, true);
      await waitHpWorkersSettled(1);
      assert.equal(observedHeadReqs.at(-1)?.method, "HEAD");
      assert.equal(observedHeadReqs.at(-1)?.ifNoneMatch, null);
      const callsAfter10A = httpProbeLlmCalls;

      // 10B: Conditional If-None-Match -> 304 Not Modified -> 0-Token noop
      const hpRun2 = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: hpSchedId,
      });
      assert.equal(hpRun2.status, 200);
      assert.equal(hpRun2.json.changed, false, "304 ETag response must 0-Token noop");
      assert.equal(observedHeadReqs.at(-1)?.ifNoneMatch, '"rel-etag-v1"');
      await sleep(60);
      assert.equal(httpProbeLlmCalls, callsAfter10A);

      // 10C: ETag changes on server -> 200 -> changed: true, wakes worker
      feedEtag = '"rel-etag-v2"';
      const hpRun3 = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: hpSchedId,
      });
      assert.equal(hpRun3.status, 200);
      assert.equal(hpRun3.json.changed, true, "new ETag must wake patrol worker");
      await waitHpWorkersSettled(callsAfter10A + 1);
      const callsAfter10C = httpProbeLlmCalls;

      // 10D: Upstream hangs past AbortSignal timeout (320ms > 120ms) -> safe degradation
      feedDelayMs = 320;
      const hpRunTimeout = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: hpSchedId,
      });
      feedDelayMs = 0;
      assert.equal(hpRunTimeout.status, 200, "HEAD timeout must degrade safely without 500");
      assert.equal(hpRunTimeout.json.executed, true);
      if (!hpRunTimeout.json.changed) {
        assert.equal(httpProbeLlmCalls, callsAfter10C);
      } else {
        await waitHpWorkersSettled(callsAfter10C + 1);
      }

      // 10E: Last-Modified / If-Modified-Since -> 200 initial wakeup then 304 0-Token noop
      feedMode = "last-modified";
      const lmSchedRes = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "create",
        topicId: hpTopicId,
        kind: "recurring",
        cronExpr: "every:1h",
        taskPrompt: `HTTP_HEAD_PROBE_PATROL ${feedLmUrl}`,
      });
      assert.equal(lmSchedRes.status, 201);
      const lmSchedId = lmSchedRes.json.id;
      const preLmCalls = httpProbeLlmCalls;

      const lmRun1 = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: lmSchedId,
      });
      assert.equal(lmRun1.status, 200);
      assert.equal(lmRun1.json.changed, true);
      await waitHpWorkersSettled(preLmCalls + 1);
      const afterLm1Calls = httpProbeLlmCalls;

      const lmRun2 = await api(httpProbeService.app, "POST", "/api/v1/desk/schedules", {
        action: "run",
        scheduleId: lmSchedId,
      });
      assert.equal(lmRun2.status, 200);
      assert.equal(lmRun2.json.changed, false, "Last-Modified 304 must 0-Token noop");
      assert.equal(observedHeadReqs.at(-1)?.ifModifiedSince, feedLastModified);
      await sleep(60);
      assert.equal(httpProbeLlmCalls, afterLm1Calls);
    } finally {
      httpProbeService.close();
      await httpProbeFixture.close();
      feedServer.closeAllConnections?.();
      await new Promise((resolve) => feedServer.close(resolve));
    }

    console.log(
      "schedule-runner: background runner, digest dedupe, lease/takeover gates, headless workflow, CRUD, A2 patrol binding, and externalProbe PASS",
    );
  } finally {
    const closeStart = performance.now();
    service.close();
    const closeElapsedMs = performance.now() - closeStart;
    assert(closeElapsedMs < 2_000, `service.close() must finish < 2s, took ${closeElapsedMs}ms`);
    await fixture.close();
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}
