import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import {
  applyPreparedRewindFs,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  computeManifestTreeSha256,
  listWorkspaceTree,
  scanWorkspaceManifest,
} from "../../../dist/state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../../../dist/state/workspace-query.js";
import { materializeCowSandbox, teardownSandboxDir } from "../../../dist/state/workspace-stage.js";
import { runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function verifyGitignoreVisibilityAndTreeHashInvariance() {
  runProperty(
    "gitignore_hierarchical_visibility_and_tree_hash_invariance",
    16,
    (rng, trial) => ({
      trial,
      includeNegatedLog: rng() < 0.6,
      includeSubdirIgnore: rng() < 0.7,
      mutateIgnoredCount: 1 + Math.floor(rng() * 4),
      markerToken: `TRACKED_TOKEN_${trial}_${Math.floor(rng() * 10000)}`,
    }),
    (sample) => {
      const ws = mkdtempSync(join(tmpdir(), "mgb-pbt-ignore-"));
      try {
        const rootIgnore = [
          "# root ignore rules",
          ".env",
          ".env.*",
          "dist/",
          "/memory/",
          "*.log",
          ...(sample.includeNegatedLog ? ["!keep.log"] : []),
        ].join("\n");
        writeFileSync(join(ws, ".gitignore"), rootIgnore, "utf8");
        writeFileSync(join(ws, ".env"), `SECRET=${sample.markerToken}\n`, "utf8");
        writeFileSync(join(ws, ".env.local"), "LOCAL=1\n", "utf8");
        writeFileSync(join(ws, "desk.sqlite"), "SQLITE_BIN", "utf8");
        writeFileSync(join(ws, "desk.sqlite-wal"), "SQLITE_WAL", "utf8");
        writeFileSync(join(ws, "debug.log"), `${sample.markerToken}\n`, "utf8");
        writeFileSync(join(ws, "keep.log"), `KEEP_${sample.markerToken}\n`, "utf8");

        mkdirSync(join(ws, "dist", "assets"), { recursive: true });
        writeFileSync(join(ws, "dist", "assets", "bundle.js"), sample.markerToken, "utf8");

        mkdirSync(join(ws, "memory"), { recursive: true });
        writeFileSync(join(ws, "memory", "RULES.md"), "root-anchored-ignored", "utf8");

        mkdirSync(join(ws, "src", "memory"), { recursive: true });
        writeFileSync(
          join(ws, "src", "memory", "store.ts"),
          `export const x = "${sample.markerToken}";\n`,
          "utf8",
        );

        mkdirSync(join(ws, "packages", "sub"), { recursive: true });
        if (sample.includeSubdirIgnore) {
          writeFileSync(join(ws, "packages", "sub", ".gitignore"), "/generated/\n*.tmp\n", "utf8");
        }
        mkdirSync(join(ws, "packages", "sub", "generated"), { recursive: true });
        writeFileSync(
          join(ws, "packages", "sub", "generated", "out.ts"),
          sample.markerToken,
          "utf8",
        );
        writeFileSync(join(ws, "packages", "sub", "scratch.tmp"), sample.markerToken, "utf8");
        writeFileSync(
          join(ws, "packages", "sub", "index.ts"),
          `export const sub = "${sample.markerToken}";\n`,
          "utf8",
        );

        const manifest1 = scanWorkspaceManifest(ws);
        const hash1 = computeManifestTreeSha256(manifest1);
        const paths = Object.keys(manifest1).sort();

        assert.equal(".gitignore" in manifest1, true);
        assert.equal("src/memory/store.ts" in manifest1, true);
        assert.equal("packages/sub/index.ts" in manifest1, true);
        assert.equal(".env" in manifest1, false);
        assert.equal(".env.local" in manifest1, false);
        assert.equal("desk.sqlite" in manifest1, false);
        assert.equal("desk.sqlite-wal" in manifest1, false);
        assert.equal("debug.log" in manifest1, false);
        assert.equal("dist/assets/bundle.js" in manifest1, false);
        assert.equal("memory/RULES.md" in manifest1, false);
        assert.equal("keep.log" in manifest1, sample.includeNegatedLog);
        assert.equal("packages/sub/generated/out.ts" in manifest1, !sample.includeSubdirIgnore);
        assert.equal("packages/sub/scratch.tmp" in manifest1, !sample.includeSubdirIgnore);

        const treeFilePaths = listWorkspaceTree(ws)
          .filter((e) => e.kind === "file")
          .map((e) => e.path)
          .sort();
        assert.deepEqual(treeFilePaths, paths);

        const found = findWorkspaceFiles(ws, {});
        assert.equal(found.ok, true);
        assert.deepEqual(found.files.map((f) => f.path).sort(), paths);

        const grepped = grepWorkspaceFiles(ws, { pattern: sample.markerToken });
        assert.equal(grepped.ok, true);
        for (const match of grepped.matches) {
          assert.equal(match.path in manifest1, true, `Grep leaked ignored path: ${match.path}`);
        }

        for (let k = 0; k < sample.mutateIgnoredCount; k += 1) {
          writeFileSync(join(ws, ".env"), `SECRET_MUTATED_${k}`, "utf8");
          writeFileSync(join(ws, "dist", "assets", `extra_${k}.js`), `chunk_${k}`, "utf8");
          writeFileSync(join(ws, "runtime.sqlite"), `db_${k}`, "utf8");
          writeFileSync(join(ws, `noise_${k}.log`), `log_${k}`, "utf8");
        }
        const hash2 = computeManifestTreeSha256(scanWorkspaceManifest(ws));
        assert.equal(hash2, hash1, "Mutations to ignored artifacts must never alter treeSha256");
      } finally {
        rmSync(ws, RM_OPTS);
      }
    },
  );
}

function verifyRewindAndPromotionPreserveIgnoredFiles() {
  runProperty(
    "rewind_and_fork_promotion_preserve_ignored_local_files",
    12,
    (rng, trial) => ({
      trial,
      envSecret: `API_KEY=secret_${trial}_${Math.floor(rng() * 99999)}`,
      v1Code: `export const v = "v1_${trial}";\n`,
      v2Code: `export const v = "v2_${trial}_${Math.floor(rng() * 100)}";\n`,
      forkCode: `export const v = "fork_${trial}_${Math.floor(rng() * 100)}";\n`,
    }),
    (sample) => {
      const root = mkdtempSync(join(tmpdir(), "mgb-pbt-preserve-"));
      const ws = join(root, "repo");
      mkdirSync(join(ws, "src"), { recursive: true });
      mkdirSync(join(ws, "dist"), { recursive: true });
      const db = openDatabase(join(root, "state.sqlite"));
      const store = new DeskStore(db);
      let sandboxDir = null;
      try {
        writeFileSync(join(ws, ".gitignore"), ".env\ndist/\n", "utf8");
        writeFileSync(join(ws, ".env"), sample.envSecret, "utf8");
        writeFileSync(join(ws, "dist", "out.js"), "compiled_v0", "utf8");
        writeFileSync(join(ws, "local.sqlite"), "sqlite_bytes_v0", "utf8");
        writeFileSync(join(ws, "src", "app.ts"), sample.v1Code, "utf8");

        store.ensureSecretarySession();
        const topicId = randomUUID();
        store.createTopic({
          id: topicId,
          title: `Preserve-${sample.trial}`,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: ws,
        });

        const cp1 = prepareCheckpointDiffAssets({
          topicId,
          workspacePath: ws,
          baselineManifest: {},
          currentManifest: scanWorkspaceManifest(ws),
          kind: "task_complete",
          intentSummary: "v1 baseline",
        });
        store.transaction(() => store.checkpoints.commitPrepared(cp1));

        // Advance mainline to v2 AND mutate ignored files locally
        writeFileSync(join(ws, "src", "app.ts"), sample.v2Code, "utf8");
        writeFileSync(join(ws, "src", "extra-mainline.ts"), "export const extra = 1;\n", "utf8");
        const latestEnv = `${sample.envSecret}_UPDATED`;
        writeFileSync(join(ws, ".env"), latestEnv, "utf8");
        writeFileSync(join(ws, "dist", "out.js"), "compiled_v2", "utf8");
        writeFileSync(join(ws, "local.sqlite"), "sqlite_bytes_v2", "utf8");

        // Materialize fork sandbox from cp1: ignored files must NOT exist inside sandbox
        const loadedTree = store.checkpoints.readTreeManifest(cp1, ws);
        assert.equal(loadedTree.ok, true);
        const snapId = randomUUID();
        const mat = materializeCowSandbox({
          workspacePath: ws,
          snapshotId: snapId,
          baseManifest: loadedTree.treeManifest,
        });
        sandboxDir = mat.sandboxDir;
        assert.equal(existsSync(join(sandboxDir, ".env")), false);
        assert.equal(existsSync(join(sandboxDir, "dist", "out.js")), false);
        assert.equal(existsSync(join(sandboxDir, "local.sqlite")), false);
        assert.equal(readFileSync(join(sandboxDir, "src", "app.ts"), "utf8"), sample.v1Code);

        // Edit inside fork sandbox and promote via WAL
        writeFileSync(join(sandboxDir, "src", "app.ts"), sample.forkCode, "utf8");
        writeFileSync(join(sandboxDir, ".env"), "SANDBOX_TEMP_ENV_SHOULD_BE_IGNORED", "utf8");
        const forkManifest = scanWorkspaceManifest(sandboxDir);
        assert.equal(".env" in forkManifest, false);

        const rootSnap = store.transaction(() =>
          store.snapshots.ensureRootSnapshot({
            topicId,
            baseManifest: loadedTree.treeManifest,
          }),
        );
        store.transaction(() =>
          store.snapshots.forkSnapshot({
            id: snapId,
            topicId,
            parentSnapshotId: rootSnap.id,
            branchKey: "fork-branch",
            sandboxMode: "cow_isolated",
            sandboxRelDir: sandboxDir,
            baseManifest: loadedTree.treeManifest,
            headManifest: forkManifest,
          }),
        );

        const walRes = store.promoteSnapshotWithWal({
          snapshotIds: [snapId],
          topicId,
          workspacePath: ws,
          targetTree: forkManifest,
          currentManifest: scanWorkspaceManifest(ws),
          sourceSandboxDir: sandboxDir,
          checkpoint: {
            kind: "task_complete",
            intentSummary: "promote fork",
          },
        });
        assert.equal(walRes.ok, true);

        // Tracked files match fork tree; extra mainline file removed; ignored files untouched!
        assert.equal(readFileSync(join(ws, "src", "app.ts"), "utf8"), sample.forkCode);
        assert.equal(existsSync(join(ws, "src", "extra-mainline.ts")), false);
        assert.equal(readFileSync(join(ws, ".env"), "utf8"), latestEnv);
        assert.equal(readFileSync(join(ws, "dist", "out.js"), "utf8"), "compiled_v2");
        assert.equal(readFileSync(join(ws, "local.sqlite"), "utf8"), "sqlite_bytes_v2");

        // Rewind back to cp1 also preserves ignored local files
        const rw = prepareCheckpointRewind(cp1, ws);
        assert.equal(rw.ok, true);
        applyPreparedRewindFs(rw.plan);
        assert.equal(readFileSync(join(ws, "src", "app.ts"), "utf8"), sample.v1Code);
        assert.equal(readFileSync(join(ws, ".env"), "utf8"), latestEnv);
        assert.equal(readFileSync(join(ws, "dist", "out.js"), "utf8"), "compiled_v2");
        assert.equal(readFileSync(join(ws, "local.sqlite"), "utf8"), "sqlite_bytes_v2");
      } finally {
        if (sandboxDir) teardownSandboxDir(sandboxDir);
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

function verifyHistoryAndReceiptSliceCloningInvariants() {
  runProperty(
    "thread_history_and_receipt_slice_cloning_fk_and_isolation",
    12,
    (rng, trial) => {
      const totalTurns = 2 + Math.floor(rng() * 5);
      const forkAtTurn = 1 + Math.floor(rng() * totalTurns);
      return { trial, totalTurns, forkAtTurn };
    },
    (sample) => {
      const root = mkdtempSync(join(tmpdir(), "mgb-pbt-clone-"));
      const ws = join(root, "ws");
      mkdirSync(ws, { recursive: true });
      const db = openDatabase(join(root, "clone.sqlite"));
      const store = new DeskStore(db);
      try {
        const sec = store.ensureSecretarySession();
        const topicId = randomUUID();
        store.createTopic({
          id: topicId,
          title: `Clone-${sample.trial}`,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: ws,
        });
        const srcWorker = store.createWorkerSession({
          topicId,
          name: "MainWorker",
          parentThreadId: sec.id,
        });

        const keptSet = new Set();
        for (let t = 1; t <= sample.totalTurns; t += 1) {
          const started = store.transaction(() =>
            store.startRun({
              threadId: srcWorker.id,
              submissionId: `sub-${t}`,
              userText: `User task turn ${t}`,
              ownerKind: "human",
            }),
          );
          store.transaction(() =>
            store.receipts.recordTurnExecutions({
              threadId: srcWorker.id,
              runId: started.runId,
              workspacePath: ws,
              executions: [
                {
                  seq: 1,
                  toolCallId: `tc_${t}`,
                  toolName: "list_project_files",
                  args: {},
                  ok: true,
                  durationMs: 5,
                  rawOutput: `${"x".repeat(950)}_TURN_${t}`,
                },
              ],
            }),
          );
          const asst = store.transaction(() =>
            store.completeRun({
              threadId: srcWorker.id,
              runId: started.runId,
              replyText: `Assistant reply ${t}`,
              thinkingText: `Thinking step ${t}`,
            }),
          );
          if (t <= sample.forkAtTurn) {
            keptSet.add(started.inputMessage.id);
            keptSet.add(asst.id);
          }
        }

        const dstWorker = store.createWorkerSession({
          topicId,
          name: "ForkWorker",
          parentThreadId: sec.id,
        });
        const cloned = store.transaction(() => {
          const res = store.cloneThreadHistorySlice(srcWorker.id, dstWorker.id, keptSet);
          const receiptsCloned = store.receipts.cloneForRunMap({
            sourceThreadId: srcWorker.id,
            targetThreadId: dstWorker.id,
            runIdMap: res.runIdMap,
          });
          return { ...res, receiptsCloned };
        });

        assert.equal(cloned.clonedMessageCount, sample.forkAtTurn * 2);
        assert.equal(cloned.receiptsCloned, sample.forkAtTurn);

        const fkCheck = db.prepare("PRAGMA foreign_key_check").all();
        assert.equal(
          fkCheck.length,
          0,
          "Cloned runs/messages/receipts must satisfy all STRICT FKs",
        );

        const srcMsgs = store.listMessages(srcWorker.id);
        const dstMsgs = store.listMessages(dstWorker.id);
        assert.equal(srcMsgs.length, sample.totalTurns * 2);
        assert.equal(dstMsgs.length, sample.forkAtTurn * 2);
        for (let i = 0; i < dstMsgs.length; i += 1) {
          assert.equal(dstMsgs[i].text, srcMsgs[i].text);
          assert.equal(dstMsgs[i].author, srcMsgs[i].author);
          assert.notEqual(dstMsgs[i].id, srcMsgs[i].id);
        }

        const dstReceipts = store.receipts.listReplayReceipts(dstWorker.id);
        assert.equal(dstReceipts.length, sample.forkAtTurn);
        for (const r of dstReceipts) {
          const inspected = store.receipts.inspect({ receiptId: r.receiptId }, ws);
          assert.equal(inspected.ok, true);
        }
      } finally {
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

export default async function verifyGitignoreAndForkInvariants() {
  verifyGitignoreVisibilityAndTreeHashInvariance();
  verifyRewindAndPromotionPreserveIgnoredFiles();
  verifyHistoryAndReceiptSliceCloningInvariants();
}
