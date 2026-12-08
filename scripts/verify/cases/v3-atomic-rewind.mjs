import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCheckpointFromDiff,
  rewindToCheckpoint,
  snapshotBaselineBlobs,
} from "../../../dist/state/checkpoints.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { scanWorkspaceManifest } from "../../../dist/state/workspace-fs.js";

export default async function verifyV3AtomicRewind() {
  const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v3-rewind-"));
  const dbPath = join(tempDir, "v3-rewind.sqlite");
  const wsDir = join(tempDir, "workspace");
  await mkdir(join(wsDir, "resume"), { recursive: true });
  await writeFile(join(wsDir, "resume", "v1.md"), "# 简历 v1\n基线内容\n", "utf8");
  await writeFile(join(wsDir, "tracker.csv"), "company,role,status\nByte,BE,ready\n", "utf8");

  const db = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(db);
    const topic = store.createTopic({ title: "atomic-rewind-test", workspacePath: wsDir });
    const cp = createCheckpointFromDiff(db, {
      topicId: topic.id,
      workspacePath: wsDir,
      baselineManifest: {},
      kind: "manual",
      intentSummary: "clean baseline",
      decisionNotes: "v1 baseline",
    });

    // Mutate workspace + add extra file
    await writeFile(join(wsDir, "resume", "v1.md"), "# CORRUPTED\n", "utf8");
    await writeFile(
      join(wsDir, "extra_unwanted.md"),
      "should be removed on clean rewind\n",
      "utf8",
    );

    // Fault injection: delete one target blob and verify Phase-1 pre-flight aborts with ZERO mutation
    const baselineManifest = scanWorkspaceManifest(wsDir);
    assert.ok(baselineManifest["resume/v1.md"]);
    const cleanSnapshot = snapshotBaselineBlobs(wsDir);
    assert.ok(cleanSnapshot["resume/v1.md"]);

    const cpTargetManifest = JSON.parse(
      await readFile(join(wsDir, ".desk", "checkpoints", `${cp.id}.json`), "utf8"),
    ).treeManifest;
    const targetSha = cpTargetManifest["resume/v1.md"].sha256;
    const blobPath = join(wsDir, ".desk", "blobs", targetSha);
    const blobBackup = await readFile(blobPath);
    await unlink(blobPath);

    const aborted = rewindToCheckpoint(db, wsDir, cp.id, "missing blob fault test");
    assert.equal(aborted.ok, false);
    assert.equal(aborted.code, "manifest_missing");
    // Extra file MUST NOT have been deleted when pre-flight failed!
    assert.equal(existsSync(join(wsDir, "extra_unwanted.md")), true);
    assert.equal(await readFile(join(wsDir, "resume", "v1.md"), "utf8"), "# CORRUPTED\n");

    // Restore blob and run clean atomic rewind -> disk_diff === 0
    await writeFile(blobPath, blobBackup);
    const rewound = rewindToCheckpoint(db, wsDir, cp.id, "clean atomic rewind");
    assert.equal(rewound.ok, true);
    assert.equal(existsSync(join(wsDir, "extra_unwanted.md")), false);
    assert.equal(await readFile(join(wsDir, "resume", "v1.md"), "utf8"), "# 简历 v1\n基线内容\n");
    assert.equal(
      await readFile(join(wsDir, "tracker.csv"), "utf8"),
      "company,role,status\nByte,BE,ready\n",
    );
    console.log("v3-atomic-rewind: Phase-1 pre-flight abort (0 mutation) + atomic restore PASS");
  } finally {
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}
