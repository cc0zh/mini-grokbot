import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { SqliteExecutor } from "../infra/sqlite-executor.js";
import { startUnrefTimer } from "../infra/timers.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { dispatchWorker } from "../session/desk-operations.js";
import { createInertTurnDriver, makeCompletedTurnResult } from "../session/driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import type { SessionStore } from "../session/session-store.js";
import { createSessionTurnEngine } from "../session/session-turn-engine.js";
import {
  dismissCoworkerOp,
  recordWorkerReceipt,
  stopWorkerOp,
} from "../session/worker-lifecycle.js";

function isTopicFocusLeaseActive(
  store: SessionStore,
  topicId: string,
  nowMs = Date.now(),
): boolean {
  return (store.getTopicFocusLease(topicId) ?? 0) > nowMs;
}

import {
  type HttpScheduleProbeOptions,
  resolveConfiguredScheduleProbe,
  SchedulePolicy,
  type ScheduleProbeFn,
} from "./schedule-probes.js";

function createHttpScheduleProbe(options: HttpScheduleProbeOptions = {}): ScheduleProbeFn {
  const probe = resolveConfiguredScheduleProbe({}, undefined, options);
  if (!probe) throw new Error("Expected configured HTTP schedule probe");
  return probe;
}

import { createScheduleRunner, getScheduleStore, ScheduleStore } from "./schedule-runner.js";

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

describe("schedule-runner digest isolation, focus lease persistence, human preemption, headless workflow & external probes", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("covers situation snapshot fields, cross-restart focus lease persistence, digest dedup, autoDispatch:false approval gate, and single-turn human preemption", async () => {
    const dir = makeTempDir("mgb-sched-lease-");
    const dbPath = path.join(dir, "desk.sqlite");
    const fx1 = createNarrowRuntimeContextFixture({
      dbPath,
      env: { DESK_FOCUS_LEASE_MS: "100" },
    });

    let topicAId = "";
    let scheduleId = "";
    const now = 1_765_800_000_000;

    try {
      fx1.store.ensureSecretarySession();
      const topicA = fx1.ctx.createTopic({
        title: "东京出差筹备",
        capabilityPackIds: [],
        autoDispatch: false,
        memoryDoc: "",
        workspacePath: null,
      });
      topicAId = topicA.id;
      const workerA = fx1.store.createWorkerSession({
        topicId: topicAId,
        name: "行程搭档",
      });
      recordWorkerReceipt(
        fx1.store,
        workerA.id,
        { status: "done", summary: "已按新预算 2 万更新酒店备选" },
        { emitAttention: false },
      );

      const situation = fx1.ctx.buildSituationSnapshot();
      const topicView = situation.topics.find((t) => t.topicId === topicAId);
      expect(topicView).toBeDefined();
      expect("memoryExcerpt" in (topicView ?? {})).toBe(false);
      expect(topicView?.workers[0]?.latestReceiptOneLiner).toBe("已按新预算 2 万更新酒店备选");

      const schedCreated = getScheduleStore(fx1.store).change(fx1.ctx, {
        action: "create",
        topicId: topicAId,
        kind: "recurring",
        cronExpr: "0 9 * * *",
        taskPrompt: "巡检机票价格",
      });
      expect(schedCreated.status).toBe(201);
      if (schedCreated.status !== 201) return;
      expect(schedCreated.data.status).toBe("active");
      expect(schedCreated.data.kind).toBe("recurring");
      scheduleId = schedCreated.data.id;

      // Touch focus lease and close DB -> lease persists across reopen
      fx1.ctx.touchTopicFocusLease(topicAId, now);
    } finally {
      fx1.close();
    }

    const fx2 = createNarrowRuntimeContextFixture({
      dbPath,
      env: { DESK_FOCUS_LEASE_MS: "100" },
    });
    cleanups.push(() => fx2.close());

    expect(isTopicFocusLeaseActive(fx2.store, topicAId, now)).toBe(true);
    const deferred = await fx2.scheduleRunner.runSchedule(scheduleId, {
      digestInput: "flight-price-v1",
      nowMs: now,
    });
    expect(deferred.status).toBe(200);
    expect(deferred.status === 200 && deferred.data).toMatchObject({
      executed: false,
      reason: "focus_lease_active",
      attentionCreated: false,
    });

    // After lease expires at now + 150
    expect(isTopicFocusLeaseActive(fx2.store, topicAId, now + 150)).toBe(false);
    const clock = createDeterministicVirtualClock(10_000, now + 150);
    clock.install();
    try {
      const resumed = await fx2.scheduleRunner.runSchedule(scheduleId, {
        digestInput: "flight-price-v1",
        nowMs: now + 150,
      });
      expect(resumed.status).toBe(200);
      expect(resumed.status === 200 && resumed.data).toMatchObject({
        executed: true,
        changed: true,
        attentionCreated: true,
      });
      const countAfterFirst = fx2.store.listAttentionItems({
        topicId: topicAId,
      }).length;

      clock.advanceByMs(50);
      const deduped = await fx2.scheduleRunner.runSchedule(scheduleId, {
        digestInput: "flight-price-v1",
        nowMs: now + 200,
      });
      expect(deduped.status).toBe(200);
      expect(deduped.status === 200 && deduped.data).toMatchObject({
        executed: true,
        changed: false,
        attentionCreated: false,
      });
      expect(fx2.store.listAttentionItems({ topicId: topicAId })).toHaveLength(countAfterFirst);

      clock.advanceByMs(50);
      const changed = await fx2.scheduleRunner.runSchedule(scheduleId, {
        digestInput: "flight-price-v2",
        nowMs: now + 250,
      });
      expect(changed.status).toBe(200);
      expect(changed.status === 200 && changed.data).toMatchObject({
        executed: true,
        changed: true,
        attentionCreated: true,
      });
      expect(fx2.store.listAttentionItems({ topicId: topicAId })).toHaveLength(countAfterFirst + 1);
    } finally {
      clock.uninstall();
    }

    // autoDispatch: false approval card & single-turn human preemption (Q3=C)
    const takeoverTopic = fx2.ctx.createTopic({
      title: "接管互斥主题",
      capabilityPackIds: [],
      autoDispatch: false,
      memoryDoc: "",
      workspacePath: null,
    });
    const runDispatch = (input: Parameters<typeof dispatchWorker>[1]) =>
      dispatchWorker(fx2.store, input, {
        activeRunThreadIds: fx2.store.listActiveRunThreadIds(),
        activeHumanTurnWorkerIds: fx2.store.listActiveHumanWorkerIds(),
        focusLeaseActive: isTopicFocusLeaseActive(fx2.store, input.topicId),
      });

    const unapproved = runDispatch({
      topicId: takeoverTopic.id,
      task: "巡检仓库变更",
      requestedBy: "secretary",
    });
    expect(unapproved.accepted).toBe(false);
    if (!unapproved.accepted) {
      expect(unapproved.code).toBe("approval_required");
    }
    const cards = fx2.store.listAttentionItems({ topicId: takeoverTopic.id });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.type).toBe("APPROVAL_DISPATCH");
    expect(cards[0]?.payload).toMatchObject({
      requestedBy: "secretary",
      task: "巡检仓库变更",
    });

    const approved = runDispatch({
      topicId: takeoverTopic.id,
      task: "巡检仓库变更",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    expect(approved.accepted).toBe(true);
    if (!approved.accepted) return;
    const workerId = approved.workerSessionId;

    const humanRun = fx2.store.transaction(() => {
      fx2.store.updateWorkerState(workerId, "running");
      return fx2.store.startRun({
        threadId: workerId,
        submissionId: "human-preempt-1",
        userText: "先别动，我自己排查一下",
        ownerKind: "human",
      });
    });
    expect(fx2.store.isHumanRunning(workerId)).toBe(true);
    expect(
      runDispatch({
        topicId: takeoverTopic.id,
        workerSessionId: workerId,
        task: "自动覆盖任务",
        requestedBy: "secretary",
        approvalConfirmed: true,
      }),
    ).toEqual({ accepted: false, code: "worker_human_busy" });
    expect(
      runDispatch({
        topicId: takeoverTopic.id,
        workerSessionId: workerId,
        task: "定时自动派发",
        requestedBy: "schedule",
        approvalConfirmed: true,
      }),
    ).toEqual({ accepted: false, code: "worker_human_busy" });
    expect(stopWorkerOp(fx2.ctx, workerId)).toEqual({
      status: 409,
      code: "worker_human_busy",
    });

    // Human turn finishes -> worker is immediately dispatchable again
    fx2.store.transaction(() => {
      fx2.store.failRun(workerId, humanRun.runId, "interrupted");
      fx2.store.updateWorkerState(workerId, "done");
    });
    expect(fx2.store.isHumanRunning(workerId)).toBe(false);
    expect(
      runDispatch({
        topicId: takeoverTopic.id,
        workerSessionId: workerId,
        task: "回合结束后继续巡检",
        requestedBy: "secretary",
        approvalConfirmed: true,
      }).accepted,
    ).toBe(true);
  });

  it("covers ScheduleRunner virtual-clock once completion & 409 resume lock, invalid cron 409, CRUD, and A2 bound patrol worker reuse", async () => {
    const wsPatrol = makeTempDir("mgb-ws-patrol-");
    mkdirSync(path.join(wsPatrol, ".desk", "memory"), { recursive: true });
    writeFileSync(path.join(wsPatrol, ".gitignore"), "ignored.tmp\n", "utf8");
    writeFileSync(path.join(wsPatrol, "ignored.tmp"), "noise-0\n", "utf8");
    writeFileSync(path.join(wsPatrol, "status.log"), "2026-12-14 ok errors=0\n", "utf8");

    let patrolWorkerLaunches = 0;
    const fx = createNarrowRuntimeContextFixture({
      env: { DESK_FOCUS_LEASE_MS: "220" },
      onSpawnDelegatedTurn: async (workerSessionId, task) => {
        if (task.includes("巡检 status.log 是否有异常")) {
          patrolWorkerLaunches += 1;
        }
        const run = fx.store.startRun({
          threadId: workerSessionId,
          submissionId: `sched-run-${Date.now()}-${Math.random()}`,
          userText: task,
          ownerKind: "schedule",
        });
        fx.store.completeRun({
          threadId: workerSessionId,
          runId: run.runId,
          replyText: "定时只读巡检完毕，模块状态正常。",
        });
        fx.store.saveWorkerReceipt(
          workerSessionId,
          { status: "done", summary: "定时只读巡检完毕，模块状态正常。" },
          "done",
        );
      },
    });
    cleanups.push(() => fx.close());
    fx.store.ensureSecretarySession();

    const topic = fx.ctx.createTopic({
      title: "定时巡检测试主题",
      capabilityPackIds: ["project_fs", "topic_memory"],
      autoDispatch: false,
      memoryDoc: "初始记忆基线 v1",
      workspacePath: null,
    });

    // 1. Invalid cron cadence -> 409 invalid_schedule_cadence
    const badCadence = getScheduleStore(fx.store).change(fx.ctx, {
      action: "create",
      topicId: topic.id,
      kind: "recurring",
      cronExpr: "invalid-cron-syntax",
      taskPrompt: "非法周期测试",
    });
    expect(badCadence).toEqual({
      status: 409,
      code: "invalid_schedule_cadence",
    });

    // 2. Real ScheduleRunner fires due once schedule via virtual clock -> status=completed, nextRunAt=null, 0 duplicate wakeups, resume -> 409
    const clock = createDeterministicVirtualClock(10_000, 1_765_900_000_000);
    clock.install();
    try {
      const onceCreated = getScheduleStore(fx.store).change(fx.ctx, {
        action: "create",
        topicId: topic.id,
        kind: "once",
        runAt: new Date(Date.now() + 25).toISOString(),
        taskPrompt: "一次性巡检任务",
      });
      expect(onceCreated.status).toBe(201);
      if (onceCreated.status !== 201) return;
      const onceId = onceCreated.data.id;

      const runner = createScheduleRunner(
        {
          store: fx.store,
          emitUpdate: fx.events.emitUpdate,
          isClosed: fx.ctx.isClosed,
        },
        { pollIntervalMs: 40 },
      );
      runner.start();
      try {
        clock.advanceByMs(50);
        await new Promise<void>((r) => setImmediate(r));
        const afterOnce = getScheduleStore(fx.store).getById(onceId);
        expect(afterOnce?.status).toBe("completed");
        expect(afterOnce?.nextRunAt).toBeNull();
        const attnAfterOnce = fx.store.listAttentionItems({
          topicId: topic.id,
        }).length;
        expect(attnAfterOnce).toBe(1);

        // Multiple subsequent poll ticks produce 0 duplicate attention items
        clock.advanceByMs(160);
        await new Promise<void>((r) => setImmediate(r));
        expect(fx.store.listAttentionItems({ topicId: topic.id })).toHaveLength(1);
      } finally {
        runner.stop();
      }

      const resumeOnce = getScheduleStore(fx.store).change(fx.ctx, {
        action: "resume",
        scheduleId: onceId,
      });
      expect(
        getScheduleStore(fx.store).change(fx.ctx, {
          action: "pause",
          scheduleId: onceId,
        }),
      ).toEqual({ status: 409, code: "schedule_already_completed" });
      expect(resumeOnce).toEqual({
        status: 409,
        code: "schedule_already_completed",
      });
    } finally {
      clock.uninstall();
    }

    // 3. Recurring digest dedupe, pause/resume/delete CRUD, and worker_human_busy gate on a manual run
    const recCreated = getScheduleStore(fx.store).change(fx.ctx, {
      action: "create",
      topicId: topic.id,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "周期巡检记忆变化",
    });
    expect(recCreated.status).toBe(201);
    if (recCreated.status !== 201) return;
    const recId = recCreated.data.id;

    const r1 = await fx.scheduleRunner.runSchedule(recId);
    expect(r1.status).toBe(200);
    if (r1.status === 200) {
      expect(r1.data).toMatchObject({
        executed: true,
        changed: true,
        attentionCreated: true,
      });
    }
    const r2 = await fx.scheduleRunner.runSchedule(recId);
    if (r2.status === 200) {
      expect(r2.data).toMatchObject({
        executed: true,
        changed: false,
        attentionCreated: false,
      });
    }

    // Verify SchedulePolicy.serializeDigestInput reacts to owner memories while ignoring agent_inferred
    const digestBase = SchedulePolicy.serializeDigestInput({
      schedule: recCreated.data,
      topicTitle: topic.title,
      rules: [],
      experiences: [{ source: "agent_inferred", summary: "上轮巡检自动压缩经验" }],
      workers: [],
    });
    const digestWithoutInferred = SchedulePolicy.serializeDigestInput({
      schedule: recCreated.data,
      topicTitle: topic.title,
      rules: [],
      experiences: [],
      workers: [],
    });
    expect(digestBase).toBe(digestWithoutInferred);
    const digestWithOwner = SchedulePolicy.serializeDigestInput({
      schedule: recCreated.data,
      topicTitle: topic.title,
      rules: [],
      experiences: [{ source: "owner", summary: "更新后的记忆 v2" }],
      workers: [],
    });
    expect(digestWithOwner).not.toBe(digestBase);

    const r3 = await fx.scheduleRunner.runSchedule(recId, {
      digestInput: digestWithOwner,
    });
    if (r3.status === 200) {
      expect(r3.data).toMatchObject({
        executed: true,
        changed: true,
        attentionCreated: true,
      });
    }

    // Human busy worker on topic blocks schedule with worker_human_busy
    const busyWorker = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "人工焦点测试助手",
      workerState: "running",
    });
    const busyRun = fx.store.startRun({
      threadId: busyWorker.id,
      submissionId: "sched-human-busy-1",
      userText: "人工正在排查",
      ownerKind: "human",
    });
    const blockedByHuman = await fx.scheduleRunner.runSchedule(recId, {
      digestInput: "takeover-digest",
    });
    if (blockedByHuman.status === 200) {
      expect(blockedByHuman.data).toMatchObject({
        executed: false,
        reason: "worker_human_busy",
      });
    }
    fx.store.failRun(busyWorker.id, busyRun.runId, "interrupted");
    fx.store.updateWorkerState(busyWorker.id, "done");

    const paused = getScheduleStore(fx.store).change(fx.ctx, {
      action: "pause",
      scheduleId: recId,
    });
    expect(paused).toMatchObject({ status: 200, data: { status: "paused" } });
    const resumed = getScheduleStore(fx.store).change(fx.ctx, {
      action: "resume",
      scheduleId: recId,
    });
    expect(resumed).toMatchObject({ status: 200, data: { status: "active" } });
    const deleted = getScheduleStore(fx.store).change(fx.ctx, {
      action: "delete",
      scheduleId: recId,
    });
    expect(deleted).toEqual({
      status: 200,
      data: { deleted: true, scheduleId: recId },
    });
    expect(
      getScheduleStore(fx.store)
        .list()
        .some((s) => s.id === recId),
    ).toBe(false);

    // 5. A2 regression: autoDispatch + bound workspace + omitted workerSessionId reuses bound worker & 0-token skips noise
    const patrolTopic = fx.ctx.createTopic({
      title: "A2 自动巡检闭环主题",
      capabilityPackIds: ["project_fs", "topic_memory"],
      autoDispatch: true,
      memoryDoc: "",
      workspacePath: wsPatrol,
    });
    const otherRes = fx.ctx.createCoworkerSession({
      topicId: patrolTopic.id,
      name: "OtherWorker",
      agentType: "general",
    });
    expect(otherRes.status).toBe(201);

    const patrolSched = getScheduleStore(fx.store).change(fx.ctx, {
      action: "create",
      topicId: patrolTopic.id,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "巡检 status.log 是否有异常",
    });
    expect(patrolSched.status).toBe(201);
    if (patrolSched.status !== 201) return;
    expect(patrolSched.data.workerSessionId).toBeNull();

    const firePatrol = async () => {
      const res = await fx.scheduleRunner.runSchedule(patrolSched.data.id);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await fx.flushBackground();
      return res;
    };

    const pRun1 = await firePatrol();
    expect(pRun1.status).toBe(200);
    if (pRun1.status !== 200) return;
    expect(pRun1.data.changed).toBe(true);
    const boundWorkerId = pRun1.data.schedule.workerSessionId;
    expect(boundWorkerId).toBeTruthy();
    expect(patrolWorkerLaunches).toBe(1);

    // Gitignored file + read-only mirror file -> changed=false, +0 LLM launches
    writeFileSync(path.join(wsPatrol, "ignored.tmp"), "noise-1\n", "utf8");
    writeFileSync(path.join(wsPatrol, "RULES.md"), "mirror-noise\n", "utf8");
    writeFileSync(path.join(wsPatrol, "MEMORY.md"), "mirror-noise\n", "utf8");
    writeFileSync(path.join(wsPatrol, ".desk", "memory", "RULES.md"), "desk-mirror\n", "utf8");

    const pRun2 = await firePatrol();
    expect(pRun2.status === 200 && pRun2.data.changed).toBe(false);
    expect(patrolWorkerLaunches).toBe(1);

    // Real business file change -> changed=true, reuses exact same boundWorkerId without slot leak
    writeFileSync(path.join(wsPatrol, "status.log"), "2026-12-14 alert errors=3\n", "utf8");
    const pRun3 = await firePatrol();
    expect(pRun3.status === 200 && pRun3.data.changed).toBe(true);
    expect(pRun3.status === 200 && pRun3.data.schedule.workerSessionId).toBe(boundWorkerId);
    expect(patrolWorkerLaunches).toBe(2);
    const patrolWorkers = fx.store
      .listWorkerSessions(patrolTopic.id)
      .filter((w) => w.id !== (otherRes.status === 201 ? otherRes.data.id : ""));
    expect(patrolWorkers).toHaveLength(1);

    // Dismissing bound worker allows clean rebinding on next digest change
    if (boundWorkerId) {
      dismissCoworkerOp(fx.ctx, boundWorkerId);
      const latestSched = getScheduleStore(fx.store).getById(patrolSched.data.id);
      if (latestSched) {
        const dNext = fx.scheduleRunner.buildDigestInput(latestSched);
        const rebound = await fx.scheduleRunner.runSchedule(latestSched.id, {
          digestInput: `${dNext}-rebind`,
        });
        expect(rebound.status === 200 && rebound.data.executed && rebound.data.changed).toBe(true);
        if (rebound.status === 200) {
          expect(rebound.data.schedule.workerSessionId).toBeTruthy();
          expect(rebound.data.schedule.workerSessionId).not.toBe(boundWorkerId);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        await fx.flushBackground();
      }
    }
  });

  it("covers custom ScheduleExternalProbePort and built-in HTTP HEAD ETag/Last-Modified 304 skip + timeout safe degradation", async () => {
    const wsDir = makeTempDir("mgb-ws-probe-");
    writeFileSync(path.join(wsDir, "status.log"), "ok\n", "utf8");

    let workerWakeups = 0;
    const fx = createNarrowRuntimeContextFixture({
      onSpawnDelegatedTurn: async (wId, prompt) => {
        workerWakeups += 1;
        const run = fx.store.startRun({
          threadId: wId,
          submissionId: `probe-run-${workerWakeups}`,
          userText: prompt,
          ownerKind: "schedule",
        });
        fx.store.completeRun({
          threadId: wId,
          runId: run.runId,
          replyText: "probe handled",
        });
        fx.store.saveWorkerReceipt(wId, { status: "done", summary: "probe handled" }, "done");
      },
    });
    cleanups.push(() => fx.close());
    fx.store.ensureSecretarySession();

    const runWithProbe = async (scheduleId: string, probe: ScheduleProbeFn) => {
      const res = await fx.scheduleRunner.runSchedule(scheduleId, {
        externalProbe: probe,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await fx.flushBackground();
      return res;
    };

    // Part A: Custom ScheduleExternalProbePort
    let currentExternalEtag = 'W/"etag-v1"';
    let shouldThrow = false;
    let probeCalls = 0;
    const customTopic = fx.ctx.createTopic({
      title: "外部探针预检主题",
      capabilityPackIds: ["project_fs"],
      autoDispatch: true,
      memoryDoc: "",
      workspacePath: wsDir,
    });
    const customProbe: ScheduleProbeFn = async ({ schedule, topic }) => {
      probeCalls += 1;
      expect(topic?.title).toBe("外部探针预检主题");
      expect(schedule.taskPrompt).toContain("外部源 ETag 变更巡检");
      if (shouldThrow) throw new Error("simulated_upstream_head_timeout");
      return { "https://feed.example.local/releases": currentExternalEtag };
    };
    const customSched = getScheduleStore(fx.store).change(fx.ctx, {
      action: "create",
      topicId: customTopic.id,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "外部源 ETag 变更巡检",
    });
    expect(customSched.status).toBe(201);
    if (customSched.status !== 201) return;

    const c1 = await runWithProbe(customSched.data.id, customProbe);
    expect(c1.status === 200 && c1.data.changed).toBe(true);
    expect(workerWakeups).toBe(1);
    expect(probeCalls).toBe(1);

    const c2 = await runWithProbe(customSched.data.id, customProbe);
    expect(c2.status === 200 && c2.data.changed).toBe(false);
    expect(workerWakeups).toBe(1);
    expect(probeCalls).toBe(2);

    currentExternalEtag = 'W/"etag-v2"';
    const c3 = await runWithProbe(customSched.data.id, customProbe);
    expect(c3.status === 200 && c3.data.changed).toBe(true);
    expect(workerWakeups).toBe(2);
    expect(probeCalls).toBe(3);

    shouldThrow = true;
    const cErr = await runWithProbe(customSched.data.id, customProbe);
    expect(cErr.status).toBe(200);
    expect(cErr.status === 200 && cErr.data.executed).toBe(true);
    expect(probeCalls).toBe(4);

    // Part B: Built-in HTTP HEAD ScheduleExternalProbePort adapter over real loopback HTTP
    let feedMode: "etag" | "last-modified" = "etag";
    let feedEtag = '"rel-etag-v1"';
    const feedLastModified = "Wed, 16 Dec 2026 00:00:00 GMT";
    let feedDelayMs = 0;
    const observedHeadReqs: Array<{
      method: string | undefined;
      ifNoneMatch: string | null;
      ifModifiedSince: string | null;
    }> = [];

    const feedServer = createServer(async (req, res) => {
      observedHeadReqs.push({
        method: req.method,
        ifNoneMatch: (req.headers["if-none-match"] as string | undefined) ?? null,
        ifModifiedSince: (req.headers["if-modified-since"] as string | undefined) ?? null,
      });
      if (feedDelayMs > 0) {
        await new Promise<void>((resolve) => {
          startUnrefTimer(resolve, feedDelayMs);
        });
      }
      if (res.destroyed) return;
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
    const feedPort = (feedServer.address() as AddressInfo).port;
    const feedEtagUrl = `http://127.0.0.1:${feedPort}/releases?channel=stable`;
    const feedLmUrl = `http://127.0.0.1:${feedPort}/changelog`;

    try {
      const httpProbe = createHttpScheduleProbe({
        timeoutMs: 400,
        allowedLoopbackOriginsForTesting: new Set([`http://127.0.0.1:${feedPort}`]),
      });
      const hpTopic = fx.ctx.createTopic({
        title: "HTTP HEAD 探针回环验证主题",
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsDir,
      });
      const hpSched = getScheduleStore(fx.store).change(fx.ctx, {
        action: "create",
        topicId: hpTopic.id,
        kind: "recurring",
        cronExpr: "every:1h",
        taskPrompt: `HTTP_HEAD_PROBE_PATROL ${feedEtagUrl}`,
      });
      expect(hpSched.status).toBe(201);
      if (hpSched.status !== 201) return;

      const baseWakeups = workerWakeups;
      const h1 = await runWithProbe(hpSched.data.id, httpProbe);
      expect(h1.status === 200 && h1.data.changed).toBe(true);
      expect(observedHeadReqs.at(-1)?.method).toBe("HEAD");
      expect(observedHeadReqs.at(-1)?.ifNoneMatch).toBeNull();
      expect(workerWakeups).toBe(baseWakeups + 1);

      const h2 = await runWithProbe(hpSched.data.id, httpProbe);
      expect(h2.status === 200 && h2.data.changed).toBe(false);
      expect(observedHeadReqs.at(-1)?.ifNoneMatch).toBe('"rel-etag-v1"');
      expect(workerWakeups).toBe(baseWakeups + 1);

      feedEtag = '"rel-etag-v2"';
      const h3 = await runWithProbe(hpSched.data.id, httpProbe);
      expect(h3.status === 200 && h3.data.changed).toBe(true);
      expect(workerWakeups).toBe(baseWakeups + 2);

      feedDelayMs = 900;
      const hTimeout = await runWithProbe(hpSched.data.id, httpProbe);
      feedDelayMs = 0;
      expect(hTimeout.status).toBe(200);
      expect(hTimeout.status === 200 && hTimeout.data.executed).toBe(true);

      feedMode = "last-modified";
      const lmSched = getScheduleStore(fx.store).change(fx.ctx, {
        action: "create",
        topicId: hpTopic.id,
        kind: "recurring",
        cronExpr: "every:1h",
        taskPrompt: `HTTP_HEAD_PROBE_PATROL ${feedLmUrl}`,
      });
      expect(lmSched.status).toBe(201);
      if (lmSched.status !== 201) return;

      const preLmWakeups = workerWakeups;
      const lm1 = await runWithProbe(lmSched.data.id, httpProbe);
      expect(lm1.status === 200 && lm1.data.changed).toBe(true);
      expect(workerWakeups).toBe(preLmWakeups + 1);

      const lm2 = await runWithProbe(lmSched.data.id, httpProbe);
      expect(lm2.status === 200 && lm2.data.changed).toBe(false);
      expect(observedHeadReqs.at(-1)?.ifModifiedSince).toBe(feedLastModified);
      expect(workerWakeups).toBe(preLmWakeups + 1);
    } finally {
      await closeServer(feedServer);
    }
  });

  it("covers runScheduleWithContextOp auto-dispatch leaving exactly 1 open READY_FOR_REVIEW card", async () => {
    const ws = makeTempDir("mgb-sched-c2-");
    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const driver = {
      ...createInertTurnDriver(),
      executeTurn: async () => makeCompletedTurnResult("定时巡检完成，一切正常。"),
    };
    fx = createNarrowRuntimeContextFixture({
      driver,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wId, task, owner, opts) =>
        engine.spawnDelegatedTurn(wId, task, owner, opts),
    });
    cleanups.push(() => fx.close());
    engine = createSessionTurnEngine(fx.ctx);

    const schedTopic = fx.ctx.createTopic({
      title: "定时巡检主题",
      workspacePath: ws,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const schedCreated = getScheduleStore(fx.store).change(fx.ctx, {
      action: "create",
      topicId: schedTopic.id,
      kind: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      taskPrompt: "执行定时巡检并汇报状态",
    });
    expect(schedCreated.status).toBe(201);
    if (schedCreated.status !== 201) return;

    const schedRun = await fx.scheduleRunner.runSchedule(schedCreated.data.id, {
      digestInput: "empirical-schedule-tick-1",
    });
    expect(schedRun.status).toBe(200);
    if (schedRun.status === 200) expect(schedRun.data.executed).toBe(true);

    for (let i = 0; i < 12; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await fx.flushBackground();
      const w = fx.ctx.getDeskSnapshot().topics.find((t) => t.id === schedTopic.id)?.workers[0];
      if (w?.workerState === "done" && fx.store.getActiveRunId("secretary") === null) break;
    }

    const openSchedReady = fx.ctx
      .getDeskSnapshot()
      .attentionItems.filter(
        (i) => i.topicId === schedTopic.id && i.type === "READY_FOR_REVIEW" && i.status === "open",
      );
    expect(openSchedReady).toHaveLength(1);
  });

  it("evaluates SchedulePolicy cadence parsing, tick decisions, and digest permutation invariance", () => {
    const makeRng = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0x100000000;
      };
    };
    expect(SchedulePolicy.parseCadence("every:15m")).toEqual({
      type: "interval",
      intervalMs: 900_000,
    });
    expect(SchedulePolicy.parseCadence("30 9 * * *")).toEqual({
      type: "daily",
      hour: 9,
      minute: 30,
    });

    const tickNoop = SchedulePolicy.evaluateTick({
      schedule: {
        id: "s-1",
        topicId: "t-1",
        workerSessionId: "w-patrol",
        kind: "recurring",
        cronExpr: "every:10m",
        status: "active",
        lastDigestHash: "digest-same",
      },
      topic: { id: "t-1", autoDispatch: true },
      topicWorkers: [{ id: "w-patrol", workerState: "done" }],
      digestHash: "digest-same",
      nowMs: 1_700_000_000_000,
    });
    expect(tickNoop.action).toBe("noop");

    // Permutation & trim-collision determinism + patrol self-receipt & inferred-memory exclusion
    const rng = makeRng(0x5c4ed001);
    const baseEntries: Array<[string, string]> = [
      ["probe_z", "val_z"],
      ["probe_a", "val_a"],
      ["probe_Ａ", "fullwidth"],
      ["probe_🚀", "astral"],
      [" collision ", "padded_raw"],
      ["collision", "exact_raw"],
    ];
    const baseline = SchedulePolicy.serializeDigestInput({
      schedule: {
        topicId: "t-1",
        workerSessionId: "w-patrol",
        taskPrompt: "check health",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      topicTitle: "Ops",
      rules: [
        { source: "owner", summary: "owner rule" },
        { source: "compaction", summary: "ignored inferred" },
      ],
      experiences: [
        { source: "owner", summary: "owner exp" },
        { source: "agent", summary: "ignored agent exp" },
      ],
      workers: [
        {
          id: "w-patrol",
          workerState: "done",
          lastReceipt: { summary: "self patrol receipt" },
        },
        {
          id: "w-peer",
          workerState: "done",
          lastReceipt: { summary: "peer receipt" },
        },
      ],
      externalDigests: Object.fromEntries(baseEntries),
    });
    expect(baseline).not.toContain("self patrol receipt");
    expect(baseline).not.toContain("ignored agent exp");
    expect(baseline).toContain("peer receipt");

    for (let trial = 0; trial < 24; trial += 1) {
      const perm = [...baseEntries];
      for (let i = perm.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const left = perm[i];
        const right = perm[j];
        if (!left || !right) continue;
        perm[i] = right;
        perm[j] = left;
      }
      const candidate = SchedulePolicy.serializeDigestInput({
        schedule: {
          topicId: "t-1",
          workerSessionId: "w-patrol",
          taskPrompt: "check health",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
        topicTitle: "Ops",
        rules: [{ source: "owner", summary: "owner rule" }],
        experiences: [{ source: "owner", summary: "owner exp" }],
        workers: [
          {
            id: "w-patrol",
            workerState: "done",
            lastReceipt: { summary: `changed-self-${trial}` },
          },
          {
            id: "w-peer",
            workerState: "done",
            lastReceipt: { summary: "peer receipt" },
          },
        ],
        externalDigests: Object.fromEntries(perm),
      });
      expect(candidate).toBe(baseline);
    }
  });
});

describe("ScheduleStore standalone local DDL & SqliteExecutor savepoint/afterCommit semantics", () => {
  it("bootstraps local schedules STRICT DDL on a bare SqliteExecutor without DeskStore/openDatabase, enforces CHECK constraints, and rolls back nested SAVEPOINTs & afterCommit effects", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE topics (id TEXT PRIMARY KEY NOT NULL) STRICT;
        CREATE TABLE threads (id TEXT PRIMARY KEY NOT NULL) STRICT;
        INSERT INTO topics (id) VALUES ('topic-1');
      `);
      const executor = new SqliteExecutor(db);
      const schedules = new ScheduleStore(executor);

      const committedEvents: string[] = [];
      const created = executor.transaction(() => {
        executor.afterCommit(() => committedEvents.push("outer-create"));
        const s1 = schedules.create({
          topicId: "topic-1",
          kind: "recurring",
          cronExpr: "every:15m",
          taskPrompt: "定期检查构建状态",
          nextRunAt: "2026-12-17T00:00:00.000Z",
        });

        expect(() =>
          executor.transaction(() => {
            executor.afterCommit(() => committedEvents.push("inner-rolled-back"));
            schedules.create({
              topicId: "topic-1",
              kind: "once",
              runAt: "2026-12-17T01:00:00.000Z",
              taskPrompt: "将被回滚的子事务任务",
            });
            throw new Error("abort_inner_savepoint");
          }),
        ).toThrow("abort_inner_savepoint");

        return s1;
      });

      expect(committedEvents).toEqual(["outer-create"]);
      expect(schedules.list("topic-1").map((s) => s.id)).toEqual([created.id]);
      expect(schedules.listDue("2026-12-17T00:05:00.000Z").map((s) => s.id)).toEqual([created.id]);

      const paused = schedules.updateStatus(created.id, "paused");
      expect(paused?.status).toBe("paused");
      expect(schedules.listDue("2026-12-17T00:05:00.000Z")).toEqual([]);

      // SQLite STRICT & CHECK constraint enforcement on local SCHEDULE_SCHEMA_DDL
      expect(() =>
        db
          .prepare(
            `INSERT INTO schedules (
               id, topic_id, kind, cron_expr, run_at, task_prompt, status, created_at, updated_at
             ) VALUES ('bad-once', 'topic-1', 'once', 'every:1h', '2026-12-17T00:00:00.000Z', '"ok"', 'active', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/);

      expect(schedules.delete(created.id)).toBe(true);
      expect(schedules.getById(created.id)).toBeNull();
    } finally {
      db.close();
    }
  });
});

it("retries lazy schedule DDL after rollback of the outer transaction or a savepoint", () => {
  const db = new DatabaseSync(":memory:");
  const sql = new SqliteExecutor(db);
  const rollback = () => {
    expect(() =>
      sql.transaction(() => {
        expect(getScheduleStore(sql).list()).toEqual([]);
        throw new Error("cancel setup");
      }),
    ).toThrow("cancel setup");
  };
  try {
    rollback();
    sql.transaction(rollback);
    expect(getScheduleStore(sql).list()).toEqual([]);
  } finally {
    db.close();
  }
});
