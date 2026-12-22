import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernelApp } from "./app.js";
import { nextCronTimeMs, parseCronExpression } from "./cron.js";
import { openKernelDb } from "./db.js";
import { ScheduleManager } from "./schedules.js";
import { SessionEngine } from "./session.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("standard 5-field cron parser & schedule lifecycle", () => {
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

  it("supports cron/once/interval create and PATCH via HTTP API", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "fp-cron-ws-"));
    tempDirs.push(ws);
    writeFileSync(path.join(ws, "README.md"), "# cron\n", "utf8");

    const inst = createKernelApp({
      dbPath: path.join(ws, "desk.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
    });
    try {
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
      const engine = new SessionEngine({
        db,
        baseUrl: "https://mock.local/v1",
        apiKey: "k",
        model: "m",
      });
      const mgr = new ScheduleManager({ db, engine });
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
      db.close();
    } finally {
      await inst.close();
    }
  });
});
