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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { runProperty } from "../contracts/pbt-harness.js";
import type { ToolExecutionCapture } from "../contracts/receipt-schemas.js";
import { WORKER_TOOL_IDS } from "../contracts/tool-catalog.js";
import {
  diffManifests,
  type SnapshotRecord,
  type WorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../contracts/workspace-schemas.js";
import {
  commitPreparedCheckpoint,
  prepareCheckpointDiffAssets,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "./checkpoints.js";
import { openDatabase } from "./db.js";
import { DeskStore } from "./desk-store.js";
import {
  createOwnerMemoryItem,
  getMemoryItemById,
  listMemoryItems,
  readMemoryItemForActor,
  recordCommittedExperienceItem,
} from "./memory.js";
import { SnapshotStore } from "./snapshot-store.js";
import {
  computeManifestTreeSha256,
  listWorkspaceTree,
  scanWorkspaceManifest,
} from "./workspace-fs.js";
import { grepWorkspaceFiles } from "./workspace-query.js";
import {
  applyStagedTreeFs,
  materializeCowSandbox,
  prepareManifestTreeStage,
  resolveSandboxRoot,
  storeWorkspaceBlob,
  teardownSandboxDir,
} from "./workspace-stage.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function* shrinkScalarRecord<T extends object>(rawSample: T): Iterable<T> {
  const sample = rawSample as Record<string, unknown>;
  if (typeof sample.branchCount === "number" && sample.branchCount > 2) {
    yield { ...rawSample, branchCount: sample.branchCount - 1 };
  }
  for (const flag of ["deleteTarget", "deleteOld", "deleteObsolete", "nestedAdd"]) {
    if (sample[flag] === true) yield { ...rawSample, [flag]: false };
  }
  if (typeof sample.failSlot === "number" && sample.failSlot > 0) {
    yield { ...rawSample, failSlot: 0 };
  }
}

interface ReadSetSample {
  readonly idx: number;
  readonly fileCount: number;
  readonly readMask: boolean[];
}

function* shrinkReadSetSample(s: ReadSetSample): Iterable<ReadSetSample> {
  if (s.fileCount > 2) {
    yield { ...s, fileCount: s.fileCount - 1, readMask: s.readMask.slice(0, s.fileCount - 1) };
  }
  for (let i = 0; i < s.readMask.length; i += 1) {
    if (s.readMask[i]) {
      const nextMask = [...s.readMask];
      nextMask[i] = false;
      yield { ...s, readMask: nextMask };
    }
  }
}

interface SubtreeSample {
  readonly idx: number;
  readonly parentIndices: number[];
  readonly dropIdx: number;
}

function* shrinkSubtreeSample(s: SubtreeSample): Iterable<SubtreeSample> {
  if (s.parentIndices.length > 2) {
    const nextLen = s.parentIndices.length - 1;
    yield {
      ...s,
      parentIndices: s.parentIndices.slice(0, nextLen),
      dropIdx: Math.min(s.dropIdx, nextLen - 1),
    };
  }
  if (s.dropIdx > 0) {
    yield { ...s, dropIdx: 0 };
  }
}

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function sha256File(absPath: string): string {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function makeManifestEntry(content: string, mtimeMs = 1_700_000_000_000): WorkspaceManifestEntry {
  const buf = Buffer.from(content, "utf8");
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    size: buf.length,
    mtimeMs,
  };
}

function referenceTreeSha256(manifest: Readonly<WorkspaceManifest>): string {
  const hash = createHash("sha256");
  for (const relPath of Object.keys(manifest).sort()) {
    const entry = manifest[relPath];
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.sha256}\0${entry.size}\n`);
  }
  return hash.digest("hex");
}

function mergeDisjointManifestOverlays(
  baseManifest: Readonly<WorkspaceManifest>,
  branchHeads: readonly Readonly<WorkspaceManifest>[],
): WorkspaceManifest {
  const merged: WorkspaceManifest = {};
  for (const [rel, entry] of Object.entries(baseManifest)) {
    merged[rel] = { ...entry };
  }
  for (const head of branchHeads) {
    for (const change of diffManifests(baseManifest, head)) {
      if (change.change === "deleted") {
        delete merged[change.path];
      } else {
        const nextEntry = head[change.path];
        if (nextEntry) merged[change.path] = { ...nextEntry };
      }
    }
  }
  return merged;
}

function computeDescendantSnapshotIds(
  rootId: string,
  allSnapshots: readonly Pick<SnapshotRecord, "id" | "parentSnapshotId">[],
): string[] {
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    if (!cur) continue;
    for (const s of allSnapshots) {
      if (s.parentSnapshotId === cur && !visited.has(s.id)) {
        visited.add(s.id);
        queue.push(s.id);
      }
    }
  }
  return queue;
}

function listStageDirs(workspacePath: string): string[] {
  const deskDir = join(workspacePath, ".desk");
  if (!existsSync(deskDir)) return [];
  return readdirSync(deskDir).filter((name) => name.startsWith(".rewind_stage_"));
}

function assertBlobsIntactAndWritable(blobsDir: string): void {
  assert.equal(existsSync(blobsDir), true, "blobs directory must exist");
  const blobNames = readdirSync(blobsDir);
  assert(blobNames.length > 0, "at least one CAS blob must be persisted");
  for (const name of blobNames) {
    const abs = join(blobsDir, name);
    assert.equal(sha256File(abs), name, `CAS blob ${name} must match its own SHA-256`);
  }
}

function hasDotDeskSegment(absPath: string): boolean {
  return absPath.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".desk");
}

describe("CAS+CoW workspace staging, WAL promotion & crash-recovery property-based verification", () => {
  it("i1-cow-fs-blob-and-memory-isolation", async () => {
    await runProperty(
      "i1-cow-fs-blob-and-memory-isolation",
      IS_FORMAL_FULL ? 16 : 2,
      (rng, idx) => {
        const sampledBranches = 2 + Math.floor(rng() * 3);
        return {
          idx,
          branchCount: IS_FORMAL_FULL ? sampledBranches : 2,
          seedToken: `seed-${idx}-${Math.floor(rng() * 100_000)}`,
          deleteTarget: rng() > 0.35,
          extraSubdir: `nested_${idx % 4}`,
        };
      },
      (s) => {
        const root = mkdtempSync(join(tmpdir(), `mgb-pbt-i1-${s.idx}-`));
        const sandboxParent = join(root, "sandboxes");
        const ws = join(root, "workspace");
        mkdirSync(ws, { recursive: true });
        mkdirSync(join(ws, "src"), { recursive: true });

        const seedFiles: Record<string, string> = {
          "src/alpha.txt": `alpha-${s.seedToken}\nline-2\n`,
          "src/beta.txt": `beta-${s.seedToken}\n`,
          "src/gamma.txt": `gamma-${s.seedToken}\n`,
        };
        for (const [rel, body] of Object.entries(seedFiles)) {
          writeFileSync(join(ws, rel), body, "utf8");
        }

        const db = openDatabase(IS_FORMAL_FULL ? join(root, "desk.sqlite") : ":memory:");
        const store = new DeskStore(db);
        const sandboxes: string[] = [];
        try {
          const topic = store.createTopic({ title: `Isolation-${s.idx}`, workspacePath: ws });
          const baseline = scanWorkspaceManifest(ws);
          const baselineTreeHash = computeManifestTreeSha256(baseline);
          assert.equal(
            referenceTreeSha256(baseline),
            baselineTreeHash,
            "workspace tree SHA-256 must match canonical manifest hash specification",
          );

          const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
            topicId: topic.id,
            baseManifest: baseline,
          });

          const mainMemRes = recordCommittedExperienceItem(db, {
            topicId: topic.id,
            summary: `Mainline rule ${s.seedToken}`,
            detail: `Baseline mainline memory detail ${s.seedToken}`,
            keywords: `baseline ${s.seedToken}`,
          });
          assert.equal(mainMemRes.ok, true);
          if (!mainMemRes.ok) throw new Error("expected mainMemRes.ok");
          const mainMem = mainMemRes.item;

          const branches: Array<{ snap: SnapshotRecord; sandboxDir: string }> = [];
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

            if (IS_FORMAL_FULL || s.idx === 0) {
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
            } else {
              writeFileSync(
                join(mat.sandboxDir, "src/alpha.txt"),
                `overwritten-b${b}-${s.seedToken}`,
                "utf8",
              );
              writeFileSync(
                join(mat.sandboxDir, "src/beta.txt"),
                `${readFileSync(join(mat.sandboxDir, "src/beta.txt"), "utf8")}appended-b${b}\n`,
                "utf8",
              );
              mkdirSync(join(mat.sandboxDir, s.extraSubdir), { recursive: true });
              writeFileSync(
                join(mat.sandboxDir, s.extraSubdir, `created-${b}.txt`),
                `new-b${b}`,
                "utf8",
              );
              if (s.deleteTarget) {
                rmSync(join(mat.sandboxDir, "src/gamma.txt"), { force: true });
              }
            }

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

          const b0 = branches[0]?.snap;
          const b1 = branches[1]?.snap;
          assert(b0 && b1);
          const child0 = SnapshotStore.forkSnapshot(db, {
            topicId: topic.id,
            parentSnapshotId: b0.id,
            branchKey: "child-0",
            sandboxMode: "readonly_shared",
            baseManifest: baseline,
          });
          assert.equal(child0.parentSnapshotId, b0.id);
          assert.equal(child0.sandboxMode, "readonly_shared");
          assert.notEqual(b0.id, b1.id);
          assert.equal((WORKER_TOOL_IDS as readonly string[]).includes("memory_upsert"), false);

          const ownerRule = createOwnerMemoryItem(db, {
            scope: "topic",
            topicId: topic.id,
            kind: "rule",
            summary: `ROM rule ${s.seedToken}`,
            detail: "Owner ROM rule stays active across all isolated sandboxes",
          });
          assert.equal(ownerRule.ok, true);
          if (!ownerRule.ok) throw new Error("expected ownerRule.ok");
          assert.equal(ownerRule.item.status, "active");
          assert.equal(ownerRule.item.kind, "rule");
          assert.equal(ownerRule.item.source, "owner");
          assert.equal(ownerRule.item.snapshotId, null);
          assert.equal(ownerRule.item.checkpointId, null);
          assert.equal(ownerRule.item.supersedesTargetId, null);

          const mainReloaded = getMemoryItemById(db, mainMem.id);
          assert.equal(mainReloaded?.status, "active");
          assert.equal(mainReloaded?.supersededBy, null);
          assert.equal(mainReloaded?.snapshotId, null);
          assert.equal(mainReloaded?.checkpointId, null);
          assert.equal(mainReloaded?.supersedesTargetId, null);

          const badInsert = db.prepare(
            `INSERT INTO memory_items (
               id, scope, topic_id, kind, summary, detail, keywords, source,
               checkpoint_id, status, snapshot_id, supersedes_target_id, created_at, updated_at
             ) VALUES (?, 'topic', ?, 'experience', '"s"', '"d"', '""', 'agent_inferred', ?, ?, ?, ?, ?, ?)`,
          );
          const nowTs = new Date().toISOString();
          assert.throws(() =>
            badInsert.run(
              `bad-staged-${s.idx}`,
              topic.id,
              null,
              "staged",
              null,
              null,
              nowTs,
              nowTs,
            ),
          );
          assert.throws(() =>
            badInsert.run(
              `bad-dropped-${s.idx}`,
              topic.id,
              null,
              "dropped",
              null,
              null,
              nowTs,
              nowTs,
            ),
          );
          assert.throws(() =>
            badInsert.run(`bad-snap-${s.idx}`, topic.id, null, "active", b0.id, null, nowTs, nowTs),
          );
          assert.throws(() =>
            badInsert.run(`bad-cp-${s.idx}`, topic.id, "cp-1", "active", null, null, nowTs, nowTs),
          );
          assert.throws(() =>
            badInsert.run(
              `bad-target-${s.idx}`,
              topic.id,
              null,
              "active",
              null,
              mainMem.id,
              nowTs,
              nowTs,
            ),
          );

          const ruleOverwrite = recordCommittedExperienceItem(db, {
            topicId: topic.id,
            summary: "attempt rule overwrite",
            detail: "blocked",
            supersedesId: ownerRule.item.id,
          });
          assert.equal(ruleOverwrite.ok, false);
          if (!ruleOverwrite.ok) {
            assert.equal(ruleOverwrite.code, "owner_rule_immutable");
          }

          const v2Mem = recordCommittedExperienceItem(db, {
            topicId: topic.id,
            summary: `Updated mainline finding ${s.seedToken}`,
            detail: "V2 detail replacing baseline finding",
            supersedesId: mainMem.id,
          });
          assert.equal(v2Mem.ok, true);
          if (!v2Mem.ok) throw new Error("expected v2Mem.ok");
          assert.equal(v2Mem.item.status, "active");
          assert.equal(v2Mem.item.snapshotId, null);
          assert.equal(v2Mem.item.checkpointId, null);
          assert.equal(v2Mem.item.supersedesTargetId, null);
          assert.equal(v2Mem.supersededItem?.status, "superseded");
          assert.equal(getMemoryItemById(db, mainMem.id)?.status, "superseded");
          assert.equal(getMemoryItemById(db, mainMem.id)?.supersededBy, v2Mem.item.id);

          const activeMainline = listMemoryItems(db, { topicId: topic.id, status: "active" });
          const activeIds = new Set(activeMainline.map((m) => m.id));
          assert.equal(activeIds.has(ownerRule.item.id), true);
          assert.equal(activeIds.has(v2Mem.item.id), true);
          assert.equal(activeIds.has(mainMem.id), false);

          const allMainline = listMemoryItems(db, { topicId: topic.id, status: "all" });
          assert.equal(
            allMainline.some((m) => m.id === mainMem.id),
            true,
          );
          assert.equal(
            readMemoryItemForActor(db, { id: v2Mem.item.id, actorTopicId: topic.id }).ok,
            true,
          );
          assert.equal(
            readMemoryItemForActor(db, { id: ownerRule.item.id, actorTopicId: topic.id }).ok,
            true,
          );
          assert.equal(
            readMemoryItemForActor(db, { id: v2Mem.item.id, actorTopicId: "other-topic" }).ok,
            false,
          );
          assert.equal("reparentSnapshotMemoryInTx" in store, false);

          const defaultSandboxRoot = resolveSandboxRoot(ws, {});
          assert.equal(hasDotDeskSegment(defaultSandboxRoot), false);
          rmSync(join(root, ".mgb-sandboxes"), RM_OPTS);
        } finally {
          for (const dir of sandboxes) {
            teardownSandboxDir(dir);
            assert.equal(existsSync(dir), false, "sandbox teardown must remove directory cleanly");
          }
          db.close();
          rmSync(root, RM_OPTS);
          assert.equal(existsSync(root), false, "workspace & .desk/blobs must rmSync cleanly");
        }
      },
      shrinkScalarRecord,
    );
  });

  it("i1-venv-junction-teardown-and-cas-antipoisoning", async () => {
    await runProperty(
      "i1-venv-junction-teardown-and-cas-antipoisoning",
      IS_FORMAL_FULL ? 16 : 2,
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
          if (grepRes.ok) {
            assert.equal(
              grepRes.matches.length,
              0,
              ".venv and node_modules must be excluded from grepWorkspaceFiles",
            );
          }

          const mat = materializeCowSandbox({
            workspacePath: ws,
            snapshotId: `dep-snap-${s.idx}`,
            baseManifest: manifest,
            env: { DESK_SANDBOX_ROOT: sandboxParent },
          });
          assert.equal(hasDotDeskSegment(mat.sandboxDir), false);
          assert.deepEqual([...mat.linkedDeps, ...mat.skippedDeps].sort(), [
            ".venv",
            "node_modules",
          ]);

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

          const driftedManifest: WorkspaceManifest = {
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
      shrinkScalarRecord,
    );
  });

  it("i3-extract-read-set-excludes-discovery-tools", async () => {
    await runProperty(
      "i3-extract-read-set-excludes-discovery-tools",
      IS_FORMAL_FULL ? 20 : 2,
      (rng, idx): ReadSetSample => {
        const fileCount = 4 + Math.floor(rng() * 4);
        const readMask = Array.from({ length: fileCount }, () => rng() < 0.45);
        return { idx, fileCount, readMask };
      },
      (s) => {
        const root = mkdtempSync(join(tmpdir(), `mgb-pbt-rset-${s.idx}-`));
        const ws = join(root, "ws");
        mkdirSync(join(ws, "src"), { recursive: true });
        const db = openDatabase(IS_FORMAL_FULL ? join(root, "desk.sqlite") : ":memory:");
        const store = new DeskStore(db, root);
        try {
          const relPaths: string[] = [];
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

          const executions: ToolExecutionCapture[] = [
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

          const expectedReadSet: Record<string, string> = {};
          let seq = 4;
          for (let i = 0; i < relPaths.length; i += 1) {
            const rel = relPaths[i];
            if (!rel || !s.readMask[i]) continue;
            const entry = baseManifest[rel];
            assert(entry);
            expectedReadSet[rel] = entry.sha256;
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
          executions.push({
            seq,
            toolCallId: "tc_failed_read",
            toolName: "read_project_file",
            args: { path: relPaths[0] ?? "src/f_0.txt" },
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
      shrinkReadSetSample,
    );
  });

  it("i3-wal-atomic-promotion-and-crash-recovery", async () => {
    await runProperty(
      "i3-wal-atomic-promotion-and-crash-recovery",
      IS_FORMAL_FULL ? 16 : 2,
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

        const db = openDatabase(IS_FORMAL_FULL ? join(root, "desk.sqlite") : ":memory:");
        const store = new DeskStore(db);
        const sandboxes: string[] = [];
        try {
          const topic = store.createTopic({ title: `WAL-${s.idx}`, workspacePath: ws });
          const baseManifest = scanWorkspaceManifest(ws);
          const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
            topicId: topic.id,
            baseManifest,
          });

          const baseMem = recordCommittedExperienceItem(db, {
            topicId: topic.id,
            summary: `Base exp ${s.tok}`,
            detail: "Initial experience",
          });
          assert.equal(baseMem.ok, true);
          if (!baseMem.ok) throw new Error("expected baseMem.ok");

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

          const memA = recordCommittedExperienceItem(db, {
            topicId: topic.id,
            summary: `Committed finding A ${s.tok}`,
            detail: "A detail",
          });
          const memB = recordCommittedExperienceItem(db, {
            topicId: topic.id,
            summary: `Committed supersedes B ${s.tok}`,
            detail: "B detail",
            supersedesId: baseMem.item.id,
          });
          assert.equal(memA.ok, true);
          assert.equal(memB.ok, true);
          if (!memA.ok || !memB.ok) throw new Error("expected memA/memB.ok");

          const headA = scanWorkspaceManifest(matA.sandboxDir);
          const headB = scanWorkspaceManifest(matB.sandboxDir);
          const mergedManifest = mergeDisjointManifestOverlays(baseManifest, [headA, headB]);

          const promo = store.promoteSnapshotWithWal({
            snapshotIds: [snapA.id, snapB.id],
            topicId: topic.id,
            workspacePath: ws,
            targetTree: mergedManifest,
            sourceSandboxDirs: [matA.sandboxDir, matB.sandboxDir],
            checkpoint: { intentSummary: `Promote A+B ${s.tok}` },
          });
          assert.equal(promo.ok, true);
          if (!promo.ok) throw new Error("expected promo.ok");
          assert.equal(readFileSync(join(ws, "src", "a.txt"), "utf8"), `promoted-a-${s.tok}`);
          assert.equal(readFileSync(join(ws, "src", "b.txt"), "utf8"), `promoted-b-${s.tok}`);
          assert.equal(readFileSync(join(ws, "extra", "new-a.txt"), "utf8"), `new-a-${s.tok}`);
          assert.equal(existsSync(join(ws, "src", "obsolete.txt")), !s.deleteOld);
          assert.deepEqual(listStageDirs(ws), [], "zero orphan stage dirs after WAL promotion");

          assert.equal(SnapshotStore.getById(db, snapA.id)?.status, "promoted");
          assert.equal(SnapshotStore.getById(db, snapB.id)?.status, "promoted");
          assert.deepEqual(promo.promotedMemoryIds, []);
          assert.equal(getMemoryItemById(db, memA.item.id)?.status, "active");
          assert.equal(getMemoryItemById(db, memA.item.id)?.snapshotId, null);
          assert.equal(getMemoryItemById(db, memA.item.id)?.checkpointId, null);
          assert.equal(getMemoryItemById(db, memB.item.id)?.status, "active");
          assert.equal(getMemoryItemById(db, baseMem.item.id)?.status, "superseded");
          assert.equal(getMemoryItemById(db, baseMem.item.id)?.supersededBy, memB.item.id);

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
          if (!staged.ok) throw new Error("expected staged.ok");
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

          assert.equal(readFileSync(join(ws, "src", "a.txt"), "utf8"), `promoted-a-${s.tok}`);
          assert.equal(existsSync(join(ws, "src", "c-new.txt")), false);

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
      shrinkScalarRecord,
    );
  });

  it("i4-cascading-drop-subtree-atomic-tx", async () => {
    await runProperty(
      "i4-cascading-drop-subtree-atomic-tx",
      IS_FORMAL_FULL ? 16 : 2,
      (rng, idx): SubtreeSample => {
        const nodeCount = (IS_FORMAL_FULL ? 5 : 3) + Math.floor(rng() * (IS_FORMAL_FULL ? 6 : 3));
        const parentIndices: number[] = [];
        for (let i = 0; i < nodeCount; i += 1) {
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

        const db = openDatabase(IS_FORMAL_FULL ? join(root, "desk.sqlite") : ":memory:");
        const store = new DeskStore(db);
        const createdSandboxes: string[] = [];
        try {
          const topic = store.createTopic({ title: `Drop-${s.idx}`, workspacePath: ws });
          const baseManifest = scanWorkspaceManifest(ws);
          const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
            topicId: topic.id,
            baseManifest,
          });

          const nodes: Array<{
            snap: SnapshotRecord;
            memIds: [string, string];
            workerId: string;
          }> = [];
          for (let i = 0; i < s.parentIndices.length; i += 1) {
            const pIdx = s.parentIndices[i] ?? -1;
            const parentId = pIdx === -1 ? rootSnap.id : (nodes[pIdx]?.snap.id ?? rootSnap.id);
            const snapId = randomUUID();
            const isCow = i % 2 === 0;
            let sandboxDir: string | null = null;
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
            const mem1 = recordCommittedExperienceItem(db, {
              topicId: topic.id,
              summary: `Node ${i} mem A`,
              detail: `detail-${i}-a`,
            });
            const mem2 = recordCommittedExperienceItem(db, {
              topicId: topic.id,
              summary: `Node ${i} mem B`,
              detail: `detail-${i}-b`,
            });
            assert.equal(mem1.ok, true);
            assert.equal(mem2.ok, true);
            if (!mem1.ok || !mem2.ok) throw new Error("expected mem1/mem2.ok");
            const worker = store.createWorkerSession({
              topicId: topic.id,
              name: `worker-${i}`,
              depth: 1,
              activeSnapshotId: snap.id,
            });
            nodes.push({ snap, memIds: [mem1.item.id, mem2.item.id], workerId: worker.id });
          }

          const allSnaps = SnapshotStore.listByTopic(db, topic.id, { limit: 200 });
          const targetNode = nodes[s.dropIdx];
          assert(targetNode);
          const expectedDropIds = computeDescendantSnapshotIds(targetNode.snap.id, allSnaps);
          const expectedSet = new Set(expectedDropIds);

          const res = store.dropSnapshotSubtreeInTx(targetNode.snap.id);
          assert.deepEqual([...res.droppedIds].sort(), [...expectedDropIds].sort());
          assert.equal(res.droppedMemories, 0);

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
                assert.equal(m?.status, "active");
                assert.equal(m?.snapshotId, null);
              }
            } else {
              assert.equal(snapNow?.status, "active");
              assert.equal(workerNow?.activeSnapshotId, node.snap.id);
              for (const mId of node.memIds) {
                const m = getMemoryItemById(db, mId);
                assert.equal(m?.status, "active");
                assert.equal(m?.snapshotId, null);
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
      shrinkSubtreeSample,
    );
  });

  it("i5-stage-apply-failure-and-recovery-matrix", async () => {
    await runProperty(
      "i5-stage-apply-failure-and-recovery-matrix",
      IS_FORMAL_FULL ? 12 : 2,
      (rng, idx) => ({
        idx,
        tok: `stage-fail-${idx}-${Math.floor(rng() * 100_000)}`,
        failSlot: Math.floor(rng() * 3),
        deleteObsolete: rng() > 0.35,
        nestedAdd: rng() > 0.4,
      }),
      (s) => {
        const root = mkdtempSync(join(tmpdir(), `mgb-pbt-i5-${s.idx}-`));
        const ws = join(root, "workspace");
        mkdirSync(join(ws, "src", "nested"), { recursive: true });
        const db = openDatabase(IS_FORMAL_FULL ? join(root, "desk.sqlite") : ":memory:");
        const store = new DeskStore(db);
        try {
          const topic = store.createTopic({ title: `Topic ${s.idx}`, workspacePath: ws });
          writeFileSync(join(ws, "src", "keep.txt"), `keep-${s.tok}`, "utf8");
          writeFileSync(join(ws, "src", "alpha.txt"), `alpha-old-${s.tok}`, "utf8");
          writeFileSync(join(ws, "src", "beta.txt"), `beta-old-${s.tok}`, "utf8");
          if (s.deleteObsolete) {
            writeFileSync(join(ws, "src", "nested", "obsolete.txt"), `obs-${s.tok}`, "utf8");
          }
          const baseline = scanWorkspaceManifest(ws);

          const srcTreeDir = join(root, "target-src");
          mkdirSync(join(srcTreeDir, "src", "nested"), { recursive: true });
          writeFileSync(join(srcTreeDir, "src", "keep.txt"), `keep-${s.tok}`, "utf8");
          writeFileSync(join(srcTreeDir, "src", "alpha.txt"), `alpha-new-${s.tok}`, "utf8");
          writeFileSync(join(srcTreeDir, "src", "beta.txt"), `beta-new-${s.tok}`, "utf8");
          writeFileSync(
            join(srcTreeDir, "src", s.nestedAdd ? "nested/gamma.txt" : "gamma.txt"),
            `gamma-new-${s.tok}`,
            "utf8",
          );
          const targetTree = scanWorkspaceManifest(srcTreeDir);

          const staged = prepareManifestTreeStage({
            workspacePath: ws,
            targetTree,
            currentManifest: baseline,
            sourceSandboxDirs: [srcTreeDir],
          });
          assert.equal(staged.ok, true);
          if (!staged.ok) throw new Error("expected staged.ok");
          assert(staged.plan.stagedWrites.length >= 3);

          const preparedCp = prepareCheckpointDiffAssets({
            topicId: topic.id,
            workspacePath: ws,
            blobSourceDir: ws,
            baselineManifest: baseline,
            currentManifest: targetTree,
            kind: "task_complete",
            intentSummary: `Stage fail test ${s.tok}`,
          });
          commitPreparedCheckpoint(db, preparedCp);
          const failItem = staged.plan.stagedWrites[s.failSlot % staged.plan.stagedWrites.length];
          assert(failItem);
          const journalId = `j-fail-${s.idx}`;
          recordRewindJournal(db, {
            id: journalId,
            topicId: topic.id,
            checkpointId: preparedCp.id,
            stageDir: staged.plan.stageDir,
            payload: {
              stagedWrites: staged.plan.stagedWrites.map((w) => ({
                relPath: w.relPath,
                stageAbs: w.stageAbs,
                targetAbs: w.targetAbs,
                sha256: w.entry.sha256,
              })),
              toDelete: staged.plan.toDelete,
            },
          });

          rmSync(failItem.targetAbs, RM_OPTS);
          mkdirSync(failItem.targetAbs, { recursive: true });
          writeFileSync(join(failItem.targetAbs, "lock.txt"), "locked", "utf8");

          assert.throws(() => applyStagedTreeFs(staged.plan));

          assert.equal(
            existsSync(staged.plan.stageDir),
            true,
            "stageDir must NOT be deleted when applyStagedTreeFs fails",
          );
          const pendingAfterFail = db
            .prepare("SELECT count(*) AS cnt FROM rewind_journal WHERE id = ?")
            .get(journalId) as { cnt?: number } | undefined;
          assert.equal(
            Number(pendingAfterFail?.cnt ?? 0),
            1,
            "rewind_journal must remain after apply fail",
          );

          const firstRecovery = rollForwardRewindJournals(db);
          assert.equal(
            firstRecovery,
            0,
            "rollForwardRewindJournals must NOT report success when FS apply still fails",
          );
          const pendingAfterFailedRecovery = db
            .prepare("SELECT count(*) AS cnt FROM rewind_journal WHERE id = ?")
            .get(journalId) as { cnt?: number } | undefined;
          assert.equal(
            Number(pendingAfterFailedRecovery?.cnt ?? 0),
            1,
            "rewind_journal must NOT be deleted on failed recovery",
          );
          assert.equal(
            existsSync(staged.plan.stageDir),
            true,
            "stageDir must survive failed recovery attempt",
          );

          rmSync(failItem.targetAbs, RM_OPTS);
          assert.equal(rollForwardRewindJournals(db), 1);
          assert.equal(rollForwardRewindJournals(db), 0);
          const pendingAfterSuccess = db
            .prepare("SELECT count(*) AS cnt FROM rewind_journal WHERE id = ?")
            .get(journalId) as { cnt?: number } | undefined;
          assert.equal(Number(pendingAfterSuccess?.cnt ?? 0), 0);
          assert.deepEqual(
            listStageDirs(ws),
            [],
            "stageDir must be cleaned up after real recovery",
          );

          const actualManifest = scanWorkspaceManifest(ws);
          assert.deepEqual(Object.keys(actualManifest).sort(), Object.keys(targetTree).sort());
          for (const [rel, entry] of Object.entries(targetTree)) {
            assert.equal(actualManifest[rel]?.sha256, entry.sha256, `mismatch on ${rel}`);
          }

          const ghostJournalId = `j-ghost-${s.idx}`;
          const ghostStageDir = join(ws, ".desk", `.rewind_stage_ghost_${s.idx}`);
          const missingSha = sha256Text(`never-written-${s.tok}`);
          const missingTarget = join(ws, "src", "ghost.txt");
          recordRewindJournal(db, {
            id: ghostJournalId,
            topicId: topic.id,
            checkpointId: preparedCp.id,
            stageDir: ghostStageDir,
            payload: {
              stagedWrites: [
                {
                  relPath: "src/ghost.txt",
                  stageAbs: join(ghostStageDir, "src", "ghost.txt"),
                  targetAbs: missingTarget,
                  sha256: missingSha,
                },
              ],
              toDelete: [],
            },
          });
          assert.equal(
            rollForwardRewindJournals(db),
            0,
            "missing staged file with missing target & blob must NOT succeed",
          );
          const ghostCount = db
            .prepare("SELECT count(*) AS cnt FROM rewind_journal WHERE id = ?")
            .get(ghostJournalId) as { cnt?: number } | undefined;
          assert.equal(
            Number(ghostCount?.cnt ?? 0),
            1,
            "journal must NOT be deleted when staged file & target are missing",
          );
        } finally {
          db.close();
          rmSync(root, RM_OPTS);
        }
      },
      shrinkScalarRecord,
    );
  });
});
