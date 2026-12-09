import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeskCoordinator } from "../../../dist/orchestration/desk-coordinator.js";
import {
  createCheckpointFromDiff,
  rewindToCheckpoint,
  snapshotBaselineBlobs,
} from "../../../dist/state/checkpoints.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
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

export default async function verifyCheckpointsRewindPbt() {
  verifyTwoPhaseAtomicRewind();
  verifyRewindConcurrencyRaceGuard();
}
