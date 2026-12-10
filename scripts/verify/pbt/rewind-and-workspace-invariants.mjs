import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewindPolicy } from "../../../dist/governance/content-policies.js";
import { runProjectScript } from "../../../dist/runtime/project-exec.js";
import {
  commitPreparedCheckpoint,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { SessionStore } from "../../../dist/state/session-store.js";
import {
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
} from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

function verifyRewindPolicySemantics() {
  runProperty(
    "rewind-policy-files-only-vs-files-and-context-vs-full",
    24,
    (rng, idx) => ({
      mode: ["files_only", "files_and_context", "full"][idx % 3],
      eligibleCount: Math.floor(rng() * 5),
      requestFirst: rng() > 0.5,
    }),
    (s) => {
      const eligible = Array.from({ length: s.eligibleCount }, (_, i) => `mem-${i}`);
      const requested = s.requestFirst && eligible.length > 0 ? [eligible[0], "non-eligible"] : [];
      const plan = RewindPolicy.resolvePlan(s.mode, {
        eligibleAgentMemoryIds: eligible,
        ...(requested.length > 0 ? { requestedMemoryIds: requested } : {}),
      });
      if (s.mode === "files_only") {
        assert.equal(plan.cutContext, false);
        assert.equal(plan.dismissReview, false);
        assert.equal(plan.resetWorkerState, false);
        assert.equal(plan.bounceTaskMeta, false);
        assert.equal(plan.appendRewindNotice, true);
      } else {
        assert.equal(plan.cutContext, true);
        assert.equal(plan.dismissReview, true);
        assert.equal(plan.resetWorkerState, true);
        assert.equal(plan.bounceTaskMeta, true);
        assert.equal(plan.clearHandoffPastCut, true);
      }
      if (s.mode === "full") {
        assert.deepEqual(plan.memoryIdsToRevert, eligible);
      }
      assert(plan.memoryIdsToRevert.every((id) => eligible.includes(id)));
    },
  );
}

function verifyWorkspaceBoundaryAndCasRewind() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-rewind-"));
  try {
    const db = openDatabase(join(dir, "rewind.sqlite"));
    const store = new SessionStore(db);
    const ws = join(dir, "workspace");
    mkdirSync(ws, { recursive: true });
    const topic = store.createTopic({ title: "Rewind Topic", workspacePath: ws });

    runProperty(
      "workspace-path-blocks-traversal-and-dot-desk",
      24,
      (rng, idx) => ({
        badPath: [
          "../outside.txt",
          "a/../../outside.txt",
          ".desk/secret.json",
          ".desk/blobs/abc",
          "/etc/passwd",
        ][idx % 5],
        goodName: `dir-${idx}/file-${Math.floor(rng() * 1000)}.txt`,
      }),
      (s) => {
        const bad = resolveSafeWorkspacePath(ws, s.badPath);
        assert.equal(bad.ok, false, `unsafe path must be rejected: ${s.badPath}`);
        const good = resolveSafeWorkspacePath(ws, s.goodName);
        assert.equal(good.ok, true, `safe relative path must be allowed: ${s.goodName}`);
      },
    );

    runProperty(
      "two-phase-cas-rewind-and-journal-roundtrip",
      12,
      (rng, idx) => ({
        fileA: `note-${idx}.txt`,
        v1: `version-1-${idx}-${Math.floor(rng() * 10_000)}`,
        v2: `version-2-${idx}-${Math.floor(rng() * 10_000)}`,
        extraFile: `extra-${idx}.txt`,
      }),
      (s) => {
        const baseline = scanWorkspaceManifest(ws);
        writeFileSync(join(ws, s.fileA), s.v1, "utf8");
        const m1 = scanWorkspaceManifest(ws);
        const preparedCp1 = prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: baseline,
          currentManifest: m1,
          kind: "manual",
          intentSummary: `cp1-${s.fileA}`,
        });
        const cp1 = commitPreparedCheckpoint(db, preparedCp1);

        writeFileSync(join(ws, s.fileA), s.v2, "utf8");
        writeFileSync(join(ws, s.extraFile), "ephemeral", "utf8");
        const m2 = scanWorkspaceManifest(ws);

        const prepared = prepareCheckpointRewind(cp1, ws, m2);
        assert.equal(prepared.ok, true, "rewind preparation must succeed");
        const jid = `journal-${s.fileA}`;
        recordRewindJournal(db, {
          id: jid,
          topicId: topic.id,
          checkpointId: cp1.id,
          stageDir: prepared.plan.stageDir,
          payload: {
            stagedWrites: prepared.plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
            })),
            toDelete: prepared.plan.toDelete.map((d) => ({
              relPath: d.relPath,
              absPath: d.absPath,
              rootRealPath: d.rootRealPath,
            })),
          },
        });
        const recovered = rollForwardRewindJournals(db);
        assert.equal(recovered, 1, "pending rewind journal must roll forward cleanly");
        assert.equal(
          rollForwardRewindJournals(db),
          0,
          "journal must be cleared after roll-forward",
        );
        assert.equal(readFileSync(join(ws, s.fileA), "utf8"), s.v1);
        const afterManifest = scanWorkspaceManifest(ws);
        assert.equal(Object.hasOwn(afterManifest, s.extraFile), false);
      },
    );

    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

async function verifyProjectExecTraversalGuard() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-exec-"));
  try {
    const traversalCommands = [
      'node -e "console.log(1)" "../escape.txt"',
      "node -e 'console.log(1)' '../escape.txt'",
      "type ..\\escape.txt",
    ];
    for (const command of traversalCommands) {
      const res = await runProjectScript({ rootDir: dir, command, timeoutMs: 2_000 });
      assert.equal(res.ok, false, `quoted/unquoted traversal must be blocked: ${command}`);
      assert.equal(res.code, "invalid_path");
    }

    const shellInjectionCommands = [
      'node -e "console.log(1)" && whoami',
      'node -e "console.log(1)" | sort',
      'node -e "console.log(1)"; whoami',
      'node -e "console.log(1)" > leaked.txt',
      "node -e $(whoami)",
      'node -e "unclosed quote',
      "cmd /c echo injected",
      "cmd.exe /c dir",
      "powershell -Command Get-Date",
      'sh -c "echo injected"',
      'bash -c "echo injected"',
    ];
    for (const command of shellInjectionCommands) {
      const res = await runProjectScript({ rootDir: dir, command, timeoutMs: 2_000 });
      assert.equal(
        res.ok,
        false,
        `shell metacharacter or shell binary must be rejected: ${command}`,
      );
      assert.equal(res.code, "invalid_command");
    }

    const safeRes = await runProjectScript({
      rootDir: dir,
      command: 'node -e "process.stdout.write(String(6 * 7))"',
      timeoutMs: 5_000,
    });
    assert.equal(
      safeRes.ok,
      true,
      `safe shell-free node execution must succeed: ${safeRes.stderr}`,
    );
    assert.equal(safeRes.stdout.trim(), "42");
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

export default async function verifyRewindAndWorkspaceInvariants() {
  verifyRewindPolicySemantics();
  verifyWorkspaceBoundaryAndCasRewind();
  await verifyProjectExecTraversalGuard();
}
