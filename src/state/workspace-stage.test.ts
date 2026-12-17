import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { describe, expect, it } from "vitest";
import { diffManifests } from "../contracts/workspace-schemas.js";
import {
  commitPreparedCheckpoint,
  listPendingRewindStageDirs,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "./checkpoints.js";
import { openDatabase } from "./db.js";
import { DeskStore } from "./desk-store.js";
import { resolveVerifiedCowSandboxMounts } from "./workspace-cow-sandbox.js";
import { scanWorkspaceManifest } from "./workspace-fs.js";
import {
  applyStagedTreeFs,
  ensureWorkspaceDeskDirs,
  materializeCowSandbox,
  prepareManifestTreeStage,
  removePathWithRetry,
  storeWorkspaceBlob,
  teardownSandboxDir,
} from "./workspace-stage.js";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

describe("state/workspace-stage, CoW sandbox mounts & WAL rewind/promotion invariants", () => {
  it("materializes CoW sandboxes, rejects escaping dependency symlinks, preserves real node_modules/.venv on teardown, and removes 0o444 readonly files", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-cow-stage-"));
    try {
      const wsDir = join(root, "ws");
      const outsideDeps = join(root, "outside-venv");
      const sandboxEnv = { DESK_SANDBOX_ROOT: join(root, "sandboxes") };
      mkdirSync(join(wsDir, "src"), { recursive: true });
      mkdirSync(join(wsDir, "node_modules", "demo-pkg"), { recursive: true });
      mkdirSync(outsideDeps, { recursive: true });

      writeFileSync(join(wsDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
      writeFileSync(
        join(wsDir, "node_modules", "demo-pkg", "index.js"),
        "module.exports = 42;\n",
        "utf8",
      );
      writeFileSync(join(outsideDeps, "leak.py"), "LEAK = True\n", "utf8");

      // Escaping .venv symlink pointing outside wsDir MUST be skipped, never mounted!
      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(outsideDeps, join(wsDir, ".venv"), linkType);

      const baseManifest = scanWorkspaceManifest(wsDir);
      const cow = materializeCowSandbox({
        workspacePath: wsDir,
        snapshotId: "snap_cow_1",
        baseManifest,
        env: sandboxEnv,
      });

      expect(cow.linkedDeps).toEqual(["node_modules"]);
      expect(cow.skippedDeps).toContain(".venv");
      expect(existsSync(join(cow.sandboxDir, ".venv"))).toBe(false);

      const verifiedMounts = resolveVerifiedCowSandboxMounts(cow.sandboxDir, wsDir);
      expect(verifiedMounts.map((m) => m.name)).toEqual(["node_modules"]);

      // Mutate inside CoW sandbox -> live workspace stays untouched
      writeFileSync(join(cow.sandboxDir, "src", "app.ts"), "export const v = 2;\n", "utf8");
      expect(readFileSync(join(wsDir, "src", "app.ts"), "utf8")).toBe("export const v = 1;\n");

      // Teardown unlinks junction safely without deleting real host node_modules files!
      teardownSandboxDir(cow.sandboxDir);
      expect(existsSync(cow.sandboxDir)).toBe(false);
      expect(readFileSync(join(wsDir, "node_modules", "demo-pkg", "index.js"), "utf8")).toBe(
        "module.exports = 42;\n",
      );

      // removePathWithRetry clears 0o444 readonly attributes cleanly
      const roDir = join(root, "ro-dir");
      mkdirSync(roDir, { recursive: true });
      const roFile = join(roDir, "locked.txt");
      writeFileSync(roFile, "readonly", "utf8");
      chmodSync(roFile, 0o444);
      removePathWithRetry(roDir);
      expect(existsSync(roDir)).toBe(false);

      // storeWorkspaceBlob anti-poisoning rejects mismatched sha256
      const { blobsDir } = ensureWorkspaceDeskDirs(wsDir);
      const wrongSha = "f".repeat(64);
      expect(storeWorkspaceBlob(blobsDir, join(wsDir, "src", "app.ts"), wrongSha)).toBe(false);
      expect(existsSync(join(blobsDir, wrongSha))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a missing second branch output even when live bytes match at two paths", () => {
    const ws = mkdtempSync(join(tmpdir(), "promotion-write-set-"));
    const db = openDatabase(":memory:");
    try {
      const store = new DeskStore(db);
      const topic = store.createTopic({
        title: "Branch provenance",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });
      const snapshotIds = ["first", "second"].map(
        (id) =>
          store.snapshots.forkSnapshot({
            id,
            topicId: topic.id,
            branchKey: id,
            sandboxMode: "cow_isolated",
            baseManifest: {},
          }).id,
      );
      writeFileSync(join(ws, "alias.txt"), "same");
      writeFileSync(join(ws, "output.txt"), "same");
      const live = scanWorkspaceManifest(ws);
      const head = { ...live };
      delete head["alias.txt"];
      store.snapshots.updateHeadAndSets("second", {
        headManifest: head,
        readSet: {},
        writeSet: diffManifests({}, head),
      });
      const result = store.promoteSnapshotWithWal({
        snapshotIds,
        topicId: topic.id,
        workspacePath: ws,
        currentManifest: live,
        targetTree: live,
        checkpoint: { intentSummary: "No sandbox bytes" },
      });
      expect(result).toEqual({ ok: false, code: "manifest_missing" });
      expect(existsSync(join(ws, ".desk", "blobs", sha256("same")))).toBe(false);
      for (const id of snapshotIds)
        expect(store.snapshots.getById(id)?.status).not.toBe("promoted");
    } finally {
      db.close();
      removePathWithRetry(ws);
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

  it("recovers crash-interrupted rewind journals idempotently and preserves ignored .env/dist/*.sqlite across promoteSnapshotWithWal", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-wal-recover-"));
    const db = openDatabase(":memory:");
    try {
      const wsDir = join(root, "ws");
      const sandboxEnv = { DESK_SANDBOX_ROOT: join(root, "sandboxes") };
      mkdirSync(join(wsDir, "src"), { recursive: true });
      mkdirSync(join(wsDir, "dist"), { recursive: true });
      writeFileSync(join(wsDir, ".gitignore"), "dist/\n.env*\n*.sqlite\n", "utf8");
      writeFileSync(join(wsDir, ".env.local"), "KEEP_SECRET=1\n", "utf8");
      writeFileSync(join(wsDir, "dist", "out.js"), "compiled();\n", "utf8");
      writeFileSync(join(wsDir, "local.sqlite"), "sqlite-bytes", "utf8");
      writeFileSync(join(wsDir, "src", "main.ts"), "export const step = 1;\n", "utf8");

      const store = new DeskStore(db);
      const topic = store.createTopic({
        title: "WAL Topic",
        workspacePath: wsDir,
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });

      // Capture checkpoint at step=1
      const m1 = scanWorkspaceManifest(wsDir);
      const cp1 = commitPreparedCheckpoint(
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

      // Advance live workspace to step=2 + extra file
      writeFileSync(join(wsDir, "src", "main.ts"), "export const step = 2;\n", "utf8");
      writeFileSync(join(wsDir, "src", "extra.ts"), "export const extra = true;\n", "utf8");

      // Prepare rewind to cp1, simulate mid-flight crash where staged file was deleted before rename
      const prep = prepareCheckpointRewind(cp1, wsDir);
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
      // Simulate lost staged file -> rollForwardRewindJournals recovers from verified CAS blob!
      for (const w of prep.plan.stagedWrites) {
        if (existsSync(w.stageAbs)) unlinkSync(w.stageAbs);
      }
      expect(listPendingRewindStageDirs(db)).toHaveLength(1);
      rollForwardRewindJournals(db);
      // Idempotent second call is a clean no-op
      rollForwardRewindJournals(db);
      expect(listPendingRewindStageDirs(db)).toHaveLength(0);
      expect(readFileSync(join(wsDir, "src", "main.ts"), "utf8")).toBe("export const step = 1;\n");
      expect(existsSync(join(wsDir, "src", "extra.ts"))).toBe(false);

      // Now test CoW snapshot promotion via promoteSnapshotWithWal: ignored files must stay 100% intact!
      const baseM = scanWorkspaceManifest(wsDir);
      const snap = store.snapshots.forkSnapshot({
        id: "snap_promo_1",
        topicId: topic.id,
        branchKey: "main",
        sandboxMode: "cow_isolated",
        baseManifest: baseM,
      });
      const cow = materializeCowSandbox({
        workspacePath: wsDir,
        snapshotId: snap.id,
        baseManifest: baseM,
        env: sandboxEnv,
      });
      writeFileSync(join(cow.sandboxDir, "src", "main.ts"), "export const step = 3;\n", "utf8");
      const targetTree = scanWorkspaceManifest(cow.sandboxDir);

      const promo = store.promoteSnapshotWithWal({
        snapshotIds: [snap.id],
        topicId: topic.id,
        workspacePath: wsDir,
        targetTree,
        sourceSandboxDir: cow.sandboxDir,
        checkpoint: {
          intentSummary: "Promote step 3",
        },
      });
      expect(promo.ok).toBe(true);
      expect(readFileSync(join(wsDir, "src", "main.ts"), "utf8")).toBe("export const step = 3;\n");
      expect(readFileSync(join(wsDir, ".env.local"), "utf8")).toBe("KEEP_SECRET=1\n");
      expect(readFileSync(join(wsDir, "dist", "out.js"), "utf8")).toBe("compiled();\n");
      expect(readFileSync(join(wsDir, "local.sqlite"), "utf8")).toBe("sqlite-bytes");
      expect(store.snapshots.getById(snap.id)?.status).toBe("promoted");
      teardownSandboxDir(cow.sandboxDir);

      // Corrupted blob in stageTargetTreeBlobs fails closed with manifest_missing
      const badStage = prepareManifestTreeStage({
        workspacePath: wsDir,
        targetTree: {
          "src/main.ts": { sha256: sha256("missing-blob"), size: 12, mtimeMs: 1 },
        },
      });
      expect(badStage).toEqual({ ok: false, code: "manifest_missing" });

      // applyStagedTreeFs recovers cleanly if staged file disappears when CAS blob is valid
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
});
