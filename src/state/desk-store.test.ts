import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttachmentCasStore } from "./attachment-cas.js";
import { openDatabase } from "./db.js";
import { DeskStore } from "./desk-store.js";
import { scanWorkspaceManifest } from "./workspace-fs.js";

describe("state/desk-store epochs, savepoints, fork cloning, receipt baselines & CAS invariants", () => {
  it("enforces fencedTransaction stale_epoch rejection, savepoint afterCommit rollback discipline, and compare-and-delete parent notices", () => {
    const db = openDatabase(":memory:");
    try {
      const store = new DeskStore(db);
      const topic = store.createTopic({
        title: "Epoch & Savepoint",
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "Worker A",
      });

      const fence1 = store.mailbox.bumpAndMintFence(worker.id);
      const fence2 = store.mailbox.bumpAndMintFence(worker.id);
      expect(store.mailbox.isFenceCurrent(fence1)).toBe(false);
      expect(store.mailbox.isFenceCurrent(fence2)).toBe(true);

      const staleCommit = store.fencedTransaction(fence1, () => "should-not-run");
      expect(staleCommit).toEqual({
        committed: false,
        code: "stale_epoch",
        expectedEpoch: fence1.expectedEpoch,
        actualEpoch: fence2.expectedEpoch,
      });

      // Nested savepoint rollback must discard inner afterCommit callbacks while keeping outer ones!
      const fired: string[] = [];
      store.transaction(() => {
        store.afterCommit(() => fired.push("outer-1"));
        expect(() =>
          store.transaction(() => {
            store.afterCommit(() => fired.push("inner-rolled-back"));
            throw new Error("abort-inner");
          }),
        ).toThrow("abort-inner");
        store.afterCommit(() => fired.push("outer-2"));
      });
      expect(fired).toEqual(["outer-1", "outer-2"]);

      // MailboxStore compare-and-delete preserves newer notice if fingerprint upgraded mid-drain
      store.ensureSecretarySession();
      const baseNotice = {
        kind: "worker_done" as const,
        wakeSecretary: true,
        targetSessionId: "secretary",
        topicId: topic.id,
        topicTitle: topic.title,
        workerSessionId: worker.id,
        workerName: worker.name,
        summary: "v1",
        blocker: null,
        retryBudget: 0,
        originalTask: "task",
        timestamp: "2026-12-15T00:00:00.000Z",
      };
      store.mailbox.upsertParentNotice({
        targetThreadId: "secretary",
        dedupKey: `worker:${worker.id}`,
        fingerprint: "fp-v1",
        wake: true,
        update: baseNotice,
      });
      const [claimed] = store.mailbox.listParentNotices("secretary");
      expect(claimed?.fingerprint).toBe("fp-v1");
      if (!claimed) throw new Error("expected claimed notice");

      // Concurrent newer notice overwrites same dedupKey with fp-v2
      store.mailbox.upsertParentNotice({
        targetThreadId: "secretary",
        dedupKey: `worker:${worker.id}`,
        fingerprint: "fp-v2",
        wake: true,
        update: { ...baseNotice, summary: "v2" },
      });
      // Stale delete with fp-v1 must NOT delete fp-v2!
      store.mailbox.deleteParentNoticeIfFingerprint(claimed.id, "fp-v1");
      expect(store.mailbox.listParentNotices("secretary")).toHaveLength(1);
      expect(store.mailbox.listParentNotices("secretary")[0]?.fingerprint).toBe("fp-v2");

      store.mailbox.deleteParentNoticeIfFingerprint(claimed.id, "fp-v2");
      expect(store.mailbox.listParentNotices("secretary")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("clones forked thread history + tool receipts with STRICT FK integrity, excludes discovery tools from readSet, and advances script-mutated baselines safely", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-desk-receipts-"));
    const db = openDatabase(":memory:");
    try {
      const wsDir = join(root, "ws");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      writeFileSync(join(wsDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(join(wsDir, "src", "b.ts"), "export const b = 1;\n", "utf8");

      const store = new DeskStore(db);
      const topic = store.createTopic({
        title: "Fork & Baselines",
        workspacePath: wsDir,
        capabilityPackIds: ["project_fs", "project_exec"],
        autoDispatch: true,
      });
      const source = store.createWorkerSession({
        topicId: topic.id,
        name: "Source",
      });
      const run1 = store.startRun({
        threadId: source.id,
        submissionId: "sub-1",
        userText: "read and inspect",
        ownerKind: "human",
      });
      const recorded = store.receipts.recordTurnExecutions({
        threadId: source.id,
        runId: run1.runId,
        workspacePath: wsDir,
        executions: [
          {
            seq: 1,
            toolCallId: "c1",
            toolName: "read_project_file",
            args: { path: "src/a.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/a.ts",
              content: "export const a = 1;\n",
            }),
          },
          {
            seq: 2,
            toolCallId: "c2",
            toolName: "grep_project_files",
            args: { pattern: "export", path: "src/b.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              matches: [{ path: "src/b.ts", line: 1, text: "export const b = 1;" }],
              truncated: false,
            }),
          },
        ],
      });
      store.completeRun({
        threadId: source.id,
        runId: run1.runId,
        replyText: `Checked #${recorded[0]?.receiptId ?? ""}`,
      });

      // extractReadSetForThreads includes direct read_project_file (src/a.ts) and excludes grep discovery (src/b.ts)
      const baseManifest = scanWorkspaceManifest(wsDir);
      const readSet = store.receipts.extractReadSetForThreads({
        workspacePath: wsDir,
        threadIds: [source.id],
        baseManifest,
      });
      expect(Object.keys(readSet)).toEqual(["src/a.ts"]);

      // Fork clone copies history slice & remaps receipt IDs cleanly without mutating source
      const forked = store.createWorkerSession({
        topicId: topic.id,
        name: "Forked",
      });
      const sourceMsgs = store.listMessages(source.id);
      const clonedSlice = store.cloneThreadHistorySlice(
        source.id,
        forked.id,
        new Set(sourceMsgs.map((m) => m.id)),
      );
      const clonedCount = store.receipts.cloneForRunMap({
        sourceThreadId: source.id,
        targetThreadId: forked.id,
        runIdMap: clonedSlice.runIdMap,
      });
      expect(clonedCount).toBe(2);
      const forkedReceipts = store.receipts.listReplayReceipts(forked.id);
      expect(forkedReceipts).toHaveLength(2);
      expect(forkedReceipts[0]?.receiptId).not.toBe(recorded[0]?.receiptId);

      // Script-owned mutation advances read baseline; external pre-script edit is NOT silently advanced!
      const preSnap = store.receipts.snapshotVerifiedReadBaselines({
        threadId: source.id,
        workspacePath: wsDir,
      });
      // Script mutates src/a.ts during execution
      writeFileSync(join(wsDir, "src", "a.ts"), "export const a = 2; // formatted\n", "utf8");
      const advanced = store.receipts.advanceScriptMutatedReadBaselines({
        threadId: source.id,
        workspacePath: wsDir,
        preExecSnapshot: preSnap,
      });
      expect(advanced).toEqual(["src/a.ts"]);
      expect(
        store.receipts.checkFileWriteFreshness({
          threadId: source.id,
          workspacePath: wsDir,
          rawRelPath: "src/a.ts",
        }).ok,
      ).toBe(true);

      // External edit BEFORE snapshot -> preExecDiskSha256 !== baselineSha256 -> NOT advanced, stays stale!
      writeFileSync(join(wsDir, "src", "a.ts"), "export const a = 999; // external\n", "utf8");
      const driftedSnap = store.receipts.snapshotVerifiedReadBaselines({
        threadId: source.id,
        workspacePath: wsDir,
      });
      expect(
        store.receipts.advanceScriptMutatedReadBaselines({
          threadId: source.id,
          workspacePath: wsDir,
          preExecSnapshot: driftedSnap,
        }),
      ).toEqual([]);
      expect(
        store.receipts.checkFileWriteFreshness({
          threadId: source.id,
          workspacePath: wsDir,
          rawRelPath: "src/a.ts",
        }).ok,
      ).toBe(false);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exempts distinct pre-edit probes from repeated_failure_streak in computeSessionStats and persists AttachmentCasStore on disk", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-cas-stats-"));
    const db = openDatabase(":memory:");
    try {
      const store = new DeskStore(db);
      const topic = store.createTopic({
        title: "Stats",
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "Worker",
      });
      const run = store.startRun({
        threadId: worker.id,
        submissionId: "sub-stats",
        userText: "probe",
        ownerKind: "human",
      });

      // 3 distinct pre-edit script baseline probes must NOT trigger repeated_failure_streak
      store.receipts.recordTurnExecutions({
        threadId: worker.id,
        runId: run.runId,
        workspacePath: root,
        executions: ["pytest", "vitest", "cargo"].map((cmd, idx) => ({
          seq: idx + 1,
          toolCallId: `p-${idx}`,
          toolName: "run_project_script",
          args: { command: cmd, args: ["--version"] },
          ok: false,
          durationMs: 1,
          rawOutput: JSON.stringify({ ok: false, exitCode: 127 }),
        })),
      });
      const cleanStats = store.receipts.computeSessionStats(worker.id);
      expect(cleanStats?.anomalies).not.toContain("repeated_failure_streak");

      // Disk-backed AttachmentCasStore persists and recovers cold PNG dimensions
      const pngHeader = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
      pngHeader.writeUInt32BE(13, 8);
      pngHeader.write("IHDR", 12, "ascii");
      pngHeader.writeUInt32BE(12, 16);
      pngHeader.writeUInt32BE(9, 20);

      const dbFile = join(root, "desk.db");
      const cas1 = createAttachmentCasStore({ dbPath: dbFile, env: {} });
      const put = cas1.putVerifiedImage({
        bytes: new Uint8Array(pngHeader),
        mimeType: "image/png",
        width: 12,
        height: 9,
      });
      // Cold store instance reading same disk directory
      const cas2 = createAttachmentCasStore({ dbPath: dbFile, env: {} });
      expect(cas2.has(put.sha256)).toBe(true);
      const loaded = cas2.get(put.sha256);
      expect(loaded?.width).toBe(12);
      expect(loaded?.height).toBe(9);

      // Same-millisecond runs break ties by insertion order (rowid DESC), not lexicographical UUID
      store.ensureSecretarySession();
      const sameMsTs = "2026-01-01T00:00:00.000Z";
      const earlierRunId = "ffff0000-0000-4000-8000-000000000001";
      const laterRunId = "00000000-0000-4000-8000-000000000002";
      const insertRun = db.prepare(
        "INSERT INTO runs (thread_id, id, input_message_id, owner_kind, status, started_at, ended_at) VALUES ('secretary', ?, ?, 'human', 'completed', ?, ?)",
      );
      insertRun.run(earlierRunId, "msg-earlier", sameMsTs, sameMsTs);
      insertRun.run(laterRunId, "msg-later", sameMsTs, sameMsTs);

      const secRuns = store.listRuns("secretary");
      expect(secRuns.map((r) => r.id)).toEqual([earlierRunId, laterRunId]);
      expect(store.getLatestRun("secretary")?.id).toBe(laterRunId);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
