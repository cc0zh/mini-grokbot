import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePatch } from "diff";
import { describe, expect, it } from "vitest";
import { createStoreFixture } from "../http/turn-service-fixture.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { diffManifests } from "../infra/workspace-manifest.js";
import {
  insertCheckpoint,
  prepareCheckpointDiffAssets,
  readCheckpointTreeManifest,
  reconcileWorkspaceJournalsAndStages,
  recordRewindJournal,
} from "./checkpoints.js";
import {
  applyStagedTreeFs,
  evaluateVerifyGate,
  getSnapshotStore,
  prepareManifestTreeStage,
  readSnapshotTextLines,
  SnapshotMergePolicy,
} from "./snapshots.js";
import {
  materializeCowSandbox,
  removePathWithRetry,
  scanWorkspaceManifest,
  teardownSandboxDir,
} from "./workspace-fs.js";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

describe("server/workspace/snapshots & checkpoints CAS staging, WAL journals, STRICT DDL & VerifyGate predicates", () => {
  it("replays a committed journal from disk and refuses startup when recovery remains impossible", () => {
    const root = mkdtempSync(join(tmpdir(), "snapshot-disk-recovery-"));
    const workspace = join(root, "workspace");
    const dbPath = join(root, "desk.sqlite");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "README.md"), "baseline\n", "utf8");

    const firstDb = openDatabase(dbPath);
    const store = createStoreFixture(firstDb);
    const topic = store.createTopic({
      title: "Disk recovery",
      workspacePath: workspace,
      capabilityPackIds: ["project_fs"],
      autoDispatch: true,
    });
    const checkpoint = insertCheckpoint(
      firstDb,
      prepareCheckpointDiffAssets({
        topicId: topic.id,
        workspacePath: workspace,
        baselineManifest: {},
        currentManifest: scanWorkspaceManifest(workspace),
        kind: "manual",
        intentSummary: "Disk recovery baseline",
      }),
    );
    const stageDir = join(workspace, ".desk", ".rewind_stage_disk");
    const stageAbs = join(stageDir, "state.txt");
    const targetAbs = join(workspace, "state.txt");
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(stageAbs, "recovered\n", "utf8");
    const expectedSha = sha256("recovered\n");
    recordRewindJournal(firstDb, {
      id: "disk-journal-1",
      topicId: topic.id,
      checkpointId: checkpoint.id,
      stageDir,
      payload: {
        workspacePath: workspace,
        stagedWrites: [{ relPath: "state.txt", stageAbs, targetAbs, sha256: expectedSha }],
        toDelete: [],
      },
    });
    firstDb.close();

    const reopened = openDatabase(dbPath);
    try {
      expect(reconcileWorkspaceJournalsAndStages(reopened, [workspace])).toBe(1);
      expect(readFileSync(targetAbs, "utf8")).toBe("recovered\n");
      expect(reopened.prepare("SELECT * FROM rewind_journal").all()).toHaveLength(0);

      recordRewindJournal(reopened, {
        id: "disk-journal-unrecoverable",
        topicId: topic.id,
        checkpointId: checkpoint.id,
        stageDir: join(workspace, ".desk", ".rewind_stage_missing"),
        payload: {
          workspacePath: workspace,
          stagedWrites: [
            {
              relPath: "missing.txt",
              stageAbs: join(workspace, ".desk", ".rewind_stage_missing", "missing.txt"),
              targetAbs: join(workspace, "missing.txt"),
              sha256: "f".repeat(64),
            },
          ],
          toDelete: [],
        },
      });
      expect(() => reconcileWorkspaceJournalsAndStages(reopened, [workspace])).toThrow(
        /refusing to continue/,
      );
      expect(reopened.prepare("SELECT * FROM rewind_journal").all()).toHaveLength(1);
    } finally {
      reopened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders bounded, redacted snapshot previews with round-trippable hunks and line counts", () => {
    const root = mkdtempSync(join(tmpdir(), "snapshot-preview-"));
    const db = openDatabase(":memory:");
    try {
      const ws = join(root, "project");
      const sandbox = join(root, "branch");
      mkdirSync(ws);
      mkdirSync(sandbox);
      const topic = createStoreFixture(db).createTopic({
        title: "Diff preview",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });
      const snapshots = getSnapshotStore(db);
      const snap = snapshots.forkSnapshot({
        topicId: topic.id,
        branchKey: "test",
        sandboxMode: "cow_isolated",
        baseManifest: {},
        sandboxRelDir: sandbox,
      });
      const preview = (relPath: string, before: string | null, after: string | null) => {
        if (before !== null) writeFileSync(join(ws, relPath), before);
        if (after !== null) writeFileSync(join(sandbox, relPath), after);
        const result = snapshots.readFileDiff({
          topicId: topic.id,
          workspacePath: ws,
          snapshotId: snap.id,
          relPath,
          against: "live",
        });
        if (!result.ok) throw new Error(result.code);
        return result.diff;
      };

      const same = "same\n".repeat(12);
      const changed = preview(
        "two hunks.txt",
        `-- path ${ws}\n${same}end\n`,
        `++ path ${sandbox}\n${same}tail\nextra\n`,
      );
      expect(changed).toMatchObject({ linesAdded: 3, linesDeleted: 2, change: "modified" });
      expect(changed.unifiedDiff).toMatch(/^--- a\/two hunks.txt\n\+\+\+ b\/two hunks.txt\n/);
      expect(JSON.stringify(changed)).not.toContain("snapshot-preview-");
      const hunks = parsePatch(changed.unifiedDiff)[0]?.hunks;
      expect(hunks).toHaveLength(2);
      expect(hunks?.[0]?.lines.slice(0, 2)).toEqual(["--- path <workspace>", "+++ path <sandbox>"]);
      expect(hunks?.[1]).toMatchObject({ oldStart: 11, newStart: 11, oldLines: 4, newLines: 5 });
      expect(preview("crlf", "a\r\nb\r\n", "a\nb")).toMatchObject({
        linesAdded: 0,
        linesDeleted: 0,
        unifiedDiff: "",
      });
      expect(preview("empty-final-newline", "", "\n")).toMatchObject({
        linesAdded: 0,
        linesDeleted: 0,
        unifiedDiff: "",
      });
      writeFileSync(join(ws, "empty-lines"), "\r\n", "utf8");
      expect(readSnapshotTextLines(join(ws, "empty-lines"))).toEqual([]);
      expect(preview("binary", "text", "\0bin")).toMatchObject({
        isBinary: true,
        unifiedDiff: "",
        baseText: null,
        branchText: null,
        linesAdded: 0,
        linesDeleted: 0,
      });
      const added = preview("added", null, "new\n".repeat(1500));
      expect(added).toMatchObject({ change: "added", linesAdded: 1500, linesDeleted: 0 });
      expect(parsePatch(added.unifiedDiff)[0]?.hunks[0]).toMatchObject({
        oldLines: 0,
        newLines: 1500,
      });
      const removed = preview("removed", "old\n".repeat(1500), null);
      expect(removed).toMatchObject({ change: "deleted", linesAdded: 0, linesDeleted: 1500 });
      expect(parsePatch(removed.unifiedDiff)[0]?.hunks[0]).toMatchObject({
        oldLines: 1500,
        newLines: 0,
      });

      const large = preview(
        "large",
        same + "old\n".repeat(900) + same,
        same + "new\n".repeat(1200) + same,
      );
      expect(large).toMatchObject({ linesAdded: 1200, linesDeleted: 900 });
      const replacement = parsePatch(large.unifiedDiff)[0]?.hunks;
      expect(replacement).toHaveLength(1);
      expect(replacement?.[0]).toMatchObject({ oldStart: 10, newStart: 10 });
      expect(replacement?.[0]?.lines.slice(0, 4)).toEqual([" same", " same", " same", "-old"]);
      const bounded = preview("huge", "", `${"x".repeat(256 * 1024)}hidden`);
      expect(bounded.branchText).toContain("(truncated at 256 KB)");
      expect(bounded.unifiedDiff).not.toContain("hidden");

      const log = `${ws}\n${sandbox}\n${"x".repeat(8192)}hidden`;
      const outputBlobId = sha256(log);
      mkdirSync(join(ws, ".desk", "blobs"), { recursive: true });
      writeFileSync(join(ws, ".desk", "blobs", outputBlobId), log);
      snapshots.updateHeadAndSets(snap.id, { verifyReceiptId: "receipt" });
      const verified = snapshots.readFileDiff({
        topicId: topic.id,
        workspacePath: ws,
        snapshotId: snap.id,
        relPath: "huge",
        verifyReceipt: {
          receiptId: "receipt",
          toolName: "run_project_script",
          ok: true,
          outputBlobId,
        },
      });
      if (!verified.ok) throw new Error(verified.code);
      expect(verified.diff.verifyReceiptExcerpt?.content).toMatch(
        /^<workspace>\n<sandbox>\nx+\n\.\.\. \(truncated at 8 KB\)$/,
      );
    } finally {
      db.close();
      removePathWithRetry(root);
    }
  });

  it("only closes verified live passthroughs, never branch outputs or damaged CAS", () => {
    const root = mkdtempSync(join(tmpdir(), "promotion-cas-"));
    try {
      const ws = join(root, "ws");
      const dir = join(ws, "src");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "live.txt");
      writeFileSync(file, "expected");
      const currentManifest = scanWorkspaceManifest(ws);
      const input = { workspacePath: ws, targetTree: currentManifest, currentManifest };
      const stage = (paths: string[] = []) =>
        prepareManifestTreeStage({ ...input, promotionWritePaths: new Set(paths) });
      const missing = { ok: false, code: "manifest_missing" };
      const blob = join(ws, ".desk", "blobs", sha256("expected"));
      expect(prepareManifestTreeStage(input)).toEqual(missing);
      expect(
        prepareManifestTreeStage({ ...input, sourceSandboxDirs: [join(root, "empty")] }),
      ).toEqual(missing);
      expect(stage(["src/live.txt"])).toEqual(missing);
      expect(existsSync(blob)).toBe(false);
      writeFileSync(file, "drifted!");
      expect(stage()).toEqual(missing);
      expect(existsSync(blob)).toBe(false);
      unlinkSync(file);
      expect(stage()).toEqual(missing);
      rmSync(dir, { recursive: true });
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "live.txt"), "expected");
      symlinkSync(outside, dir, "junction");
      expect(stage()).toEqual(missing);
      expect(existsSync(blob)).toBe(false);
      unlinkSync(dir);
      mkdirSync(dir);
      writeFileSync(file, "expected");
      expect(stage()).toMatchObject({ ok: true, plan: { stagedWrites: [] } });
      expect(readFileSync(blob, "utf8")).toBe("expected");
      writeFileSync(blob, "corrupt!");
      expect(stage()).toEqual(missing);
      expect(readFileSync(blob, "utf8")).toBe("corrupt!");
    } finally {
      removePathWithRetry(root);
    }
  });

  it("recovers crash-interrupted rewind journals idempotently from CAS blobs and fails closed on missing blobs", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-wal-recover-"));
    const db = openDatabase(":memory:");
    try {
      const wsDir = join(root, "ws");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      mkdirSync(join(wsDir, "dist"), { recursive: true });
      writeFileSync(join(wsDir, ".gitignore"), "dist/\n.env*\n*.sqlite\n", "utf8");
      writeFileSync(join(wsDir, ".env.local"), "KEEP_SECRET=1\n", "utf8");
      writeFileSync(join(wsDir, "dist", "out.js"), "compiled();\n", "utf8");
      writeFileSync(join(wsDir, "local.sqlite"), "sqlite-bytes", "utf8");
      writeFileSync(join(wsDir, "src", "main.ts"), "export const step = 1;\n", "utf8");

      const store = createStoreFixture(db);
      const topic = store.createTopic({
        title: "WAL Topic",
        workspacePath: wsDir,
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });

      const m1 = scanWorkspaceManifest(wsDir);
      const cp1 = insertCheckpoint(
        db,
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: wsDir,
          baselineManifest: {},
          currentManifest: m1,
          kind: "manual",
          intentSummary: "Step 1 baseline",
        }),
      );

      writeFileSync(join(wsDir, "src", "main.ts"), "export const step = 2;\n", "utf8");
      writeFileSync(join(wsDir, "src", "extra.ts"), "export const extra = true;\n", "utf8");

      const treeRes = readCheckpointTreeManifest(cp1, wsDir);
      expect(treeRes.ok).toBe(true);
      if (!treeRes.ok) return;
      const prep = prepareManifestTreeStage({
        workspacePath: wsDir,
        targetTree: treeRes.treeManifest,
        currentManifest: scanWorkspaceManifest(wsDir),
      });
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;

      recordRewindJournal(db, {
        id: "journal-crash-1",
        topicId: topic.id,
        checkpointId: cp1.id,
        stageDir: prep.plan.stageDir,
        payload: {
          operation: "rewind",
          workspacePath: wsDir,
          blobsDir: prep.plan.blobsDir,
          stagedWrites: prep.plan.stagedWrites.map((w) => ({
            relPath: w.relPath,
            stageAbs: w.stageAbs,
            targetAbs: w.targetAbs,
            sha256: w.entry.sha256,
          })),
          toDelete: prep.plan.toDelete,
        },
      });

      for (const w of prep.plan.stagedWrites) {
        if (existsSync(w.stageAbs)) unlinkSync(w.stageAbs);
      }
      expect(db.prepare("SELECT stage_dir FROM rewind_journal").all()).toHaveLength(1);
      expect(reconcileWorkspaceJournalsAndStages(db, [wsDir])).toBe(1);
      expect(reconcileWorkspaceJournalsAndStages(db, [wsDir])).toBe(0);
      expect(db.prepare("SELECT stage_dir FROM rewind_journal").all()).toHaveLength(0);
      expect(readFileSync(join(wsDir, "src", "main.ts"), "utf8")).toBe("export const step = 1;\n");
      expect(existsSync(join(wsDir, "src", "extra.ts"))).toBe(false);

      const badStage = prepareManifestTreeStage({
        workspacePath: wsDir,
        targetTree: {
          "src/main.ts": { sha256: sha256("missing-blob"), size: 12, mtimeMs: 1 },
        },
      });
      expect(badStage).toEqual({ ok: false, code: "manifest_missing" });

      writeFileSync(join(wsDir, "src", "main.ts"), "export const step = 2;\n", "utf8");
      const reStage = prepareManifestTreeStage({
        workspacePath: wsDir,
        targetTree: m1,
      });
      expect(reStage.ok).toBe(true);
      if (reStage.ok) {
        for (const w of reStage.plan.stagedWrites) {
          if (existsSync(w.stageAbs)) unlinkSync(w.stageAbs);
        }
        const applied = applyStagedTreeFs(reStage.plan);
        expect(applied.restoredFiles).toContain("src/main.ts");
        expect(readFileSync(join(wsDir, "src", "main.ts"), "utf8")).toBe(
          "export const step = 1;\n",
        );
      }
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces snapshots STRICT table indexes, CHECK constraints, branch provenance & ignored-file preservation on promoteWithWal", () => {
    const root = mkdtempSync(join(tmpdir(), "snap-wal-checks-"));
    const ws = join(root, "ws");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "dist"), { recursive: true });
    const db = openDatabase(":memory:");
    try {
      const store = createStoreFixture(db);
      const snapshots = getSnapshotStore(db);
      const topic = store.createTopic({
        title: "Branch provenance & DDL checks",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });

      for (const idx of [
        "snapshots_by_topic_status",
        "snapshots_by_parent",
        "snapshots_by_workflow_run",
      ]) {
        expect(
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(idx),
        ).toBeTruthy();
      }
      const ts = "2026-01-01T00:00:00.000Z";
      expect(() =>
        db
          .prepare(
            `INSERT INTO snapshots (id, topic_id, sandbox_mode, status, created_at, updated_at)
             VALUES ('snap-bad-mode', ?, 'invalid_mode', 'active', ?, ?)`,
          )
          .run(topic.id, ts, ts),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        db
          .prepare(
            `INSERT INTO snapshots (id, topic_id, parent_snapshot_id, sandbox_mode, status, created_at, updated_at)
             VALUES ('snap-self', ?, 'snap-self', 'cow_isolated', 'active', ?, ?)`,
          )
          .run(topic.id, ts, ts),
      ).toThrow(/CHECK constraint failed/);

      const snapshotIds = ["first", "second"].map(
        (id) =>
          snapshots.forkSnapshot({
            id,
            topicId: topic.id,
            branchKey: id,
            sandboxMode: "cow_isolated",
            baseManifest: {},
          }).id,
      );
      expect(() =>
        db.prepare("UPDATE snapshots SET base_manifest_json = '[]' WHERE id = 'first'").run(),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        db.prepare("UPDATE snapshots SET write_set_json = '{}' WHERE id = 'first'").run(),
      ).toThrow(/CHECK constraint failed/);

      writeFileSync(join(ws, "alias.txt"), "same");
      writeFileSync(join(ws, "output.txt"), "same");
      const live = scanWorkspaceManifest(ws);
      const head = { ...live };
      delete head["alias.txt"];
      snapshots.updateHeadAndSets("second", {
        headManifest: head,
        readSet: {},
        writeSet: diffManifests({}, head),
      });
      const missingSha = sha256("same");
      const badPromo = snapshots.promoteWithWal({
        snapshotIds,
        topicId: topic.id,
        workspacePath: ws,
        currentManifest: live,
        targetTree: live,
        checkpoint: { intentSummary: "No sandbox bytes" },
      });
      expect(badPromo).toEqual({ ok: false, code: "manifest_missing" });
      expect(existsSync(join(ws, ".desk", "blobs", missingSha))).toBe(false);
      for (const id of snapshotIds) expect(snapshots.getById(id)?.status).not.toBe("promoted");

      writeFileSync(join(ws, ".gitignore"), "dist/\n.env*\n*.sqlite\n", "utf8");
      writeFileSync(join(ws, ".env.local"), "KEEP_SECRET=1\n", "utf8");
      writeFileSync(join(ws, "dist", "out.js"), "compiled();\n", "utf8");
      writeFileSync(join(ws, "local.sqlite"), "sqlite-bytes", "utf8");
      writeFileSync(join(ws, "src", "main.ts"), "export const step = 1;\n", "utf8");
      const baseM = scanWorkspaceManifest(ws);
      const snap = snapshots.forkSnapshot({
        id: "snap_promo_1",
        topicId: topic.id,
        branchKey: "main",
        sandboxMode: "cow_isolated",
        baseManifest: baseM,
      });
      const cow = materializeCowSandbox({
        workspacePath: ws,
        snapshotId: snap.id,
        baseManifest: baseM,
        env: { DESK_SANDBOX_ROOT: join(root, "sandboxes") },
      });
      writeFileSync(join(cow.sandboxDir, "src", "main.ts"), "export const step = 3;\n", "utf8");
      const promo = snapshots.promoteWithWal({
        snapshotIds: [snap.id],
        topicId: topic.id,
        workspacePath: ws,
        targetTree: scanWorkspaceManifest(cow.sandboxDir),
        sourceSandboxDir: cow.sandboxDir,
        checkpoint: { intentSummary: "Promote step 3" },
      });
      expect(promo.ok).toBe(true);
      expect(readFileSync(join(ws, "src", "main.ts"), "utf8")).toBe("export const step = 3;\n");
      expect(readFileSync(join(ws, ".env.local"), "utf8")).toBe("KEEP_SECRET=1\n");
      expect(readFileSync(join(ws, "dist", "out.js"), "utf8")).toBe("compiled();\n");
      expect(readFileSync(join(ws, "local.sqlite"), "utf8")).toBe("sqlite-bytes");
      expect(snapshots.getById(snap.id)?.status).toBe("promoted");
      teardownSandboxDir(cow.sandboxDir);
      removePathWithRetry(ws);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("evaluates pure VerifyGate predicates (script_exit_zero tree-hash matching & files_exist)", () => {
    const manifest = {
      "src/index.ts": { sha256: sha256("ok"), size: 2, mtimeMs: 1 },
    };
    const treeSha = SnapshotMergePolicy.computeTreeSha256(manifest);

    expect(
      evaluateVerifyGate({
        gate: { kind: "files_exist", paths: ["src/index.ts"] },
        currentTreeSha256: treeSha,
        receiptsInTurn: [],
        existingFiles: manifest,
        workerReceipt: null,
      }).status,
    ).toBe("passed");

    expect(
      evaluateVerifyGate({
        gate: { kind: "script_exit_zero", command: "node", args: ["check.mjs"] },
        currentTreeSha256: treeSha,
        receiptsInTurn: [],
        existingFiles: manifest,
        workerReceipt: null,
      }),
    ).toMatchObject({ status: "needs_host_rerun", command: "node", args: ["check.mjs"] });

    expect(
      evaluateVerifyGate({
        gate: { kind: "script_exit_zero", command: "node", args: ["check.mjs"] },
        currentTreeSha256: treeSha,
        receiptsInTurn: [
          {
            receiptId: "rcp_ok_1",
            toolName: "run_project_script",
            argsJson: JSON.stringify({ command: "node check.mjs" }),
            ok: true,
            fileSha256: treeSha,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        existingFiles: manifest,
        workerReceipt: null,
      }),
    ).toMatchObject({ status: "passed", receiptId: "rcp_ok_1" });
  });
});
