import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createKernelApp } from "../app.js";
import { grantModuleStorage } from "../core/capabilities.js";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { SessionEngine } from "../session.js";
import { rmSafeSync } from "../workspace.js";
import { nextCronTimeMs, parseCronExpression } from "./cron.js";
import { createSchedulesRoutes } from "./routes.js";
import { testManager } from "./schedule-fixture.js";
import { registerScheduleProbe, unregisterScheduleProbe } from "./schedules.js";
import { SCHEDULE_TABLES, scheduleData } from "./store.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("schedules vertical module & 5-field cron parser", () => {
  it("parses wildcards, steps, ranges, lists, and Sunday=7", () => {
    const cron = parseCronExpression("*/15 9-17 1,15 * 7");
    expect([...cron.minutes]).toEqual([0, 15, 30, 45]);
    expect(cron.hours.has(9)).toBe(true);
    expect(cron.hours.has(17)).toBe(true);
    expect(cron.hours.has(18)).toBe(false);
    expect([...cron.doms]).toEqual([1, 15]);
    expect(cron.dows.has(0)).toBe(true);
    expect(cron.dows.has(7)).toBe(false);
  });

  it("rejects malformed cron expressions", () => {
    expect(() => parseCronExpression("0 9 * *")).toThrow(/5 fields/);
    expect(() => parseCronExpression("60 9 * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("*/0 9 * * *")).toThrow(/Invalid cron step/);
  });

  it("computes exact next run timestamp strictly after reference time", () => {
    const ref = new Date(2026, 5, 10, 8, 30, 45, 0).getTime();
    const next = nextCronTimeMs("0 9 * * *", ref);
    const d = new Date(next);
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(5);
    expect(d.getDate()).toBe(10);
    expect(d.getHours()).toBe(9);
    expect(d.getMinutes()).toBe(0);
    expect(next).toBeGreaterThan(ref);
  });

  it("supports native Intl IANA timeZone scheduling (UTC, Asia/Shanghai, America/New_York, DST)", () => {
    // 2026-06-10T00:30:00Z is 08:30 in Asia/Shanghai (UTC+8) and 20:30 on June 9 in America/New_York (UTC-4)
    const refUtc = Date.UTC(2026, 5, 10, 0, 30, 0);

    // 09:00 Asia/Shanghai => 01:00 UTC same day
    const nextShanghai = nextCronTimeMs("0 9 * * *", refUtc, "Asia/Shanghai");
    expect(nextShanghai).toBe(Date.UTC(2026, 5, 10, 1, 0, 0));

    // 09:00 UTC => 09:00 UTC same day
    const nextUtc = nextCronTimeMs("0 9 * * *", refUtc, "UTC");
    expect(nextUtc).toBe(Date.UTC(2026, 5, 10, 9, 0, 0));

    // 09:00 America/New_York (EDT, UTC-4) => 13:00 UTC on June 10
    const nextNy = nextCronTimeMs("0 9 * * *", refUtc, "America/New_York");
    expect(nextNy).toBe(Date.UTC(2026, 5, 10, 13, 0, 0));

    // DST spring-forward in America/New_York: 2026-03-08 02:00 jumps to 03:00 (EST UTC-5 -> EDT UTC-4)
    const preDst = Date.UTC(2026, 2, 8, 6, 30, 0); // 01:30 EST
    const nextDst = nextCronTimeMs("30 3 * * *", preDst, "America/New_York");
    expect(nextDst).toBe(Date.UTC(2026, 2, 8, 7, 30, 0)); // 03:30 EDT

    // Rejects invalid IANA timeZone
    expect(() => nextCronTimeMs("0 9 * * *", refUtc, "Invalid/Zone_Name")).toThrow();
  });

  it("supports cron/once/interval create and PATCH via HTTP API", async () => {
    const ws = makeTempDir("fp-cron-ws-");
    writeFileSync(path.join(ws, "README.md"), "# cron\n", "utf8");

    const inst = createKernelApp({
      dbPath: path.join(ws, "desk.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
    });
    onTestFinished(() => inst.close());

    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Cron Topic", workspacePath: ws }),
    });
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const badRes = await inst.app.request("/api/schedules", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({
        topicId: topic.id,
        title: "Bad Cron",
        prompt: "noop",
        kind: "cron",
        cronExpr: "invalid",
      }),
    });
    expect(badRes.status).toBe(400);

    const cronRes = await inst.app.request("/api/schedules", {
      method: "POST",
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({
        topicId: topic.id,
        title: "Daily 9AM",
        prompt: "summarize",
        kind: "cron",
        cronExpr: "0 9 * * *",
        onlyOnWorkspaceChange: true,
      }),
    });
    expect(cronRes.status).toBe(201);
    const { schedule } = (await cronRes.json()) as {
      schedule: {
        id: string;
        kind: string;
        cronExpr: string;
        enabled: boolean;
        onlyOnWorkspaceChange: boolean;
      };
    };
    expect(schedule.kind).toBe("cron");
    expect(schedule.cronExpr).toBe("0 9 * * *");
    expect(schedule.enabled).toBe(true);
    expect(schedule.onlyOnWorkspaceChange).toBe(true);

    const patchRes = await inst.app.request(`/api/schedules/${schedule.id}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false, onlyOnWorkspaceChange: false }),
    });
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { schedule: typeof schedule }).schedule;
    expect(patched.enabled).toBe(false);
    expect(patched.onlyOnWorkspaceChange).toBe(false);

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    const engine = new SessionEngine({
      db,
      baseUrl: "https://mock.local/v1",
      apiKey: "k",
      model: "m",
    });
    const mgr = testManager({ db, engine });
    db.upsertTopic({ id: "t1", title: "T", workspacePath: ws, createdAt: 1, updatedAt: 1 });
    const onceAt = Date.now() + 3_600_000;
    const onceSch = mgr.create({
      topicId: "t1",
      title: "Once",
      prompt: "run once",
      kind: "once",
      nextRunAt: onceAt,
    });
    expect(onceSch.nextRunAt).toBe(onceAt);
  });

  it("supports declarative schedule probe registry with SQLite persistence and change deduplication", async () => {
    const ws = makeTempDir("fp-probe-ws-");
    writeFileSync(path.join(ws, "README.md"), "# probe\n", "utf8");

    let rev = "v1";
    registerScheduleProbe(
      "test_custom_rev",
      async ({ config }) => `${String(config.prefix)}:${rev}`,
    );
    onTestFinished(() => {
      unregisterScheduleProbe("test_custom_rev");
    });

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t_probe", title: "Probe Topic", workspacePath: ws });
    const runs: string[] = [];
    const mgr = testManager({
      db,
      engine: {
        async runTurn(req) {
          runs.push(req.inputText);
          const runId = `r_${runs.length}`;
          return {
            run: {
              id: runId,
              threadId: req.threadId,
              status: "completed",
              policy: req.policy ?? {},
              decision: null,
              usage: null,
              error: null,
              startedAt: 1,
              finishedAt: 2,
            },
            outcome: {
              kind: "completed",
              replyText: "ok",
              evidence: {
                runId,
                threadId: req.threadId,
                changedFiles: [],
                blockedToolAttempts: [],
                llmTurnCount: 1,
                toolCallCount: 0,
              },
            },
            replyText: "ok",
            failureCode: null,
            stopReason: "stop",
            livenessReason: null,
            systemPromptHash: "h",
            changedFiles: [],
            blockedToolAttempts: [],
            llmTurnCount: 1,
            toolCallCount: 0,
            decisionCard: null,
          };
        },
      },
    });

    const sch = mgr.create({
      topicId: "t_probe",
      title: "Ref Watcher",
      prompt: "Inspect revision",
      kind: "interval",
      intervalMs: 60_000,
      onlyOnWorkspaceChange: true,
      probeType: "test_custom_rev",
      probeConfig: { prefix: "rel" },
    });

    const reloaded = mgr.get(sch.id);
    expect(reloaded?.probeType).toBe("test_custom_rev");
    expect(reloaded?.probeConfig).toEqual({ prefix: "rel" });

    const r1 = await mgr.runNow(sch.id);
    expect(r1.triggered).toBe(true);
    expect(r1.digest).toBe("rel:v1");

    // Unchanged digest -> skipped
    const r2 = await mgr.runNow(sch.id);
    expect(r2.triggered).toBe(false);
    expect(r2.skippedReason).toBe("workspace_unchanged");

    // Digest changes -> triggered
    rev = "v2";
    const r3 = await mgr.runNow(sch.id);
    expect(r3.triggered).toBe(true);
    expect(r3.digest).toBe("rel:v2");
    expect(runs).toHaveLength(2);
  });

  it("AC-5: schedules vertical module runs independently with a real durable queue and stub executor", async () => {
    const tmp = makeTempDir("mgb-arch-sched-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "hello.txt"), "hi\n", "utf8");

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t1", title: "Isolated", workspacePath: ws });
    const prompts: string[] = [];
    const schedules = testManager({
      db,
      engine: {
        async runTurn(req) {
          prompts.push(req.inputText);
          return {
            run: {
              id: "r1",
              threadId: req.threadId,
              status: "completed",
              policy: req.policy ?? {},
              decision: null,
              usage: null,
              error: null,
              startedAt: 1,
              finishedAt: 2,
            },
            outcome: {
              kind: "completed",
              replyText: "ok",
              evidence: {
                runId: "r1",
                threadId: req.threadId,
                changedFiles: [],
                blockedToolAttempts: [],
                llmTurnCount: 1,
                toolCallCount: 0,
              },
            },
            replyText: "ok",
            failureCode: null,
            stopReason: "stop",
            livenessReason: null,
            systemPromptHash: "h",
            changedFiles: [],
            blockedToolAttempts: [],
            llmTurnCount: 1,
            toolCallCount: 0,
            decisionCard: null,
          };
        },
      },
    });
    const app = new Hono();
    app.route(
      "/api",
      createSchedulesRoutes({
        db: scheduleData(
          grantModuleStorage(
            db,
            "schedules",
            SCHEDULE_TABLES,
            "transaction",
            "afterCommit",
            "getTopic",
            "getThread",
            "upsertThread",
          ),
        ),
        schedules,
        trackInFlight: (p) => p,
      }),
    );

    const createRes = await app.request("/api/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topicId: "t1",
        title: "Daily",
        prompt: "Check status",
        kind: "cron",
        cronExpr: "0 9 * * *",
      }),
    });
    expect(createRes.status).toBe(201);
    const { schedule } = (await createRes.json()) as { schedule: { id: string } };

    // Zod rejects invalid schedule kind with 400
    const badRes = await app.request("/api/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topicId: "t1", kind: "invalid_kind" }),
    });
    expect(badRes.status).toBe(400);

    const runRes = await app.request(`/api/schedules/${schedule.id}/run`, { method: "POST" });
    expect(runRes.status).toBe(200);
    expect(prompts).toEqual(["Check status"]);
  });
});
