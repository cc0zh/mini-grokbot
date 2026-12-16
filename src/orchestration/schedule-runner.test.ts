import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTurnDriver } from "../contracts/index.js";
import { openDatabase } from "../state/db.js";
import type { DeskStore } from "../state/desk-store.js";
import { DeskCoordinator } from "./desk-coordinator.js";
import { buildScheduleDigestInput, evaluateSchedule } from "./schedule-runner.js";

function makeInertDriver(): AgentTurnDriver {
  return {
    getPaidLlmCallCount: () => 0,
    formatDeskUpdates: () => "<desk-updates></desk-updates>",
    formatDeskDispatch: () => "",
    distillTopicMemory: async () => ({
      ok: true,
      rawText: '{"noop":true,"candidates":[]}',
      noop: true,
      candidates: [],
    }),
    executeTurn: async () => ({
      status: "completed",
      finalTurnText: "ok",
      lastAnyTurnText: "ok",
      stopReason: "stop",
      errorMessage: null,
      blockedToolAttempts: [],
      llmTurnCount: 1,
      toolCallCount: 0,
      historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
      evidence: {
        dispatchedWorkers: [],
        changedFiles: [],
        verificationNotes: [],
        askRequest: null,
      },
    }),
  };
}

describe("schedule-runner digest isolation, focus lease deferral & worker rebinding", () => {
  const tempDirs: string[] = [];
  const coordinators: DeskCoordinator[] = [];
  const dbs: Array<{ close(): void }> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (coordinators.length > 0) coordinators.pop()?.stop();
    while (dbs.length > 0) dbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates schedule digest from patrol worker's own receipt, inferred memories, and ignored/mirror files while triggering on real changes", () => {
    const wsDir = makeTempDir("mgb-sched-digest-");
    mkdirSync(path.join(wsDir, ".desk", "memory"), { recursive: true });
    writeFileSync(path.join(wsDir, ".gitignore"), "ignored.log\n", "utf8");
    writeFileSync(path.join(wsDir, "ignored.log"), "init\n", "utf8");
    writeFileSync(path.join(wsDir, "app.txt"), "baseline\n", "utf8");

    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(db, makeInertDriver(), {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    });
    coordinators.push(desk);
    const store: DeskStore = desk.store;

    const topic = desk.createTopic({
      title: "Patrol Topic",
      workspacePath: wsDir,
      autoDispatch: true,
      capabilityPackIds: ["project_fs", "topic_memory"],
    });
    const otherRes = desk.createCoworkerSession({
      topicId: topic.id,
      name: "OtherWorker",
      agentType: "general",
    });
    expect(otherRes.status).toBe(201);
    if (otherRes.status !== 201) return;

    const schedRes = desk.createSchedule({
      topicId: topic.id,
      kind: "recurring",
      cronExpr: "every:1h",
      taskPrompt: "Patrol repo health",
    });
    expect(schedRes.status).toBe(201);
    if (schedRes.status !== 201) return;
    const sched = schedRes.data;

    // 1st evaluation binds a patrol worker
    const d1 = buildScheduleDigestInput(store, sched);
    const eval1 = evaluateSchedule(store, { scheduleId: sched.id, digestInput: d1 });
    expect(eval1.executed).toBe(true);
    if (!eval1.executed || !eval1.changed) return;
    const boundId = eval1.workerSessionId ?? "";
    expect(boundId.length).toBeGreaterThan(0);

    // Bound patrol worker's own receipt + agent_inferred experience + gitignored/mirror files must NOT pollute digest
    store.transaction(() => {
      store.saveWorkerReceipt(boundId, { status: "done", summary: "Patrol green" }, "done");
      store.memory.recordExperience({
        topicId: topic.id,
        summary: "Patrol auto experience",
        detail: "Inferred note",
        keywords: "patrol",
      });
    });
    writeFileSync(path.join(wsDir, "ignored.log"), "mutated-log\n", "utf8");
    writeFileSync(path.join(wsDir, "RULES.md"), "mirror\n", "utf8");
    writeFileSync(path.join(wsDir, "MEMORY.md"), "mirror\n", "utf8");
    writeFileSync(path.join(wsDir, ".desk", "memory", "RULES.md"), "desk-mirror\n", "utf8");

    const boundSched = store.transaction(() => store.getSchedule(sched.id)) ?? sched;
    const dAfterSelf = buildScheduleDigestInput(store, boundSched);
    expect(dAfterSelf).toBe(d1);
    const evalNoChange = evaluateSchedule(store, { scheduleId: sched.id, digestInput: dAfterSelf });
    expect(evalNoChange).toMatchObject({ executed: true, changed: false });

    // Owner rule, other worker receipt, and real business file change MUST update digest
    desk.createMemory({
      scope: "topic",
      topicId: topic.id,
      kind: "rule",
      summary: "Owner rule triggers patrol",
      detail: "Check new rule",
    });
    const dAfterOwner = buildScheduleDigestInput(store, boundSched);
    expect(dAfterOwner).not.toBe(d1);

    store.transaction(() => {
      store.saveWorkerReceipt(
        otherRes.data.id,
        { status: "done", summary: "Feature merged" },
        "done",
      );
    });
    const dAfterOther = buildScheduleDigestInput(store, boundSched);
    expect(dAfterOther).not.toBe(dAfterOwner);

    writeFileSync(path.join(wsDir, "app.txt"), "v2\n", "utf8");
    const dAfterFile = buildScheduleDigestInput(store, boundSched);
    expect(dAfterFile).not.toBe(dAfterOther);

    // Active focus lease defers schedule execution; after lease expiry + dismissCoworker, schedule rebinds cleanly
    desk.touchTopicFocusLease(topic.id, 10_000);
    const deferred = desk.evaluateScheduleWithLease(
      { scheduleId: sched.id, digestInput: dAfterFile },
      10_500,
    );
    expect(deferred).toEqual({
      executed: false,
      reason: "focus_lease_active",
      attentionCreated: false,
    });

    desk.dismissCoworker(boundId);
    const rebound = desk.evaluateScheduleWithLease(
      { scheduleId: sched.id, digestInput: dAfterFile },
      500_000,
    );
    expect(rebound.executed).toBe(true);
    if (rebound.executed && rebound.changed) {
      expect(rebound.workerSessionId).toBeTruthy();
      expect(rebound.workerSessionId).not.toBe(boundId);
    }
  });
});
