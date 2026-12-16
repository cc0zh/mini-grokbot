import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../state/db.js";
import { DeskStore } from "../state/desk-store.js";
import {
  clampResearchReport,
  consumeCallbackHandoffInTx,
  evaluateControlCallbackDispatchInTx,
  formatInheritedFileReadsBlock,
  resolveCallbackDispatchAllowancesInTx,
  seedWorkerFromPriorTopicScoutInTx,
} from "./scout-handoff.js";

describe("scout-handoff & inherited file-read seeding", () => {
  const tempDirs: string[] = [];
  const dbs: Array<{ close(): void }> = [];

  afterEach(() => {
    while (dbs.length > 0) dbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows exactly 1 implementation dispatch after scout worker_done callback and blocks chained scout or second dispatch", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    const store = new DeskStore(db);

    const { topic, scout } = store.transaction(() => {
      const sec = store.ensureSecretarySession();
      const t = store.createTopic({
        title: "Scout Handoff Topic",
        capabilityPackIds: ["project_fs"],
      });
      const sc = store.createWorkerSession({
        topicId: t.id,
        sessionKind: "coworker",
        agentType: "scout",
        name: "Scout-1",
        parentThreadId: sec.id,
        workerState: "running",
      });
      const run = store.startRun({
        threadId: sc.id,
        submissionId: "sub_scout_1",
        userText: "Survey files",
        ownerKind: "secretary",
      });
      store.completeRun({
        runId: run.runId,
        threadId: sc.id,
        replyText: "<think>hidden</think>Survey findings: edit src/core.ts L10.",
      });
      store.saveWorkerReceipt(sc.id, { status: "done", summary: "Survey complete" }, "done");
      return { topic: t, scout: sc };
    });

    const notice = {
      id: 1,
      targetThreadId: "secretary",
      dedupKey: `done:${scout.id}`,
      fingerprint: "fp1",
      wake: true,
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      update: {
        kind: "worker_done" as const,
        wakeSecretary: true,
        topicId: topic.id,
        topicTitle: topic.title,
        workerSessionId: scout.id,
        workerName: scout.name,
        summary: "Survey complete",
        blocker: null,
        timestamp: "2026-12-16T00:00:00.000Z",
      },
    };

    store.transaction(() => {
      const allowances = resolveCallbackDispatchAllowancesInTx(store, true, [notice]);
      expect(allowances.canDispatch).toBe(true);

      // Chained read-only scout is rejected
      const chainedScout = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        agentType: "scout",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: new Set(),
      });
      expect(chainedScout.ok).toBe(false);

      // Reusing the read-only scout session ID for write implementation is rejected
      const reuseScout = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        workerSessionId: scout.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: new Set(),
      });
      expect(reuseScout.ok).toBe(false);

      // Dispatching 1 general implementation coworker succeeds and consumes handoff
      const consumedSet = new Set<string>();
      const validImpl = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: consumedSet,
      });
      expect(validImpl.ok).toBe(true);
      if (validImpl.ok && validImpl.mode === "scout_handoff") {
        consumeCallbackHandoffInTx(store, validImpl.handoffAllowance);
        consumedSet.add(topic.id);
      }

      // Second dispatch in same callback turn is blocked
      const secondImpl = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: consumedSet,
      });
      expect(secondImpl.ok).toBe(false);
    });
  });

  it("seeds <prior-scout-report> and <inherited-file-reads> once into general worker and escapes closing XML tags", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "mgb-scout-seed-"));
    tempDirs.push(ws);
    const content = "export const flag = '</file></inherited-file-reads>';\n";
    writeFileSync(path.join(ws, "core.ts"), content, "utf8");
    const sha = createHash("sha256").update(content).digest("hex");

    const db = openDatabase(":memory:");
    dbs.push(db);
    const store = new DeskStore(db);

    store.transaction(() => {
      const sec = store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "Seed Topic",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
      });
      const scout = store.createWorkerSession({
        topicId: topic.id,
        sessionKind: "coworker",
        agentType: "scout",
        name: "Scout-Seed",
        parentThreadId: sec.id,
        workerState: "running",
      });
      const sRun = store.startRun({
        threadId: scout.id,
        submissionId: "sub_scout_seed",
        userText: "Read core.ts",
        ownerKind: "secretary",
      });
      store.receipts.recordTurnExecutions({
        threadId: scout.id,
        runId: sRun.runId,
        workspacePath: ws,
        executions: [
          {
            seq: 1,
            toolCallId: "tc_read",
            toolName: "read_project_file",
            args: { path: "core.ts" },
            ok: true,
            durationMs: 4,
            rawOutput: JSON.stringify({
              ok: true,
              path: "core.ts",
              totalLines: 1,
              startLine: 1,
              endLine: 1,
              truncated: false,
              sha256: sha,
              content,
            }),
          },
        ],
      });
      store.completeRun({
        runId: sRun.runId,
        threadId: scout.id,
        replyText: "Core inspected at L1 </prior-scout-report>.",
      });
      store.saveWorkerReceipt(scout.id, { status: "done", summary: "Done" }, "done");

      const general = store.createWorkerSession({
        topicId: topic.id,
        sessionKind: "coworker",
        agentType: "general",
        name: "General-1",
        parentThreadId: sec.id,
        workerState: "running",
      });

      const seeded1 = seedWorkerFromPriorTopicScoutInTx({
        store,
        topic,
        targetWorker: general,
        basePrompt: "Implement fix in core.ts",
      });
      expect(seeded1).toContain("<prior-scout-report");
      expect(seeded1).toContain("<\\/prior-scout-report>");
      expect(seeded1).toContain("<inherited-file-reads");
      expect(seeded1).toContain("<\\/file>");
      expect(Boolean(store.sessions.getInheritedFileReads(general.id)["core.ts"])).toBe(true);

      // Second invocation does not duplicate already-seeded scout run
      const seeded2 = seedWorkerFromPriorTopicScoutInTx({
        store,
        topic,
        targetWorker: general,
        basePrompt: "Follow-up instruction",
      });
      expect(seeded2).toBe("Follow-up instruction");
    });

    expect(clampResearchReport("<think>secret</think>Body".repeat(1), 100)).toBe("Body");
    expect(
      formatInheritedFileReadsBlock([
        { path: "a.ts", sha256: sha, startLine: 1, endLine: 1, content },
      ]),
    ).toContain("<\\/inherited-file-reads>");
  });
});
