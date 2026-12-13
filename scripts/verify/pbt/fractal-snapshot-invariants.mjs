import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPABILITY_PACK_IDS,
  isToolAllowedAtDepth,
  MAX_CALLER_DEPTH,
  TOOL_CATALOG,
  WORKER_TOOL_IDS,
} from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { SnapshotMergePolicy } from "../../../dist/governance/snapshot-policy.js";
import { createToolGate, RoleToolPolicy } from "../../../dist/governance/tool-gate.js";
import { runProjectScript } from "../../../dist/runtime/project-exec.js";
import { bindWorkerToolsForTopic, toolRisk } from "../../../dist/runtime/tools.js";
import {
  commitPreparedCheckpoint,
  prepareCheckpointDiffAssets,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  getMemoryItemById,
  listMemoryItems,
  readMemoryItemForActor,
  upsertAgentMemoryItem,
} from "../../../dist/state/memory.js";
import {
  listVisibleMemoryItemsForSnapshot,
  readMemoryItemForSnapshot,
} from "../../../dist/state/memory-visibility.js";
import { SnapshotStore } from "../../../dist/state/snapshot-store.js";
import {
  computeManifestTreeSha256,
  hashFileCached,
  listWorkspaceTree,
  scanWorkspaceManifest,
} from "../../../dist/state/workspace-fs.js";
import { grepWorkspaceFiles } from "../../../dist/state/workspace-query.js";
import {
  materializeCowSandbox,
  prepareManifestTreeStage,
  resolveSandboxRoot,
  storeWorkspaceBlob,
  teardownSandboxDir,
} from "../../../dist/state/workspace-stage.js";
import { makeRng, runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function sha256Text(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function sha256File(absPath) {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function makeManifestEntry(content, mtimeMs = 1_700_000_000_000) {
  const buf = Buffer.from(content, "utf8");
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    size: buf.length,
    mtimeMs,
  };
}

function listStageDirs(workspacePath) {
  const deskDir = join(workspacePath, ".desk");
  if (!existsSync(deskDir)) return [];
  return readdirSync(deskDir).filter((name) => name.startsWith(".rewind_stage_"));
}

function assertBlobsIntactAndWritable(blobsDir) {
  assert.equal(existsSync(blobsDir), true, "blobs directory must exist");
  const blobNames = readdirSync(blobsDir);
  assert(blobNames.length > 0, "at least one CAS blob must be persisted");
  for (const name of blobNames) {
    const abs = join(blobsDir, name);
    assert.equal(sha256File(abs), name, `CAS blob ${name} must match its own SHA-256`);
  }
}

function pickRandomSubset(rng, items) {
  return items.filter(() => rng() > 0.5);
}

function hasDotDeskSegment(absPath) {
  return absPath.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".desk");
}

function verifyFsBlobAndMemoryIsolationSync() {
  runProperty(
    "i1-cow-fs-blob-and-memory-isolation",
    16,
    (rng, idx) => ({
      idx,
      branchCount: 2 + Math.floor(rng() * 3), // 2..4 branches
      seedToken: `seed-${idx}-${Math.floor(rng() * 100_000)}`,
      deleteTarget: rng() > 0.35,
      extraSubdir: `nested_${idx % 4}`,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-i1-${s.idx}-`));
      const sandboxParent = join(root, "sandboxes");
      const ws = join(root, "workspace");
      mkdirSync(ws, { recursive: true });
      mkdirSync(join(ws, "src"), { recursive: true });

      const seedFiles = {
        "src/alpha.txt": `alpha-${s.seedToken}\nline-2\n`,
        "src/beta.txt": `beta-${s.seedToken}\n`,
        "src/gamma.txt": `gamma-${s.seedToken}\n`,
      };
      for (const [rel, body] of Object.entries(seedFiles)) {
        writeFileSync(join(ws, rel), body, "utf8");
      }

      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db);
      const sandboxes = [];
      try {
        const topic = store.createTopic({ title: `Isolation-${s.idx}`, workspacePath: ws });
        const baseline = scanWorkspaceManifest(ws);
        const baselineTreeHash = computeManifestTreeSha256(baseline);
        assert.equal(
          SnapshotMergePolicy.computeTreeSha256(baseline),
          baselineTreeHash,
          "governance and state tree SHA-256 implementations must agree",
        );

        const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
          topicId: topic.id,
          baseManifest: baseline,
        });

        const mainMemRes = upsertAgentMemoryItem(db, {
          summary: `Mainline rule ${s.seedToken}`,
          detail: `Baseline mainline memory detail ${s.seedToken}`,
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
        });
        assert.equal(mainMemRes.ok, true);
        const mainMem = mainMemRes.item;

        const branches = [];
        for (let b = 0; b < s.branchCount; b += 1) {
          const snapId = randomUUID();
          const mat = materializeCowSandbox({
            workspacePath: ws,
            snapshotId: snapId,
            baseManifest: baseline,
            env: { DESK_SANDBOX_ROOT: sandboxParent },
          });
          sandboxes.push(mat.sandboxDir);
          assert.equal(
            hasDotDeskSegment(mat.sandboxDir),
            false,
            `sandbox path must contain no .desk segment: ${mat.sandboxDir}`,
          );
          const snap = SnapshotStore.forkSnapshot(db, {
            id: snapId,
            topicId: topic.id,
            parentSnapshotId: rootSnap.id,
            branchKey: `branch-${b}`,
            sandboxMode: "cow_isolated",
            sandboxRelDir: mat.sandboxDir,
            baseManifest: baseline,
          });
          branches.push({ snap, sandboxDir: mat.sandboxDir });

          // Real external node -e script performing O_TRUNC overwrite, append, create, and delete.
          const mutScript = [
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            `fs.writeFileSync("src/alpha.txt", "overwritten-b${b}-${s.seedToken}", { flag: "w" });`,
            `fs.appendFileSync("src/beta.txt", "appended-b${b}\\n");`,
            `fs.mkdirSync("${s.extraSubdir}", { recursive: true });`,
            `fs.writeFileSync(path.join("${s.extraSubdir}", "created-${b}.txt"), "new-b${b}");`,
            s.deleteTarget ? 'fs.unlinkSync("src/gamma.txt");' : "",
          ].join(" ");
          execFileSync(process.execPath, ["-e", mutScript], {
            cwd: mat.sandboxDir,
            stdio: "pipe",
          });

          const branchManifest = scanWorkspaceManifest(mat.sandboxDir);
          assert.notEqual(
            computeManifestTreeSha256(branchManifest),
            baselineTreeHash,
            "branch sandbox must reflect real script mutations",
          );
          assert.equal(
            readFileSync(join(mat.sandboxDir, "src/alpha.txt"), "utf8"),
            `overwritten-b${b}-${s.seedToken}`,
          );
          if (s.deleteTarget) {
            assert.equal(existsSync(join(mat.sandboxDir, "src/gamma.txt")), false);
          }
        }

        // Assert zero pre-promotion leakage on real workspacePath and .desk/blobs/*
        const liveAfter = scanWorkspaceManifest(ws);
        assert.equal(
          computeManifestTreeSha256(liveAfter),
          baselineTreeHash,
          "real workspace tree hash must remain unchanged after isolated branch mutations",
        );
        for (const [rel, body] of Object.entries(seedFiles)) {
          assert.equal(
            readFileSync(join(ws, rel), "utf8"),
            body,
            `real workspace file ${rel} must be byte-for-byte identical`,
          );
        }
        assert.equal(existsSync(join(ws, s.extraSubdir)), false);
        assertBlobsIntactAndWritable(join(ws, ".desk", "blobs"));

        // Staged memory isolation & ancestor supersedes_target_id masking
        const b0 = branches[0].snap;
        const b1 = branches[1].snap;
        const b0New = upsertAgentMemoryItem(db, {
          summary: `B0 staged note ${s.seedToken}`,
          detail: "Branch 0 only staged memory",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
          snapshotId: b0.id,
        });
        assert.equal(b0New.ok, true);
        assert.equal(b0New.item.status, "staged");
        assert.equal(b0New.item.snapshotId, b0.id);

        const b0Sub = upsertAgentMemoryItem(db, {
          summary: `B0 replaces mainline ${s.seedToken}`,
          detail: "Supersedes mainline in branch 0 only",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
          supersedesId: mainMem.id,
          snapshotId: b0.id,
        });
        assert.equal(b0Sub.ok, true);
        assert.equal(b0Sub.item.status, "staged");
        assert.equal(b0Sub.item.supersedesTargetId, mainMem.id);
        assert.equal(b0Sub.supersededItem, null, "staged supersede must not mutate mainline row");

        const child0 = SnapshotStore.forkSnapshot(db, {
          topicId: topic.id,
          parentSnapshotId: b0.id,
          branchKey: "child-0",
          sandboxMode: "readonly_shared",
          baseManifest: baseline,
        });
        const c0Mem = upsertAgentMemoryItem(db, {
          summary: `Child0 staged ${s.seedToken}`,
          detail: "Grandchild staged detail",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
          snapshotId: child0.id,
        });
        assert.equal(c0Mem.ok, true);

        const b1Mem = upsertAgentMemoryItem(db, {
          summary: `B1 sibling staged ${s.seedToken}`,
          detail: "Sibling branch 1 staged detail",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
          snapshotId: b1.id,
        });
        assert.equal(b1Mem.ok, true);

        // Mainline row must remain active & un-superseded
        const mainReloaded = getMemoryItemById(db, mainMem.id);
        assert.equal(mainReloaded?.status, "active");
        assert.equal(mainReloaded?.supersededBy, null);

        // listMemoryItems & readMemoryItemForActor must never expose staged memories
        const allMainline = listMemoryItems(db, { topicId: topic.id, status: "all" });
        const allMainIds = new Set(allMainline.map((m) => m.id));
        assert.equal(allMainIds.has(mainMem.id), true);
        assert.equal(allMainIds.has(b0New.item.id), false);
        assert.equal(allMainIds.has(b0Sub.item.id), false);
        assert.equal(allMainIds.has(c0Mem.item.id), false);
        assert.equal(allMainIds.has(b1Mem.item.id), false);
        assert.equal(
          readMemoryItemForActor(db, { id: b0New.item.id, actorTopicId: topic.id }).ok,
          false,
        );

        // Branch 0 view: sees b0New + b0Sub, masks mainMem, hides b1Mem & c0Mem
        const b0View = new Set(
          listVisibleMemoryItemsForSnapshot(db, { snapshotId: b0.id, topicId: topic.id }).map(
            (m) => m.id,
          ),
        );
        assert.equal(b0View.has(b0New.item.id), true);
        assert.equal(b0View.has(b0Sub.item.id), true);
        assert.equal(b0View.has(mainMem.id), false, "supersedes_target_id must mask mainline row");
        assert.equal(b0View.has(b1Mem.item.id), false, "sibling staged memory must be invisible");
        assert.equal(b0View.has(c0Mem.item.id), false, "child staged memory must not leak upward");

        // Child 0 view: inherits ancestor b0New + b0Sub, still masks mainMem, hides sibling b1Mem
        const c0View = new Set(
          listVisibleMemoryItemsForSnapshot(db, { snapshotId: child0.id, topicId: topic.id }).map(
            (m) => m.id,
          ),
        );
        assert.equal(c0View.has(c0Mem.item.id), true);
        assert.equal(c0View.has(b0New.item.id), true);
        assert.equal(c0View.has(b0Sub.item.id), true);
        assert.equal(
          c0View.has(mainMem.id),
          false,
          "ancestor supersedes_target_id must mask child",
        );
        assert.equal(c0View.has(b1Mem.item.id), false);
        assert.equal(
          readMemoryItemForSnapshot(db, {
            snapshotId: child0.id,
            id: mainMem.id,
            actorTopicId: topic.id,
          }).ok,
          false,
        );
        assert.equal(
          readMemoryItemForSnapshot(db, {
            snapshotId: child0.id,
            id: b1Mem.item.id,
            actorTopicId: topic.id,
          }).ok,
          false,
        );

        // Sibling Branch 1 view: sees mainMem + b1Mem, zero leakage from Branch 0
        const b1View = new Set(
          listVisibleMemoryItemsForSnapshot(db, { snapshotId: b1.id, topicId: topic.id }).map(
            (m) => m.id,
          ),
        );
        assert.equal(b1View.has(mainMem.id), true);
        assert.equal(b1View.has(b1Mem.item.id), true);
        assert.equal(b1View.has(b0New.item.id), false);
        assert.equal(b1View.has(b0Sub.item.id), false);

        // Reparenting child0 staged memory into parent b0 keeps it staged & visible in b0 only
        const reparented = store.reparentSnapshotMemoryInTx(child0.id, b0.id);
        assert.equal(reparented, 1);
        const c0After = getMemoryItemById(db, c0Mem.item.id);
        assert.equal(c0After?.status, "staged");
        assert.equal(c0After?.snapshotId, b0.id);
        const b0ViewAfter = new Set(
          listVisibleMemoryItemsForSnapshot(db, { snapshotId: b0.id, topicId: topic.id }).map(
            (m) => m.id,
          ),
        );
        assert.equal(b0ViewAfter.has(c0Mem.item.id), true);

        // Default resolveSandboxRoot (sibling .mgb-sandboxes) also never has .desk segment
        const defaultSandboxRoot = resolveSandboxRoot(ws, {});
        assert.equal(hasDotDeskSegment(defaultSandboxRoot), false);
        rmSync(join(root, ".mgb-sandboxes"), RM_OPTS);
      } finally {
        for (const dir of sandboxes) {
          teardownSandboxDir(dir);
          assert.equal(existsSync(dir), false, "sandbox teardown must remove directory cleanly");
        }
        db.close();
        // Also proves .desk/blobs/* files are writable (no 0o444 EPERM on rmSync on Windows).
        rmSync(root, RM_OPTS);
        assert.equal(existsSync(root), false, "workspace & .desk/blobs must rmSync cleanly");
      }
    },
  );
}

async function verifySandboxedRunProjectScriptIsolation() {
  const rng = makeRng(0x11aa22bb);
  const root = mkdtempSync(join(tmpdir(), "mgb-pbt-i1-exec-"));
  const sandboxParent = join(root, "sandboxes");
  const ws = join(root, "workspace");
  mkdirSync(ws, { recursive: true });
  try {
    writeFileSync(join(ws, "data.txt"), "origin-data\n", "utf8");
    writeFileSync(join(ws, "dropme.txt"), "keep-in-main\n", "utf8");
    const baseline = scanWorkspaceManifest(ws);
    const baselineHash = computeManifestTreeSha256(baseline);

    for (let i = 0; i < 8; i += 1) {
      const snapId = `exec-snap-${i}-${Math.floor(rng() * 10_000)}`;
      const { sandboxDir } = materializeCowSandbox({
        workspacePath: ws,
        snapshotId: snapId,
        baseManifest: baseline,
        env: { DESK_SANDBOX_ROOT: sandboxParent },
      });
      try {
        const res = await runProjectScript({
          rootDir: ws,
          executionRootDir: sandboxDir,
          command: `node -e "const fs=require('fs');fs.writeFileSync('data.txt','mut-${i}',{flag:'w'});fs.writeFileSync('added-${i}.txt','ok');fs.unlinkSync('dropme.txt');"`,
          timeoutMs: 5_000,
        });
        assert.equal(res.ok, true, `sandboxed script must succeed: ${res.stderr}`);
        assert.equal(readFileSync(join(sandboxDir, "data.txt"), "utf8"), `mut-${i}`);
        assert.equal(existsSync(join(sandboxDir, "dropme.txt")), false);

        // .desk remains blocked inside sandbox execution
        const blocked = await runProjectScript({
          rootDir: ws,
          executionRootDir: sandboxDir,
          command: 'node -e "console.log(1)" ".desk/blobs/abc"',
          timeoutMs: 3_000,
        });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.code, "desk_meta_forbidden");

        // Real workspace and blobs remain byte-identical
        assert.equal(computeManifestTreeSha256(scanWorkspaceManifest(ws)), baselineHash);
        assert.equal(readFileSync(join(ws, "data.txt"), "utf8"), "origin-data\n");
        assert.equal(readFileSync(join(ws, "dropme.txt"), "utf8"), "keep-in-main\n");
        assertBlobsIntactAndWritable(join(ws, ".desk", "blobs"));
      } finally {
        teardownSandboxDir(sandboxDir);
      }
    }
  } finally {
    rmSync(root, RM_OPTS);
  }
}

function verifyCacheVenvJunctionAndCasAntiPoisoning() {
  // 1. hashFileCached cache hit + size/content/mtimeMs invalidation
  runProperty(
    "i1-hash-file-cached-invalidation",
    16,
    (rng, idx) => ({
      idx,
      v1: `payload-a-${idx}-${Math.floor(rng() * 9000 + 1000)}`,
      v2SameLen: `payload-b-${idx}-${Math.floor(rng() * 9000 + 1000)}`,
      v3DiffLen: `payload-longer-${idx}-${Math.floor(rng() * 99_999)}`,
    }),
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-pbt-hash-${s.idx}-`));
      try {
        const filePath = join(dir, "sample.txt");
        writeFileSync(filePath, s.v1, "utf8");
        const st1 = statSync(filePath);
        const expected1 = sha256Text(s.v1);
        assert.equal(hashFileCached(filePath), expected1);
        assert.equal(hashFileCached(filePath, st1.size, st1.mtimeMs), expected1);

        // Overwrite with same-length text and verify explicit (size, mtimeMs) still hits cache
        const sameLenText =
          s.v2SameLen.length === s.v1.length
            ? s.v2SameLen
            : s.v2SameLen.padEnd(s.v1.length, "x").slice(0, s.v1.length);
        assert.notEqual(sameLenText, s.v1);
        writeFileSync(filePath, sameLenText, "utf8");
        assert.equal(
          hashFileCached(filePath, st1.size, st1.mtimeMs),
          expected1,
          "unchanged (absPath, size, mtimeMs) must hit cache",
        );
        assert.equal(
          hashFileCached(filePath, st1.size, st1.mtimeMs, { racySafe: true }),
          sha256Text(sameLenText),
          "racySafe lookup must bypass cache within coarse-mtime window",
        );

        // Advance mtimeMs via utimesSync -> immediate invalidation even with identical byte size
        const nextMtime = new Date(st1.mtimeMs + 5_000);
        utimesSync(filePath, nextMtime, nextMtime);
        assert.equal(
          hashFileCached(filePath),
          sha256Text(sameLenText),
          "mtimeMs change must invalidate hashFileCached immediately",
        );

        // Change file size -> immediate invalidation
        writeFileSync(filePath, s.v3DiffLen, "utf8");
        assert.equal(
          hashFileCached(filePath),
          sha256Text(s.v3DiffLen),
          "size/content change must invalidate hashFileCached immediately",
        );
      } finally {
        rmSync(dir, RM_OPTS);
      }
    },
  );

  // 2. Bounded cache eviction (> 4096 keys) empirical proof
  {
    const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-hash-lru-"));
    try {
      const sentinel = join(dir, "sentinel.txt");
      writeFileSync(sentinel, "AAA", "utf8");
      const st = statSync(sentinel);
      const hashA = sha256Text("AAA");
      const hashB = sha256Text("BBB");
      assert.equal(hashFileCached(sentinel, st.size, st.mtimeMs), hashA);

      // Mutate disk to same-size "BBB" while keeping stale (st.size, st.mtimeMs)
      writeFileSync(sentinel, "BBB", "utf8");
      assert.equal(
        hashFileCached(sentinel, st.size, st.mtimeMs),
        hashA,
        "pre-eviction lookup with matching (size, mtimeMs) must return cached digest",
      );

      // Populate 4120 distinct real keys to exceed HASH_CACHE_MAX_ENTRIES (4096)
      const filler = join(dir, "filler.txt");
      writeFileSync(filler, "Z", "utf8");
      const fStat = statSync(filler);
      for (let i = 0; i < 4120; i += 1) {
        const subDir = join(dir, `b${Math.floor(i / 256)}`);
        if (i % 256 === 0) mkdirSync(subDir, { recursive: true });
        const f = join(subDir, `k${i}.txt`);
        writeFileSync(f, "Z", "utf8");
        hashFileCached(f, fStat.size, fStat.mtimeMs);
      }

      // Now sentinel MUST have been evicted -> re-reads disk and returns hashB!
      assert.equal(
        hashFileCached(sentinel, st.size, st.mtimeMs),
        hashB,
        "hashFileCached must evict entries beyond 4096 cap",
      );
    } finally {
      rmSync(dir, RM_OPTS);
    }
  }

  // 3. .venv exclusion, junction teardown safety, and CAS blob anti-poisoning
  runProperty(
    "i1-venv-junction-teardown-and-cas-antipoisoning",
    16,
    (rng, idx) => ({
      idx,
      secret: `SECRET_DEP_${idx}_${Math.floor(rng() * 100_000)}`,
      appBody: `app-body-${idx}-${Math.floor(rng() * 100_000)}`,
      driftBody: `drift-body-${idx}-${Math.floor(rng() * 100_000)}`,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-dep-${s.idx}-`));
      const sandboxParent = join(root, "sandboxes");
      const ws = join(root, "workspace");
      mkdirSync(join(ws, "src"), { recursive: true });
      mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(ws, ".venv", "lib"), { recursive: true });

      const nmSentinel = join(ws, "node_modules", "pkg", "sentinel.txt");
      const venvSentinel = join(ws, ".venv", "lib", "sentinel.txt");
      writeFileSync(join(ws, "src", "app.txt"), s.appBody, "utf8");
      writeFileSync(nmSentinel, `nm-${s.secret}`, "utf8");
      writeFileSync(venvSentinel, `venv-${s.secret}`, "utf8");

      try {
        const manifest = scanWorkspaceManifest(ws);
        assert.deepEqual(Object.keys(manifest), ["src/app.txt"]);

        const tree = listWorkspaceTree(ws);
        assert.equal(
          tree.some((e) => e.path.includes(".venv") || e.path.includes("node_modules")),
          false,
          ".venv and node_modules must be excluded from listWorkspaceTree",
        );

        const grepRes = grepWorkspaceFiles(ws, { pattern: s.secret });
        assert.equal(grepRes.ok, true);
        assert.equal(
          grepRes.matches.length,
          0,
          ".venv and node_modules must be excluded from grepWorkspaceFiles",
        );

        const mat = materializeCowSandbox({
          workspacePath: ws,
          snapshotId: `dep-snap-${s.idx}`,
          baseManifest: manifest,
          env: { DESK_SANDBOX_ROOT: sandboxParent },
        });
        assert.equal(hasDotDeskSegment(mat.sandboxDir), false);
        assert.deepEqual([...mat.linkedDeps, ...mat.skippedDeps].sort(), [".venv", "node_modules"]);

        teardownSandboxDir(mat.sandboxDir);
        assert.equal(existsSync(mat.sandboxDir), false);
        assert.equal(
          readFileSync(nmSentinel, "utf8"),
          `nm-${s.secret}`,
          "teardownSandboxDir must preserve real node_modules sentinel",
        );
        assert.equal(
          readFileSync(venvSentinel, "utf8"),
          `venv-${s.secret}`,
          "teardownSandboxDir must preserve real .venv sentinel",
        );

        // CAS blob anti-poisoning: storeWorkspaceBlob refuses mismatched bytes
        const blobsDir = join(ws, ".desk", "blobs");
        const driftAbs = join(ws, "src", "drift.txt");
        writeFileSync(driftAbs, s.driftBody, "utf8");
        const wrongSha = sha256Text(`mismatch-${s.driftBody}`);
        const realSha = sha256Text(s.driftBody);

        assert.equal(
          storeWorkspaceBlob(blobsDir, driftAbs, wrongSha),
          false,
          "storeWorkspaceBlob must refuse mismatched content",
        );
        assert.equal(
          existsSync(join(blobsDir, wrongSha)),
          false,
          "mismatched bytes must never be written into .desk/blobs",
        );
        assert.equal(storeWorkspaceBlob(blobsDir, driftAbs, realSha), true);
        assert.equal(readFileSync(join(blobsDir, realSha), "utf8"), s.driftBody);

        // materializeCowSandbox refuses missing/drifted baseline blob without poisoning
        const driftedManifest = {
          "src/drift.txt": makeManifestEntry(`unpersisted-${s.driftBody}`),
        };
        assert.throws(
          () =>
            materializeCowSandbox({
              workspacePath: ws,
              snapshotId: `drift-snap-${s.idx}`,
              baseManifest: driftedManifest,
              env: { DESK_SANDBOX_ROOT: sandboxParent },
            }),
          /Missing or drifted baseline blob/,
        );
      } finally {
        rmSync(root, RM_OPTS);
      }
    },
  );
}

function verifyDisjointMergeWalAndCrashRecovery() {
  // 1. Exact iff verification of SnapshotMergePolicy.evaluateDisjointMerge
  const universe = [
    "a.txt",
    "b.txt",
    "c.txt",
    "d.txt",
    "dir/e.txt",
    "dir/f.txt",
    "dir/g.txt",
    "h.txt",
  ];
  runProperty(
    "i3-disjoint-merge-policy-exact-iff",
    48,
    (rng, idx) => {
      const branchCount = 2 + Math.floor(rng() * 3); // 2..4 branches
      const forceClean = idx % 3 === 0;
      const baseManifest = {};
      for (const rel of universe) {
        if (rng() > 0.2) {
          baseManifest[rel] = makeManifestEntry(`base-${idx}-${rel}`);
        }
      }
      const liveManifest = { ...baseManifest };
      const driftedPaths = [];
      for (const rel of universe) {
        const shouldDrift = forceClean ? false : rng() < 0.18;
        if (shouldDrift) {
          driftedPaths.push(rel);
          if (liveManifest[rel] && rng() < 0.35) {
            delete liveManifest[rel];
          } else {
            liveManifest[rel] = makeManifestEntry(`live-drift-${idx}-${rel}`);
          }
        }
      }

      const branches = [];
      const claimedCleanWrites = new Set();
      const claimedCleanReads = new Set();

      for (let b = 0; b < branchCount; b += 1) {
        const headManifest = { ...baseManifest };
        const readSet = {};
        const writeTargets = forceClean
          ? universe.filter((rel) => {
              if (claimedCleanWrites.has(rel) || claimedCleanReads.has(rel)) return false;
              if (rng() < 0.25) {
                claimedCleanWrites.add(rel);
                return true;
              }
              return false;
            })
          : universe.filter(() => rng() < 0.28);

        for (const rel of writeTargets) {
          if (headManifest[rel] && rng() < 0.3) {
            delete headManifest[rel];
          } else {
            headManifest[rel] = makeManifestEntry(`branch-${b}-${idx}-${rel}`);
          }
        }

        const readTargets = forceClean
          ? universe.filter((rel) => {
              if (claimedCleanWrites.has(rel) && !writeTargets.includes(rel)) return false;
              if (rng() < 0.25) {
                claimedCleanReads.add(rel);
                return true;
              }
              return false;
            })
          : universe.filter(() => rng() < 0.28);

        for (const rel of readTargets) {
          readSet[rel] = baseManifest[rel]?.sha256 ?? "absent";
        }
        branches.push({
          snapshotId: `snap-${b}`,
          headManifest,
          readSet,
        });
      }
      return { idx, baseManifest, liveManifest, branches };
    },
    (s) => {
      // Independent mathematical ground truth over (R_i, W_i, liveDrift)
      const writersByPath = new Map();
      const readersByPath = new Map();
      for (let b = 0; b < s.branches.length; b += 1) {
        const br = s.branches[b];
        const wSet = SnapshotMergePolicy.diffManifests(s.baseManifest, br.headManifest);
        for (const change of wSet) {
          if (!writersByPath.has(change.path)) writersByPath.set(change.path, new Set());
          writersByPath.get(change.path).add(b);
        }
        for (const rPath of Object.keys(br.readSet)) {
          if (!readersByPath.has(rPath)) readersByPath.set(rPath, new Set());
          readersByPath.get(rPath).add(b);
        }
      }

      const ww = new Set();
      const rw = new Set();
      const drift = new Set();
      const touched = new Set([...writersByPath.keys(), ...readersByPath.keys()]);
      for (const rel of touched) {
        const writers = writersByPath.get(rel) ?? new Set();
        const readers = readersByPath.get(rel) ?? new Set();
        if (writers.size > 1) ww.add(rel);
        for (const rIdx of readers) {
          for (const wIdx of writers) {
            if (rIdx !== wIdx) rw.add(rel);
          }
        }
        if (s.liveManifest[rel]?.sha256 !== s.baseManifest[rel]?.sha256) {
          drift.add(rel);
        }
      }

      const expectedClean = ww.size === 0 && rw.size === 0 && drift.size === 0;
      const res = SnapshotMergePolicy.evaluateDisjointMerge({
        baseManifest: s.baseManifest,
        liveManifest: s.liveManifest,
        branches: s.branches,
      });

      assert.equal(res.conflictFree, expectedClean, "evaluateDisjointMerge iff violation");

      const expectedAllowRwClean = ww.size === 0 && drift.size === 0;
      const resAllowRw = SnapshotMergePolicy.evaluateDisjointMerge({
        baseManifest: s.baseManifest,
        liveManifest: s.liveManifest,
        branches: s.branches,
        allowReadWriteOverlap: true,
      });
      assert.equal(
        resAllowRw.conflictFree,
        expectedAllowRwClean,
        "evaluateDisjointMerge(allowReadWriteOverlap=true) iff violation",
      );
      if (!expectedAllowRwClean) {
        const expectedStrictPaths = [...new Set([...ww, ...drift])].sort();
        assert.deepEqual(resAllowRw.conflictingPaths, expectedStrictPaths);
        assert.equal(
          resAllowRw.reason,
          ww.size > 0 ? "write_write_conflict" : "live_workspace_drift",
        );
      } else {
        for (const br of s.branches) {
          for (const ch of SnapshotMergePolicy.diffManifests(s.baseManifest, br.headManifest)) {
            if (ch.change === "deleted") {
              assert.equal(Object.hasOwn(resAllowRw.mergedManifest, ch.path), false);
            } else {
              assert.equal(resAllowRw.mergedManifest[ch.path]?.sha256, ch.afterHash);
            }
          }
        }
      }

      if (!expectedClean) {
        const expectedPaths = [...new Set([...ww, ...rw, ...drift])].sort();
        assert.deepEqual(res.conflictingPaths, expectedPaths);
        const expectedPrimary =
          ww.size > 0
            ? "write_write_conflict"
            : rw.size > 0
              ? "read_write_conflict"
              : "live_workspace_drift";
        assert.equal(res.reason, expectedPrimary);
      } else {
        assert.equal(
          SnapshotMergePolicy.computeTreeSha256(res.mergedManifest),
          computeManifestTreeSha256(res.mergedManifest),
        );
        // Unrelated live files must be preserved untouched
        for (const [rel, entry] of Object.entries(s.liveManifest)) {
          if (!writersByPath.has(rel)) {
            assert.deepEqual(res.mergedManifest[rel], entry);
          }
        }
        // Every branch write must appear in mergedManifest
        for (const br of s.branches) {
          for (const ch of SnapshotMergePolicy.diffManifests(s.baseManifest, br.headManifest)) {
            if (ch.change === "deleted") {
              assert.equal(Object.hasOwn(res.mergedManifest, ch.path), false);
            } else {
              assert.equal(res.mergedManifest[ch.path]?.sha256, ch.afterHash);
            }
          }
        }
      }
    },
  );

  // 1b. extractReadSetForThreads excludes grep_project_files / find / list discovery hits
  runProperty(
    "i3-extract-read-set-excludes-discovery-tools",
    20,
    (rng, idx) => {
      const fileCount = 4 + Math.floor(rng() * 4); // 4..7 files
      const readMask = Array.from({ length: fileCount }, () => rng() < 0.45);
      return { idx, fileCount, readMask };
    },
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-rset-${s.idx}-`));
      const ws = join(root, "ws");
      mkdirSync(join(ws, "src"), { recursive: true });
      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db, root);
      try {
        const relPaths = [];
        for (let i = 0; i < s.fileCount; i += 1) {
          const rel = `src/f_${i}.txt`;
          relPaths.push(rel);
          writeFileSync(join(ws, "src", `f_${i}.txt`), `ANCHOR_${s.idx}_${i}\n`, "utf8");
        }
        const baseManifest = scanWorkspaceManifest(ws);
        const topic = store.createTopic({ title: `ReadSet-${s.idx}`, workspacePath: ws });
        const worker = store.createWorkerSession({ topicId: topic.id, name: `W-${s.idx}` });
        const started = store.startRun({
          threadId: worker.id,
          submissionId: `sub-rset-${s.idx}`,
          userText: "discover and read subset",
          ownerKind: "system",
        });

        const executions = [
          {
            seq: 1,
            toolCallId: "tc_grep",
            toolName: "grep_project_files",
            args: { pattern: `ANCHOR_${s.idx}` },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({
              ok: true,
              matches: relPaths.map((p) => ({ path: p, line: 1, text: "hit" })),
              truncated: false,
            }),
          },
          {
            seq: 2,
            toolCallId: "tc_find",
            toolName: "find_project_files",
            args: { pattern: "f_" },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({ ok: true, files: relPaths }),
          },
          {
            seq: 3,
            toolCallId: "tc_list",
            toolName: "list_project_files",
            args: {},
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({ ok: true, entries: relPaths }),
          },
        ];

        const expectedReadSet = {};
        let seq = 4;
        for (let i = 0; i < relPaths.length; i += 1) {
          const rel = relPaths[i];
          if (!s.readMask[i]) continue;
          expectedReadSet[rel] = baseManifest[rel].sha256;
          executions.push({
            seq,
            toolCallId: `tc_read_${i}`,
            toolName: "read_project_file",
            args: { path: rel },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({ ok: true, path: rel, content: "ok" }),
          });
          seq += 1;
        }
        // Failed read must never enter SnapshotReadSet
        executions.push({
          seq,
          toolCallId: "tc_failed_read",
          toolName: "read_project_file",
          args: { path: relPaths[0] },
          ok: false,
          durationMs: 1,
          rawOutput: JSON.stringify({ ok: false, error: "denied" }),
        });

        store.receipts.recordTurnExecutions({
          threadId: worker.id,
          runId: started.runId,
          workspacePath: ws,
          executionRootDir: ws,
          executions,
        });

        const actualReadSet = store.receipts.extractReadSetForThreads({
          workspacePath: ws,
          threadIds: [worker.id],
          baseManifest,
        });
        assert.deepEqual(actualReadSet, expectedReadSet);
      } finally {
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );

  // 2. WAL atomic multi-branch promotion + simulated mid-promotion crash recovery
  runProperty(
    "i3-wal-atomic-promotion-and-crash-recovery",
    16,
    (rng, idx) => ({
      idx,
      tok: `wal-${idx}-${Math.floor(rng() * 100_000)}`,
      deleteOld: rng() > 0.3,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-wal-${s.idx}-`));
      const sandboxParent = join(root, "sandboxes");
      const ws = join(root, "workspace");
      mkdirSync(join(ws, "src"), { recursive: true });
      writeFileSync(join(ws, "src", "a.txt"), `base-a-${s.tok}`, "utf8");
      writeFileSync(join(ws, "src", "b.txt"), `base-b-${s.tok}`, "utf8");
      writeFileSync(join(ws, "src", "obsolete.txt"), `old-${s.tok}`, "utf8");

      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db);
      const sandboxes = [];
      try {
        const topic = store.createTopic({ title: `WAL-${s.idx}`, workspacePath: ws });
        const baseManifest = scanWorkspaceManifest(ws);
        const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
          topicId: topic.id,
          baseManifest,
        });

        const baseMem = upsertAgentMemoryItem(db, {
          summary: `Base exp ${s.tok}`,
          detail: "Initial experience",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
        });
        assert.equal(baseMem.ok, true);

        // Fork disjoint branches A and B
        const idA = randomUUID();
        const idB = randomUUID();
        const matA = materializeCowSandbox({
          workspacePath: ws,
          snapshotId: idA,
          baseManifest,
          env: { DESK_SANDBOX_ROOT: sandboxParent },
        });
        const matB = materializeCowSandbox({
          workspacePath: ws,
          snapshotId: idB,
          baseManifest,
          env: { DESK_SANDBOX_ROOT: sandboxParent },
        });
        sandboxes.push(matA.sandboxDir, matB.sandboxDir);

        const snapA = SnapshotStore.forkSnapshot(db, {
          id: idA,
          topicId: topic.id,
          parentSnapshotId: rootSnap.id,
          branchKey: "branch-a",
          sandboxMode: "cow_isolated",
          sandboxRelDir: matA.sandboxDir,
          baseManifest,
        });
        const snapB = SnapshotStore.forkSnapshot(db, {
          id: idB,
          topicId: topic.id,
          parentSnapshotId: rootSnap.id,
          branchKey: "branch-b",
          sandboxMode: "cow_isolated",
          sandboxRelDir: matB.sandboxDir,
          baseManifest,
        });

        writeFileSync(join(matA.sandboxDir, "src", "a.txt"), `promoted-a-${s.tok}`, "utf8");
        mkdirSync(join(matA.sandboxDir, "extra"), { recursive: true });
        writeFileSync(join(matA.sandboxDir, "extra", "new-a.txt"), `new-a-${s.tok}`, "utf8");

        writeFileSync(join(matB.sandboxDir, "src", "b.txt"), `promoted-b-${s.tok}`, "utf8");
        if (s.deleteOld) rmSync(join(matB.sandboxDir, "src", "obsolete.txt"), { force: true });

        const memA = upsertAgentMemoryItem(db, {
          summary: `Branch A finding ${s.tok}`,
          detail: "A detail",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
          snapshotId: snapA.id,
        });
        const memB = upsertAgentMemoryItem(db, {
          summary: `Branch B supersedes ${s.tok}`,
          detail: "B detail",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
          supersedesId: baseMem.item.id,
          snapshotId: snapB.id,
        });
        assert.equal(memA.ok, true);
        assert.equal(memB.ok, true);

        const headA = scanWorkspaceManifest(matA.sandboxDir);
        const headB = scanWorkspaceManifest(matB.sandboxDir);
        const merge = SnapshotMergePolicy.evaluateDisjointMerge({
          baseManifest,
          liveManifest: scanWorkspaceManifest(ws),
          branches: [
            {
              snapshotId: snapA.id,
              headManifest: headA,
              readSet: { "src/a.txt": baseManifest["src/a.txt"].sha256 },
            },
            {
              snapshotId: snapB.id,
              headManifest: headB,
              readSet: { "src/b.txt": baseManifest["src/b.txt"].sha256 },
            },
          ],
        });
        assert.equal(merge.conflictFree, true);

        const promo = store.promoteSnapshotWithWal({
          snapshotIds: [snapA.id, snapB.id],
          topicId: topic.id,
          workspacePath: ws,
          targetTree: merge.mergedManifest,
          checkpoint: { intentSummary: `Promote A+B ${s.tok}` },
        });
        assert.equal(promo.ok, true);
        assert.equal(readFileSync(join(ws, "src", "a.txt"), "utf8"), `promoted-a-${s.tok}`);
        assert.equal(readFileSync(join(ws, "src", "b.txt"), "utf8"), `promoted-b-${s.tok}`);
        assert.equal(readFileSync(join(ws, "extra", "new-a.txt"), "utf8"), `new-a-${s.tok}`);
        assert.equal(existsSync(join(ws, "src", "obsolete.txt")), !s.deleteOld);
        assert.deepEqual(listStageDirs(ws), [], "zero orphan stage dirs after WAL promotion");

        assert.equal(SnapshotStore.getById(db, snapA.id)?.status, "promoted");
        assert.equal(SnapshotStore.getById(db, snapB.id)?.status, "promoted");
        assert.equal(getMemoryItemById(db, memA.item.id)?.status, "active");
        assert.equal(getMemoryItemById(db, memA.item.id)?.snapshotId, null);
        assert.equal(getMemoryItemById(db, memA.item.id)?.checkpointId, promo.checkpoint.id);
        assert.equal(getMemoryItemById(db, memB.item.id)?.status, "active");
        assert.equal(getMemoryItemById(db, baseMem.item.id)?.status, "superseded");
        assert.equal(getMemoryItemById(db, baseMem.item.id)?.supersededBy, memB.item.id);

        // Simulated mid-promotion crash: stage files + persist rewind_journal, skip applyStagedTreeFs
        const postManifest = scanWorkspaceManifest(ws);
        const idC = randomUUID();
        const matC = materializeCowSandbox({
          workspacePath: ws,
          snapshotId: idC,
          baseManifest: postManifest,
          env: { DESK_SANDBOX_ROOT: sandboxParent },
        });
        sandboxes.push(matC.sandboxDir);
        writeFileSync(join(matC.sandboxDir, "src", "a.txt"), `crash-recovered-${s.tok}`, "utf8");
        writeFileSync(join(matC.sandboxDir, "src", "c-new.txt"), `c-new-${s.tok}`, "utf8");
        rmSync(join(matC.sandboxDir, "extra", "new-a.txt"), { force: true });

        const targetC = scanWorkspaceManifest(matC.sandboxDir);
        const staged = prepareManifestTreeStage({
          workspacePath: ws,
          targetTree: targetC,
          currentManifest: postManifest,
          sourceSandboxDirs: [matC.sandboxDir],
        });
        assert.equal(staged.ok, true);
        assert.equal(
          listStageDirs(ws).length,
          1,
          "staged .rewind_stage_<uuid> must exist pre-crash",
        );

        const preparedCp = prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          blobSourceDir: ws,
          baselineManifest: postManifest,
          currentManifest: targetC,
          kind: "task_complete",
          intentSummary: `Crash recovery promotion ${s.tok}`,
        });
        commitPreparedCheckpoint(db, preparedCp);
        recordRewindJournal(db, {
          id: `journal-crash-${s.idx}`,
          topicId: topic.id,
          checkpointId: preparedCp.id,
          stageDir: staged.plan.stageDir,
          payload: {
            stagedWrites: staged.plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
            })),
            toDelete: staged.plan.toDelete,
          },
        });

        // Pre-recovery: workspace still holds pre-crash content
        assert.equal(readFileSync(join(ws, "src", "a.txt"), "utf8"), `promoted-a-${s.tok}`);
        assert.equal(existsSync(join(ws, "src", "c-new.txt")), false);

        // Crash recovery replay via rollForwardRewindJournals
        assert.equal(rollForwardRewindJournals(db), 1);
        assert.equal(rollForwardRewindJournals(db), 0);
        assert.equal(readFileSync(join(ws, "src", "a.txt"), "utf8"), `crash-recovered-${s.tok}`);
        assert.equal(readFileSync(join(ws, "src", "c-new.txt"), "utf8"), `c-new-${s.tok}`);
        assert.equal(existsSync(join(ws, "extra", "new-a.txt")), false);
        assert.deepEqual(
          listStageDirs(ws),
          [],
          "rollForwardRewindJournals must leave 0 orphan stage directories",
        );
      } finally {
        for (const dir of sandboxes) teardownSandboxDir(dir);
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

function verifyMonotonicAttenuationAndCascadingDrop() {
  // 1. Depth <= 2, monotonic pack subset attenuation, and readonly_shared write blocking
  runProperty(
    "i4-monotonic-attenuation-and-readonly-blocking",
    48,
    (rng, idx) => ({
      idx,
      parentDepth: idx % 4, // 0..3
      childDepth: Math.floor(rng() * 4), // 0..3
      parentPacks: pickRandomSubset(rng, [...CAPABILITY_PACK_IDS]),
      requestedPacks: rng() < 0.2 ? undefined : pickRandomSubset(rng, [...CAPABILITY_PACK_IDS]),
      sandboxMode: rng() < 0.5 ? "readonly_shared" : "cow_isolated",
      evalDepth: idx % 3, // 0, 1, 2
    }),
    (s) => {
      const capCheck = SnapshotMergePolicy.validateChildCapabilities({
        parentDepth: s.parentDepth,
        childDepth: s.childDepth,
        parentPacks: s.parentPacks,
        requestedPacks: s.requestedPacks,
      });

      const depthValid =
        s.parentDepth >= 0 &&
        s.parentDepth <= MAX_CALLER_DEPTH &&
        s.childDepth > s.parentDepth &&
        s.childDepth <= MAX_CALLER_DEPTH;
      const parentSet = new Set(s.parentPacks);
      const packsValid =
        s.requestedPacks === undefined || s.requestedPacks.every((p) => parentSet.has(p));

      if (!depthValid) {
        assert.equal(capCheck.ok, false);
        assert.equal(capCheck.code, "depth_limit_exceeded");
      } else if (!packsValid) {
        assert.equal(capCheck.ok, false);
        assert.equal(capCheck.code, "capability_pack_escalation");
      } else {
        assert.equal(capCheck.ok, true);
        for (const p of capCheck.allowedPacks) {
          assert.equal(parentSet.has(p), true);
        }
      }

      // Enforce depth, allowedPacks, and readonly_shared across capabilities, tools, and ToolGate
      const topicId = `topic-i4-${s.idx}`;
      const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);
      const allowedPackList = s.parentPacks;
      const allowedPackSet = new Set(allowedPackList);
      const opts = {
        callerDepth: s.evalDepth,
        allowedPacks: allowedPackList,
        sandboxMode: s.sandboxMode,
      };

      const resolvedTools = registry.resolveAllowedWorkerTools(topicId, opts);
      const boundTools = bindWorkerToolsForTopic(topicId, registry, {}, opts);
      const boundNames = boundTools.map((t) => t.name);
      assert.deepEqual(
        boundNames,
        [...boundNames].sort(),
        "Position-0 worker tools must remain alphabetically sorted",
      );
      assert.deepEqual(new Set(boundNames), new Set(resolvedTools));

      const gate = createToolGate({
        runId: `run-i4-${s.idx}`,
        threadId: `worker-i4-${s.idx}`,
        sessionKind: "coworker",
        actorTopicId: topicId,
        capabilityRegistry: registry,
        sandboxMode: s.sandboxMode,
        callerDepth: s.evalDepth,
        allowedPacks: allowedPackList,
      });

      for (const toolId of WORKER_TOOL_IDS) {
        const meta = TOOL_CATALOG[toolId];
        const depthOk = isToolAllowedAtDepth(toolId, s.evalDepth);
        const packOk = meta.capabilityPack === undefined || allowedPackSet.has(meta.capabilityPack);
        const writeBlocked = s.sandboxMode === "readonly_shared" && meta.risk === "write";
        const expectedAllowed = depthOk && packOk && !writeBlocked;

        assert.equal(
          boundNames.includes(toolId),
          expectedAllowed,
          `tool ${toolId} advertising mismatch at depth=${s.evalDepth} mode=${s.sandboxMode}`,
        );

        const policyRes = RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          toolName: toolId,
          args: { topicId },
          actorTopicId: topicId,
          capabilityRegistry: registry,
          sandboxMode: s.sandboxMode,
          callerDepth: s.evalDepth,
          allowedPacks: allowedPackList,
        });
        assert.equal(policyRes.allowed, expectedAllowed);
        if (!packOk) {
          assert.equal(policyRes.code, "capability_not_mounted");
        } else if (!depthOk) {
          assert.equal(policyRes.code, "caller_depth_forbidden");
        } else if (writeBlocked) {
          assert.equal(policyRes.code, "readonly_sandbox_write_forbidden");
        }

        const gateRes = gate.evaluate(toolId, toolRisk(toolId), { topicId });
        assert.equal(gateRes.allowed, expectedAllowed);
      }

      // Specifically prove depth=2 excludes all tools with maxCallerDepth < 2
      if (s.evalDepth === 2) {
        for (const toolId of WORKER_TOOL_IDS) {
          const maxD = TOOL_CATALOG[toolId].maxCallerDepth;
          if (maxD !== undefined && maxD < 2) {
            assert.equal(boundNames.includes(toolId), false);
          }
        }
      }
    },
  );

  // 2. Cascading drop of random snapshot subtree + staged memories + thread bindings in 1 tx
  runProperty(
    "i4-cascading-drop-subtree-atomic-tx",
    16,
    (rng, idx) => {
      const nodeCount = 5 + Math.floor(rng() * 6); // 5..10 non-root nodes
      const parentIndices = [];
      for (let i = 0; i < nodeCount; i += 1) {
        // Parent is either -1 (root) or an earlier node 0..i-1
        const parentIdx = i === 0 ? -1 : Math.floor(rng() * (i + 1)) - 1;
        parentIndices.push(parentIdx);
      }
      const dropIdx = Math.floor(rng() * nodeCount);
      return { idx, parentIndices, dropIdx };
    },
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-drop-${s.idx}-`));
      const sandboxParent = join(root, "sandboxes");
      const ws = join(root, "workspace");
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, "seed.txt"), `seed-${s.idx}`, "utf8");

      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db);
      const createdSandboxes = [];
      try {
        const topic = store.createTopic({ title: `Drop-${s.idx}`, workspacePath: ws });
        const baseManifest = scanWorkspaceManifest(ws);
        const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
          topicId: topic.id,
          baseManifest,
        });

        const nodes = [];
        for (let i = 0; i < s.parentIndices.length; i += 1) {
          const pIdx = s.parentIndices[i];
          const parentId = pIdx === -1 ? rootSnap.id : nodes[pIdx].snap.id;
          const snapId = randomUUID();
          const isCow = i % 2 === 0;
          let sandboxDir = null;
          if (isCow) {
            sandboxDir = materializeCowSandbox({
              workspacePath: ws,
              snapshotId: snapId,
              baseManifest,
              env: { DESK_SANDBOX_ROOT: sandboxParent },
            }).sandboxDir;
            createdSandboxes.push(sandboxDir);
          }
          const snap = SnapshotStore.forkSnapshot(db, {
            id: snapId,
            topicId: topic.id,
            parentSnapshotId: parentId,
            branchKey: `node-${i}`,
            sandboxMode: isCow ? "cow_isolated" : "readonly_shared",
            sandboxRelDir: sandboxDir,
            baseManifest,
          });
          const mem1 = upsertAgentMemoryItem(db, {
            summary: `Node ${i} mem A`,
            detail: `detail-${i}-a`,
            scope: "topic",
            topicId: topic.id,
            actorRole: "coworker",
            actorTopicId: topic.id,
            snapshotId: snap.id,
          });
          const mem2 = upsertAgentMemoryItem(db, {
            summary: `Node ${i} mem B`,
            detail: `detail-${i}-b`,
            scope: "topic",
            topicId: topic.id,
            actorRole: "coworker",
            actorTopicId: topic.id,
            snapshotId: snap.id,
          });
          assert.equal(mem1.ok, true);
          assert.equal(mem2.ok, true);
          const worker = store.createWorkerSession({
            topicId: topic.id,
            name: `worker-${i}`,
            depth: 1,
            activeSnapshotId: snap.id,
          });
          nodes.push({ snap, memIds: [mem1.item.id, mem2.item.id], workerId: worker.id });
        }

        const allSnaps = SnapshotStore.listByTopic(db, topic.id, { limit: 200 });
        const targetId = nodes[s.dropIdx].snap.id;
        const expectedDropIds = SnapshotMergePolicy.computeCascadingDropIds(targetId, allSnaps);
        const expectedSet = new Set(expectedDropIds);

        const res = store.dropSnapshotSubtreeInTx(targetId);
        assert.deepEqual([...res.droppedIds].sort(), [...expectedDropIds].sort());
        assert.equal(res.droppedMemories, expectedDropIds.length * 2);

        for (const dir of res.sandboxDirs) {
          teardownSandboxDir(dir);
          assert.equal(existsSync(dir), false);
        }

        for (const node of nodes) {
          const snapNow = SnapshotStore.getById(db, node.snap.id);
          const workerNow = store.getWorkerSession(node.workerId);
          if (expectedSet.has(node.snap.id)) {
            assert.equal(snapNow?.status, "dropped");
            assert.equal(snapNow?.sandboxRelDir, null);
            assert.equal(workerNow?.activeSnapshotId, null);
            for (const mId of node.memIds) {
              const m = getMemoryItemById(db, mId);
              assert.equal(m?.status, "dropped");
              assert.equal(m?.snapshotId, null);
            }
          } else {
            assert.equal(snapNow?.status, "active");
            assert.equal(workerNow?.activeSnapshotId, node.snap.id);
            for (const mId of node.memIds) {
              const m = getMemoryItemById(db, mId);
              assert.equal(m?.status, "staged");
              assert.equal(m?.snapshotId, node.snap.id);
            }
          }
        }
        assert.equal(SnapshotStore.getById(db, rootSnap.id)?.status, "active");
      } finally {
        for (const dir of createdSandboxes) teardownSandboxDir(dir);
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

export default async function verifyFractalSnapshotInvariants() {
  verifyFsBlobAndMemoryIsolationSync();
  await verifySandboxedRunProjectScriptIsolation();
  verifyCacheVenvJunctionAndCasAntiPoisoning();
  verifyDisjointMergeWalAndCrashRecovery();
  verifyMonotonicAttenuationAndCascadingDrop();
}
