import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { httpEndpoints } from "../../shared/http.js";
import type { DeskCreateScheduleBody } from "../../shared/schedule-protocol.js";
import {
  modelTransport,
  sseText,
  sseToolCall,
  readWireMsgText as wireText,
} from "../http/openai-stream-fixture.js";
import {
  captureDatabase,
  createTurnProject,
  createTurnService,
} from "../http/turn-service-fixture.js";
import { SqliteExecutor } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { getScheduleStore, ScheduleStore } from "./schedule-runner.js";

const ep = httpEndpoints.deskMutateSchedule;
function schedules(fx: ReturnType<typeof createTurnService>) {
  const post = (data: unknown) => fx.post(ep.path, data);
  const create = async (body: DeskCreateScheduleBody) => {
    const res = await post({ action: "create", ...body });
    expect(res.status).toBe(201);
    return ep.actions.create.responseSchema.parse(await res.json());
  };
  const recurring = (topicId: string, taskPrompt: string) =>
    create({ topicId, kind: "recurring", cronExpr: "every:1h", taskPrompt });
  const run = async (scheduleId: string, digestInput?: string) => {
    const res = await post({ action: "run", scheduleId, digestInput });
    expect(res.status).toBe(200);
    return ep.actions.run.responseSchema.parse(await res.json());
  };
  return { ...fx, postSchedule: post, create, recurring, run };
}

it("persists a human focus lease across restart, then opens approval only for changed digests", async () => {
  const backup = captureDatabase();
  const clock = createDeterministicVirtualClock();
  const env = { DESK_FOCUS_LEASE_MS: "100" };
  let situation = "";
  const llm = modelTransport(({ secretary, user }) => {
    if (secretary) situation = user;
    return sseText("已按新预算 2 万更新酒店备选");
  });
  const before = schedules(createTurnService(llm, { clock, env, onSeedDatabase: backup.record }));
  const { id: topicId } = await before.createTopic({ title: "东京出差筹备", autoDispatch: false });
  const { id: workerId } = await before.createWorker({ topicId, name: "行程搭档" });
  await before.sendAndWait(workerId, "选择酒店");
  await before.sendAndWait("secretary", "检查项目进展");
  expect(situation).toContain("已按新预算 2 万更新酒店备选");
  expect(situation).not.toContain("memoryExcerpt");
  const { id } = await before.recurring(topicId, "巡检机票价格");
  const restore = backup.checkpoint();
  before.close();

  const fx = schedules(createTurnService(llm, { clock, env, onSeedDatabase: restore }));
  const cards = () =>
    fx.store.listAttentionItems({ topicId }).filter((i) => i.type === "APPROVAL_DISPATCH");
  const run = (value = "flight-v1") => fx.run(id, value);
  clock.advanceByMs(99);
  expect(await run()).toMatchObject({
    executed: false,
    reason: "focus_lease_active",
    attentionCreated: false,
  });
  expect(cards()).toEqual([]);
  clock.advanceByMs(1);
  expect(await run()).toMatchObject({ executed: true, changed: true, attentionCreated: true });
  expect(cards()).toMatchObject([{ payload: { scheduleId: id, task: "巡检机票价格" } }]);
  expect(await run()).toMatchObject({ executed: true, changed: false, attentionCreated: false });
  expect(cards()).toHaveLength(1);
  expect(await run("flight-v2")).toMatchObject({
    executed: true,
    changed: true,
    attentionCreated: true,
  });
  expect(cards()).toHaveLength(2);
});

it("fires a one-shot job once at its due poll and rejects invalid and terminal changes", async () => {
  const clock = createDeterministicVirtualClock();
  const fx = schedules(
    createTurnService(
      modelTransport(() => sseText("ok")),
      {
        clock,
        env: { DESK_DISABLE_SCHEDULE_RUNNER: "0", DESK_SCHEDULE_POLL_MS: "40" },
      },
    ),
  );
  const { id: topicId } = await fx.createTopic({ title: "定时巡检", autoDispatch: false });
  const invalid = await fx.postSchedule({
    action: "create",
    topicId,
    kind: "recurring",
    cronExpr: "bad-cron",
    taskPrompt: "非法周期",
  });
  expect(invalid.status).toBe(409);
  expect(await invalid.json()).toEqual({ error: { code: "invalid_schedule_cadence" } });
  const { id: scheduleId } = await fx.create({
    topicId,
    kind: "once",
    runAt: new Date(clock.nowMs() + 25).toISOString(),
    taskPrompt: "一次性巡检",
  });
  const jobs = getScheduleStore(fx.store);
  clock.advanceByMs(39);
  expect(jobs.getById(scheduleId)?.status).toBe("active");
  clock.advanceByMs(1);
  await fx.wait(() => jobs.getById(scheduleId)?.status === "completed");
  expect(jobs.getById(scheduleId)).toMatchObject({
    status: "completed",
    nextRunAt: null,
    lastRunAt: new Date(clock.nowMs()).toISOString(),
  });
  clock.advanceByMs(200);
  expect(fx.store.listAttentionItems({ topicId })).toHaveLength(1);
  for (const action of ["pause", "resume"]) {
    const res = await fx.postSchedule({ action, scheduleId });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: "schedule_already_completed" } });
  }
  fx.close();
  expect(clock.pendingDelays()).toEqual([]);
});

it("blocks a scheduled takeover throughout a human turn, then resumes and reacts to owner memory", async () => {
  const clock = createDeterministicVirtualClock();
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const fx = schedules(
    createTurnService(
      modelTransport(async ({ secretary }) => {
        if (!secretary) await hold;
        return sseText("任务结束。");
      }),
      { clock, env: { DESK_FOCUS_LEASE_MS: "10" } },
    ),
  );
  const { id: topicId } = await fx.createTopic({
    title: "人工接管",
    autoDispatch: false,
    capabilityPackIds: ["topic_memory"],
  });
  const { id: scheduleId } = await fx.recurring(topicId, "周期巡检记忆变化");
  const worker = await fx.createWorker({ topicId, name: "人工焦点测试助手" });
  expect((await fx.send(worker.id, { text: "人工正在排查" })).status).toBe(200);
  clock.advanceByMs(11);
  expect(await fx.run(scheduleId)).toMatchObject({ executed: false, reason: "worker_human_busy" });
  finish();
  await fx.wait(() => !fx.store.isHumanRunning(worker.id));
  expect(await fx.run(scheduleId)).toMatchObject({ changed: true, attentionCreated: true });
  expect(await fx.run(scheduleId)).toMatchObject({ changed: false, attentionCreated: false });
  const mem = await fx.post(httpEndpoints.deskMutateMemory.path, {
    action: "create",
    topicId,
    scope: "topic",
    kind: "experience",
    summary: "新的巡检要求",
    detail: "仅在工作日提醒",
  });
  expect(mem.status).toBe(201);
  expect(await fx.run(scheduleId)).toMatchObject({ changed: true, attentionCreated: true });
  for (const [action, status] of [
    ["pause", "paused"],
    ["resume", "active"],
  ] as const) {
    const res = await fx.postSchedule({ action, scheduleId });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status });
  }
  const del = await fx.postSchedule({ action: "delete", scheduleId });
  expect(await del.json()).toEqual({ deleted: true, scheduleId });
  expect((await fx.postSchedule({ action: "run", scheduleId })).status).toBe(404);
});

async function patrol(options: Parameters<typeof createTurnProject>[1] = {}) {
  const workerRequests: string[] = [];
  const project = await createTurnProject(
    modelTransport(({ user, secretary }) => {
      if (!secretary) workerRequests.push(user);
      return sseText("定时巡检完毕。");
    }),
    { topicTitle: "外部巡检", capabilityPackIds: ["project_fs"], ...options },
  );
  const fx = schedules(project);
  async function fire(id: string) {
    const result = await fx.run(id);
    const workerId = result.schedule.workerSessionId;
    if (result.changed && workerId)
      await fx.wait(
        () =>
          fx.store.getWorkerSession(workerId)?.workerState === "done" &&
          !fx.store.getActiveRunId(workerId) &&
          !fx.store.getActiveRunId("secretary"),
      );
    return result;
  }
  return { ...fx, workspace: project.workspace, topicId: project.topicId, workerRequests, fire };
}

it("excludes ignored files and memory mirrors, reuses a patrol worker, then rebinds after dismissal", async () => {
  const fx = await patrol();
  const put = (file: string, text: string) => writeFileSync(path.join(fx.workspace, file), text);
  mkdirSync(path.join(fx.workspace, ".desk", "memory"), { recursive: true });
  put(".gitignore", "ignored.tmp\n");
  put("ignored.tmp", "noise-0");
  put("status.log", "ok");
  const { topicId } = fx;
  const other = await fx.createWorker({ topicId, name: "OtherWorker" });
  const job = await fx.recurring(topicId, "巡检 status.log 是否有异常");
  expect(job.workerSessionId).toBeNull();
  const first = await fx.fire(job.id);
  const workerId = first.schedule.workerSessionId;
  if (!workerId) throw new Error("No worker assigned");
  expect(workerId).not.toBe(other.id);
  expect(fx.workerRequests).toEqual([expect.stringContaining("巡检 status.log")]);
  expect(
    fx.store
      .listAttentionItems({ status: "open", topicId })
      .filter((i) => i.type === "READY_FOR_REVIEW"),
  ).toHaveLength(1);
  for (const file of ["ignored.tmp", "RULES.md", "MEMORY.md", ".desk/memory/RULES.md"])
    put(file, "noise-1");
  expect((await fx.fire(job.id)).changed).toBe(false);
  expect(fx.workerRequests).toHaveLength(1);
  put("status.log", "alert errors=3");
  expect(await fx.fire(job.id)).toMatchObject({
    changed: true,
    schedule: { workerSessionId: workerId },
  });
  expect(fx.workerRequests).toHaveLength(2);
  expect(fx.store.listWorkerSessions(topicId)).toHaveLength(2);
  await fx.perform("dismiss_coworker", { workerId });
  put("status.log", "alert errors=4");
  const next = await fx.fire(job.id);
  expect(next.changed).toBe(true);
  expect(next.schedule.workerSessionId).toBeTruthy();
  expect(next.schedule.workerSessionId).not.toBe(workerId);
  expect(fx.workerRequests).toHaveLength(3);
});

it("wakes a worker for new external digests and still executes a poll after probe failure", async () => {
  let etag = "v1";
  const observed: string[] = [];
  const fx = await patrol({
    externalProbe: async ({ schedule, topic }) => {
      observed.push([topic?.title, schedule.taskPrompt].join("/"));
      if (!etag) throw new Error("simulated_upstream_head_timeout");
      return { releases: etag };
    },
  });
  const { topicId } = fx;
  const { id } = await fx.recurring(topicId, "外部源 ETag 变更巡检");
  expect((await fx.fire(id)).changed).toBe(true);
  expect((await fx.fire(id)).changed).toBe(false);
  expect(fx.workerRequests).toHaveLength(1);
  etag = "v2";
  expect((await fx.fire(id)).changed).toBe(true);
  expect(fx.workerRequests).toHaveLength(2);
  etag = "";
  expect((await fx.fire(id)).executed).toBe(true);
  expect(observed).toEqual(Array(4).fill("外部巡检/外部源 ETag 变更巡检"));
});

it.each(["etag", "last-modified"])(
  "sends a conditional HEAD using %s and suppresses 304 wakeups",
  async (header) => {
    let token = header === "etag" ? '"rel-v1"' : "Wed, 16 Dec 2026 00:00:00 GMT";
    const condition = header === "etag" ? "if-none-match" : "if-modified-since";
    const seen: Array<[string, string | null]> = [];
    const fx = await patrol({
      externalProbeOptions: {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (input, init) => {
          const req = new Request(input, init);
          const value = req.headers.get(condition);
          seen.push([req.method, value]);
          if (!token) throw new DOMException("Request timed out", "TimeoutError");
          return new Response(null, {
            status: value === token ? 304 : 200,
            headers: { [header]: token },
          });
        },
      },
    });
    const { topicId } = fx;
    const { id } = await fx.recurring(topicId, "HEAD https://releases.example/feed?channel=stable");
    expect((await fx.fire(id)).changed).toBe(true);
    expect((await fx.fire(id)).changed).toBe(false);
    expect(seen).toEqual([
      ["HEAD", null],
      ["HEAD", token],
    ]);
    expect(fx.workerRequests).toHaveLength(1);
    token = header === "etag" ? '"rel-v2"' : "Thu, 17 Dec 2026 00:00:00 GMT";
    expect((await fx.fire(id)).changed).toBe(true);
    expect(fx.workerRequests).toHaveLength(2);
    token = "";
    expect((await fx.fire(id)).executed).toBe(true);
  },
);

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

it("rejects an invalid cadence, rolls back schedule events and fences a late delete", async () => {
  const gate = () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ready, release };
  };
  let topicId = "";
  const ready = gate(),
    resume = gate();
  const updates: string[] = [];
  const responses: unknown[] = [];
  const fx = createTurnService(
    modelTransport(async ({ results }) => {
      if (results.length) responses.push(JSON.parse(wireText(results.at(-1))));
      if (results.length < 2)
        return sseToolCall("manage_schedule", {
          action: "create",
          topicId,
          kind: "recurring",
          taskPrompt: "inspect",
          cronExpr: results.length ? "every:1h" : "nonsense",
        });
      ready.release();
      await resume.ready;
      return sseToolCall("manage_schedule", {
        action: "delete",
        scheduleId: schedules.list()[0]?.id,
      });
    }),
  );
  topicId = fx.desk.createTopic({ title: "schedule" }).id;
  const schedules = getScheduleStore(fx.store);
  fx.events.subscribe(({ event, data }) => {
    if (event === "desk.updated" && data.reason === "schedule_updated") updates.push(data.reason);
  });
  expect(() =>
    fx.store.transaction(() => {
      schedules.change(
        { store: fx.store, emitUpdate: fx.events.emitUpdate },
        {
          action: "create",
          topicId,
          kind: "recurring",
          taskPrompt: "inspect",
          cronExpr: "every:1h",
        },
      );
      expect(schedules.list()).toHaveLength(1);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(schedules.list()).toHaveLength(0);
  expect(updates).toHaveLength(0);
  await fx.send("secretary", { text: "schedule a patrol" });
  await ready.ready;
  expect(responses).toMatchObject([
    { ok: false, code: "invalid_schedule_cadence" },
    { ok: true, schedule: { topicId, status: "active" } },
  ]);
  const before = schedules.list();
  expect(before).toHaveLength(1);
  fx.store.mailbox.bumpThreadEpoch("secretary");
  resume.release();
  await nextTurn();
  expect(schedules.list()).toEqual(before);
  expect(updates).toHaveLength(1);
});
