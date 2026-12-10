import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordWorkerReceipt } from "../../../dist/orchestration/desk-actions.js";
import { DeskCoordinator } from "../../../dist/orchestration/desk-coordinator.js";
import {
  createCheckpointFromDiff,
  rewindToCheckpoint,
  snapshotBaselineBlobs,
} from "../../../dist/state/checkpoints.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { listPendingUpdates } from "../../../dist/state/runtime-state.js";
import { buildStageLoopView } from "../../../dist/state/task-meta.js";
import { scanWorkspaceManifest, writeWorkspaceFile } from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

function verifyTwoPhaseAtomicRewind() {
  runProperty(
    "atomic-two-phase-rewind",
    16,
    (rng, idx) => ({
      fileCount: 2 + Math.floor(rng() * 5),
      fault: ["missing_blob", "corrupted_blob", "missing_manifest", "corrupted_manifest"][idx % 4],
      seed: idx,
    }),
    ({ fileCount, fault, seed }) => {
      const ws = mkdtempSync(path.join(tmpdir(), "pbt-rewind-"));
      const db = openDatabase(":memory:");
      try {
        const store = new CommandDeskStore(db);
        const topic = store.createTopic({ title: `T-${seed}`, workspacePath: ws });
        for (let i = 0; i < fileCount; i += 1) {
          writeWorkspaceFile(ws, `doc-${i}.md`, `v1-${seed}-${i}`);
        }
        snapshotBaselineBlobs(ws);
        const cp1 = createCheckpointFromDiff(db, {
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: {},
          kind: "manual",
          intentSummary: "v1 baseline",
        });
        for (let i = 0; i < fileCount; i += 1) {
          writeWorkspaceFile(ws, `doc-${i}.md`, `v2-dirty-${seed}-${i}`);
        }
        writeWorkspaceFile(ws, "extra-v2.md", "should-stay-on-failure");
        const beforeFault = scanWorkspaceManifest(ws);

        const cpManifestPath = path.join(ws, ".desk", "checkpoints", `${cp1.id}.json`);
        const parsed = JSON.parse(readFileSync(cpManifestPath, "utf8"));
        const firstHash = Object.values(parsed.treeManifest)[0].sha256;
        const firstBlob = path.join(ws, ".desk", "blobs", firstHash);

        if (fault === "missing_blob") rmSync(firstBlob, { force: true });
        else if (fault === "corrupted_blob") writeFileSync(firstBlob, "CORRUPTED_BYTES", "utf8");
        else if (fault === "missing_manifest") rmSync(cpManifestPath, { force: true });
        else writeFileSync(cpManifestPath, "{bad-json", "utf8");

        const res = rewindToCheckpoint(db, ws, cp1.id);
        assert.equal(res.ok, false, `fault=${fault} must fail`);
        assert.equal(res.code, "manifest_missing");
        const afterFault = scanWorkspaceManifest(ws);
        assert.deepEqual(
          Object.fromEntries(Object.entries(afterFault).map(([k, v]) => [k, v.sha256])),
          Object.fromEntries(Object.entries(beforeFault).map(([k, v]) => [k, v.sha256])),
          "0 disk pollution on failed rewind",
        );
      } finally {
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    },
    (s) => (s.fileCount > 2 ? [{ ...s, fileCount: 2 }] : []),
  );
}

function verifyRewindConcurrencyRaceGuard() {
  const ws = mkdtempSync(path.join(tmpdir(), "pbt-race-"));
  const db = openDatabase(":memory:");
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "",
    formatDeskDispatch: () => "",
    runSecretaryTurn: async () => {
      throw new Error("unused");
    },
    runWorkerTurn: async () => {
      throw new Error("unused");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const topic = coord.createTopic({ title: "RaceTopic", workspacePath: ws, autoDispatch: true });
    writeWorkspaceFile(ws, "a.md", "v1");
    snapshotBaselineBlobs(ws);
    const cp = createCheckpointFromDiff(db, {
      topicId: topic.id,
      workspacePath: ws,
      baselineManifest: {},
      kind: "manual",
      intentSummary: "v1",
    });
    writeWorkspaceFile(ws, "a.md", "v2");
    const d = coord.dispatchWorker({
      topicId: topic.id,
      task: "running",
      prompt: "running",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    assert.equal(d.accepted, true);
    const blocked = coord.rewindCheckpoint(cp.id);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.code, "worker_running");
    assert.equal(
      readFileSync(path.join(ws, "a.md"), "utf8"),
      "v2",
      "0 mutation while worker running",
    );

    coord.stopWorker(d.workerSessionId);
    const ok = coord.rewindCheckpoint(cp.id);
    assert.equal(ok.status, 200);
    assert.equal(readFileSync(path.join(ws, "a.md"), "utf8"), "v1");
  } finally {
    coord.stop();
    db.close();
    rmSync(ws, { recursive: true, force: true });
  }
}

function verifyStageLoopPendingReviewAndRewindSync() {
  runProperty(
    "stage-loop-pending-review-and-rewind-sync",
    10,
    (rng, idx) => ({
      stages: idx % 2 === 0 ? ["调研", "方案", "验收"] : ["起草", "复核"],
      staleDeliverable: `值班分工方案-v${idx}-${Math.floor(rng() * 1000)}`,
      cpSummary: `基线草稿-${idx}`,
      mode: ["files_only", "files_and_context", "full"][idx % 3],
      approveBeforeRewind: idx % 3 === 1,
    }),
    ({ stages, staleDeliverable, cpSummary, mode, approveBeforeRewind }) => {
      const ws = mkdtempSync(path.join(tmpdir(), "pbt-rewind-sync-"));
      const db = openDatabase(":memory:");
      const runner = {
        getPaidLlmCallCount: () => 0,
        auditDispatchWorker: () => {},
        formatDeskUpdates: () => "",
        formatDeskDispatch: () => "",
        runSecretaryTurn: async () => {
          throw new Error("unused");
        },
        runWorkerTurn: async () => {
          throw new Error("unused");
        },
      };
      const coord = new DeskCoordinator(db, runner, {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
      });
      try {
        const topic = coord.createTopic({
          title: `Topic-${stages[0]}`,
          workspacePath: ws,
          stages,
          autoDispatch: true,
        });
        const d = coord.dispatchWorker({
          topicId: topic.id,
          task: "生成阶段文档",
          prompt: "生成阶段文档",
          stage: stages[0],
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        assert.equal(d.accepted, true);
        coord.store.updateWorkerState(d.workerSessionId, "idle");

        writeWorkspaceFile(ws, "plan.md", "v1 baseline");
        snapshotBaselineBlobs(ws);
        const cp1 = createCheckpointFromDiff(db, {
          topicId: topic.id,
          taskId: d.workerSessionId,
          workspacePath: ws,
          baselineManifest: {},
          stage: stages[0],
          kind: "manual",
          intentSummary: cpSummary,
        });

        writeWorkspaceFile(ws, "plan.md", `v2 ${staleDeliverable}`);
        const recorded = recordWorkerReceipt(coord.store, d.workerSessionId, {
          status: "done",
          summary: `已完成${staleDeliverable}`,
          changedFiles: ["plan.md"],
        });
        assert(recorded?.attentionItem);

        const unreviewedLoop = buildStageLoopView(db, topic.id);
        assert(unreviewedLoop);
        assert.equal(unreviewedLoop.items.length, 1);
        const unreviewedItem = unreviewedLoop.items[0];
        assert.notEqual(unreviewedItem.pendingReviewAttentionId, null);
        assert.notEqual(
          unreviewedItem.bucket,
          "done",
          "unreviewed READY_FOR_REVIEW task must never be placed in done bucket",
        );
        assert.equal(unreviewedItem.bucket, "waiting_user");
        assert.equal(unreviewedLoop.counts.done, 0);
        assert.equal(unreviewedLoop.counts.pendingReview, 1);

        if (approveBeforeRewind) {
          const approved = coord.resolveAttentionItem(recorded.attentionItem.id, "resolve");
          assert.equal(approved.status, 200);
          const approvedLoop = buildStageLoopView(db, topic.id);
          assert.equal(approvedLoop?.items[0]?.bucket, "done");
          assert.equal(approvedLoop?.counts.done, 1);
        }

        const rw = coord.rewindCheckpoint(cp1.id, { mode });
        assert.equal(rw.status, 200);

        const openReviews = coord.store
          .listAttentionItems({ status: "open", topicId: topic.id })
          .filter((a) => a.type === "READY_FOR_REVIEW" && a.workerSessionId === d.workerSessionId);
        assert.equal(openReviews.length, 0, "rewind must dismiss open READY_FOR_REVIEW items");

        const rewoundWorker = coord.store.getWorkerSession(d.workerSessionId);
        assert(rewoundWorker);
        assert.notEqual(rewoundWorker.workerState, "done");
        assert(
          rewoundWorker.lastReceipt &&
            !rewoundWorker.lastReceipt.summary.includes(staleDeliverable) &&
            rewoundWorker.lastReceipt.summary.includes(cpSummary),
          "rewind must replace rolled-back lastReceipt with clean checkpoint summary",
        );

        const afterRewindLoop = buildStageLoopView(db, topic.id);
        assert(afterRewindLoop);
        assert.equal(afterRewindLoop.items[0]?.pendingReviewAttentionId, null);
        assert.notEqual(afterRewindLoop.items[0]?.bucket, "done");
        assert.equal(afterRewindLoop.counts.done, 0);

        const pending = listPendingUpdates(db);
        assert(
          pending.some(
            (p) =>
              p.update.topicId === topic.id &&
              p.update.summary.includes("已回退至检查点") &&
              p.update.summary.includes(cpSummary),
          ),
          "rewind must enqueue control-plane sync update for secretary",
        );
      } finally {
        coord.stop();
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    },
  );
}

export default async function verifyCheckpointsRewindPbt() {
  verifyTwoPhaseAtomicRewind();
  verifyRewindConcurrencyRaceGuard();
  verifyStageLoopPendingReviewAndRewindSync();
}
