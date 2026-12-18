import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { reconcileOrphansOnStartupOp } from "./startup-recovery.js";

describe("startup-recovery cross-restart mailbox/epoch persistence & orphan worker reconciliation", () => {
  it("preserves run_epoch, auto_retry_count, and parent_notice across DB reopen while clearing stale human_turn and reconciling orphan running workers", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-startup-rec-"));
    const dbPath = path.join(tmpDir, "desk.sqlite");

    try {
      const fx1 = createNarrowRuntimeContextFixture({ dbPath });
      let topicId = "";
      let idleWorkerId = "";
      let orphanWorkerId = "";
      try {
        fx1.store.ensureSecretarySession();
        const topic = fx1.ctx.createTopic({
          title: "重构后主题 📌",
          capabilityPackIds: [],
          autoDispatch: false,
          memoryDoc: "",
          workspacePath: null,
        });
        topicId = topic.id;

        const idleWorker = fx1.store.createWorkerSession({
          topicId,
          name: "持久测试-Worker",
          workerState: "idle",
        });
        idleWorkerId = idleWorker.id;
        fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
        fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
        fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
        fx1.store.mailbox.setAutoRetryCount(idleWorkerId, 1);

        const now = new Date().toISOString();
        fx1.store.mailbox.upsertParentNotice({
          targetThreadId: "secretary",
          dedupKey: "worker:test-1",
          fingerprint: "fp-persist-1",
          wake: false,
          update: {
            kind: "worker_done",
            wakeSecretary: false,
            targetSessionId: "secretary",
            topicId,
            topicTitle: "重构后主题 📌",
            workerSessionId: idleWorkerId,
            workerName: "持久测试-Worker",
            summary: "持久化回调",
            blocker: null,
            retryBudget: 0,
            timestamp: now,
          },
        });

        fx1.store.mailbox.enqueueHumanTurn({
          threadId: idleWorkerId,
          submissionId: "sub-q-1",
          text: "排队中的追问 📌",
          message: {
            author: "user",
            senderKind: "user",
            id: "q-msg-1",
            text: "排队中的追问 📌",
            createdAt: now,
          },
        });

        const orphan = fx1.store.createWorkerSession({
          topicId,
          name: "孤儿运行中-Worker",
          workerState: "running",
        });
        orphanWorkerId = orphan.id;
        fx1.store.startRun({
          threadId: orphanWorkerId,
          submissionId: "sub-orphan-1",
          userText: "重启前正在执行的任务",
          ownerKind: "secretary",
        });
      } finally {
        fx1.close();
      }

      // A failed outbox write must roll back the entire orphan transition.
      const interrupted = createNarrowRuntimeContextFixture({ dbPath });
      try {
        interrupted.db.exec(`CREATE TEMP TRIGGER reject_notice BEFORE INSERT ON session_mailbox
          WHEN NEW.signal_kind = 'parent_notice'
          BEGIN SELECT RAISE(ABORT, 'notice failed'); END`);
        expect(() => reconcileOrphansOnStartupOp(interrupted.ctx)).toThrow("notice failed");
        expect(interrupted.store.getWorkerSession(orphanWorkerId)?.workerState).toBe("running");
        expect(interrupted.store.getActiveRunId(orphanWorkerId)).not.toBeNull();
        expect(interrupted.store.listAttentionItems({ status: "open", topicId })).toHaveLength(0);
      } finally {
        interrupted.close();
      }

      // Reopen on the same SQLite DB and run startup recovery
      const fx2 = createNarrowRuntimeContextFixture({ dbPath });
      try {
        reconcileOrphansOnStartupOp(fx2.ctx);

        reconcileOrphansOnStartupOp(fx2.ctx);
        const persistedIdle = fx2.store.getWorkerSession(idleWorkerId);
        expect(persistedIdle).not.toBeNull();
        expect(fx2.store.mailbox.getThreadEpoch(idleWorkerId)).toBe(3);
        expect(fx2.store.mailbox.getAutoRetryCount(idleWorkerId)).toBe(1);
        expect(fx2.store.mailbox.shiftHumanTurn(idleWorkerId)).toBeNull();

        const notices = fx2.store.mailbox.listParentNotices("secretary");
        const recovered = notices.filter((n) => n.update.workerSessionId === orphanWorkerId);
        expect(recovered).toHaveLength(1);
        expect(recovered[0]?.wake).toBe(true);
        expect(recovered[0]?.update.kind).toBe("worker_interrupted");
        const keptNotice = notices.find((n) => n.dedupKey === "worker:test-1");
        expect(keptNotice?.update.summary).toBe("持久化回调");

        // Orphan running worker transitioned to stalled with restart_interrupted receipt & card
        const recoveredOrphan = fx2.store.getWorkerSession(orphanWorkerId);
        expect(recoveredOrphan?.workerState).toBe("stalled");
        expect(recoveredOrphan?.lastReceipt?.blocker).toBe("restart_interrupted");
        expect(fx2.store.getActiveRunId(orphanWorkerId)).toBeNull();
        const attn = fx2.store.listAttentionItems({ status: "open", topicId });
        expect(attn).toHaveLength(1);
        expect(
          attn.some((a) => a.workerSessionId === orphanWorkerId && a.type === "STALLED_OR_ERROR"),
        ).toBe(true);
      } finally {
        fx2.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
