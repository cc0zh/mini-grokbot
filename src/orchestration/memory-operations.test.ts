import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTurnDriver, MemoryCompactionDistillResult } from "../contracts/index.js";
import { openDatabase } from "../state/db.js";
import { DeskCoordinator } from "./desk-coordinator.js";
import { searchAgentMemoryOp } from "./memory-operations.js";

function makeCompactionDriver(
  onDistill: () => Promise<MemoryCompactionDistillResult>,
): AgentTurnDriver {
  return {
    getPaidLlmCallCount: () => 1,
    formatDeskUpdates: () => "<desk-updates></desk-updates>",
    formatDeskDispatch: () => "",
    distillTopicMemory: () => onDistill(),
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

describe("memory-operations & background compaction rollback", () => {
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

  it("syncs global & topic .desk/memory mirrors, blocks cross-topic worker searches, and enforces file liveness hard-skip/soft-mark", () => {
    const globalMemDir = makeTempDir("mgb-global-mem-");
    const wsA = makeTempDir("mgb-topic-a-");
    const wsB = makeTempDir("mgb-topic-b-");
    writeFileSync(path.join(wsA, "tracked.ts"), "export const x = 1;\n", "utf8");

    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(
      db,
      makeCompactionDriver(async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      })),
      {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
      globalMemDir,
    );
    coordinators.push(desk);

    const topicA = desk.createTopic({
      title: "Topic A",
      workspacePath: wsA,
      capabilityPackIds: ["topic_memory", "project_fs"],
    });
    const topicB = desk.createTopic({
      title: "Topic B",
      workspacePath: wsB,
      capabilityPackIds: ["topic_memory"],
    });

    const gCreated = desk.createMemory({
      scope: "global",
      kind: "rule",
      summary: "Use strict TypeScript checks",
      detail: "Run tsc --noEmit before committing.",
    });
    expect(gCreated.status).toBe(201);
    expect(existsSync(path.join(globalMemDir, "RULES.md"))).toBe(true);

    const aRule = desk.createMemory({
      scope: "topic",
      topicId: topicA.id,
      kind: "rule",
      summary: "Keep Topic A handlers pure",
      detail: "Avoid side effects in pure mappers.",
    });
    expect(aRule.status).toBe(201);
    const topicRulesPath = path.join(wsA, ".desk", "memory", "RULES.md");
    expect(existsSync(topicRulesPath)).toBe(true);
    expect(readFileSync(topicRulesPath, "utf8")).toContain("Keep Topic A handlers pure");

    // Seed file-linked experience in Topic A, then modify vs delete tracked.ts to verify soft-mark & hard-skip
    const initialSha = createHash("sha256").update("export const x = 1;\n").digest("hex");
    const exp = desk.store.transaction(() =>
      desk.store.memory.recordExperience({
        topicId: topicA.id,
        summary: "Tracked module invariant",
        detail: "tracked.ts exports x constant.",
        keywords: "tracked module invariant",
        relPath: "tracked.ts",
        fileSha256: initialSha,
      }),
    );
    expect(exp.ok).toBe(true);

    // Worker in Topic B cannot search Topic A memories
    const crossDenied = searchAgentMemoryOp((desk as unknown as { ctx: never }).ctx, {
      query: "tracked",
      scope: "topic",
      topicId: topicA.id,
      actorRole: "coworker",
      actorTopicId: topicB.id,
    });
    expect(crossDenied).toEqual({ ok: false, code: "cross_topic_denied" });

    // Modify tracked.ts -> soft-marked with livenessNotice
    writeFileSync(path.join(wsA, "tracked.ts"), "export const x = 2;\n", "utf8");
    const softHit = searchAgentMemoryOp((desk as unknown as { ctx: never }).ctx, {
      query: "tracked",
      scope: "topic",
      actorRole: "coworker",
      actorTopicId: topicA.id,
    });
    expect(softHit.ok).toBe(true);
    if (softHit.ok) {
      expect(softHit.items.length).toBe(1);
      expect(softHit.items[0]?.livenessNotice).toBeTruthy();
    }

    // Delete tracked.ts -> hard-skipped from live search results
    unlinkSync(path.join(wsA, "tracked.ts"));
    const hardSkipped = searchAgentMemoryOp((desk as unknown as { ctx: never }).ctx, {
      query: "tracked",
      scope: "topic",
      actorRole: "coworker",
      actorTopicId: topicA.id,
    });
    expect(hardSkipped.ok).toBe(true);
    if (hardSkipped.ok) {
      expect(hardSkipped.items.length).toBe(0);
    }
  });

  it("compacts settled substantive turns into L2 experience, supersedes prior experience, and restores state on rollbackMemoryCompactionBatch", async () => {
    const ws = makeTempDir("mgb-compaction-");
    let targetSupersedeId: string | null = null;

    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(
      db,
      makeCompactionDriver(async () => ({
        ok: true,
        rawText: "{}",
        noop: false,
        candidates: [
          {
            summary: "Updated WAL checkpoint batch threshold to 500 pages",
            detail: "Empirical runs showed 500 pages bounds tail latency.",
            keywords: ["wal", "checkpoint", "threshold", "sqlite"],
            relPath: null,
            supersedesId: targetSupersedeId,
          },
        ],
      })),
      {
        DESK_MEMORY_COMPACTION_TURNS: "1",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    );
    coordinators.push(desk);

    const topic = desk.createTopic({
      title: "Compaction Topic",
      workspacePath: ws,
      capabilityPackIds: ["topic_memory", "project_fs"],
    });
    const prior = desk.store.transaction(() =>
      desk.store.memory.recordExperience({
        topicId: topic.id,
        summary: "Initial WAL checkpoint batch threshold was 1000 pages",
        detail: "Default threshold before tuning.",
        keywords: "wal checkpoint sqlite",
      }),
    );
    expect(prior.ok).toBe(true);
    if (!prior.ok) return;
    targetSupersedeId = prior.item.id;

    // Seed 1 settled substantive mainline coworker turn
    desk.store.transaction(() => {
      const sec = desk.store.ensureSecretarySession();
      const worker = desk.store.createWorkerSession({
        topicId: topic.id,
        sessionKind: "coworker",
        agentType: "general",
        name: "Worker-Comp",
        parentThreadId: sec.id,
        workerState: "running",
      });
      const r = desk.store.startRun({
        threadId: worker.id,
        submissionId: "sub_comp_1",
        userText:
          "Tune SQLite WAL checkpoint batch threshold and measure write latency across 10k inserts.",
        ownerKind: "secretary",
      });
      desk.store.completeRun({
        runId: r.runId,
        threadId: worker.id,
        replyText:
          "Lowered WAL checkpoint threshold from 1000 to 500 pages; p99 write latency dropped from 48ms to 11ms.",
      });
      desk.store.saveWorkerReceipt(worker.id, { status: "done", summary: "Tuned WAL" }, "done");
    });

    const outcome = await desk.compactTopicMemory(topic.id);
    expect(outcome.executed).toBe(true);
    if (!outcome.executed || !outcome.batch) return;
    expect(outcome.createdItems.length).toBe(1);

    // Prior item is now superseded
    const priorAfter = desk.store.transaction(() => desk.store.memory.getById(prior.item.id));
    expect(priorAfter?.status).toBe("superseded");

    // Roll back compaction batch -> new item removed and prior item restored to active!
    const rolled = desk.rollbackMemoryCompactionBatch(outcome.batch.id);
    expect(rolled.ok).toBe(true);
    const priorRestored = desk.store.transaction(() => desk.store.memory.getById(prior.item.id));
    expect(priorRestored?.status).toBe("active");
  });
});
