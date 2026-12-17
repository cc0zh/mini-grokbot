import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { diffManifests } from "../infra/workspace-manifest.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { createCoworkerSessionOp } from "../session/project-operations.js";
import {
  commitPreparedTaskCompletionInTx,
  prepareTaskCompletionCheckpoint,
} from "../session/session-checkpoint.js";
import { createSessionStore } from "../session/session-store.js";
import { askTool } from "../tools/ask.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { editProjectFileTool } from "../tools/edit-project-file.js";
import { findProjectFilesTool } from "../tools/find-project-files.js";
import { grepProjectFilesTool } from "../tools/grep-project-files.js";
import { listProjectFilesTool } from "../tools/list-project-files.js";
import { runProjectScript } from "../tools/project-exec.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { webSearchTool } from "../tools/web-search.js";
import { writeProjectFileTool } from "../tools/write-project-file.js";
import {
  discardForkOp,
  forkCheckpointOp,
  promoteForkOp,
  settleForkedCoworkerTurnOp,
} from "./checkpoint-fork-operations.js";
import {
  dropSnapshotSubtreeOp,
  forkSnapshotOp,
  mergeSnapshotsOp,
  promoteSnapshotOp,
} from "./snapshot-operations.js";
import { getSnapshotStore } from "./snapshot-store.js";
import { getWorkspaceEngine, listCheckpointsOp, rewindCheckpointOp } from "./workspace-engine.js";
import {
  computeManifestTreeSha256,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "./workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "./workspace-query.js";
import {
  materializeCowSandbox,
  removePathWithRetry,
  teardownSandboxDir,
} from "./workspace-stage.js";

const { policyView } = defineToolSet([
  webSearchTool,
  listProjectFilesTool,
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
  grepProjectFilesTool,
  findProjectFilesTool,
  runProjectScriptTool,
  askTool,
]);

describe("snapshot-operations non-Git CoW isolation, postExecTreeSha256, depth=2 readonly stripping, 3 conflict gates, WAL promote & A06-02 multi-baseline merge", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([1, 2])(
    "promotes %i isolated branches with concurrent parent files and restores the entire checkpoint",
    (count) => {
      const root = makeTempDir("promotion-");
      const ws = join(root, "ws");
      mkdirSync(ws, { recursive: true });
      const db = openDatabase(":memory:");
      const fx = createNarrowRuntimeContextFixture({
        db,
        ownsDb: true,
        workspace: getWorkspaceEngine(db),
        snapshots: getSnapshotStore(db),
        env: { DESK_SANDBOX_ROOT: join(root, "sandboxes") },
      });
      cleanups.push(() => fx.close());

      const topic = fx.ctx.createTopic({
        title: "Concurrent promotion",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
      });
      writeFileSync(join(ws, "modified.txt"), "original");
      const expected = new Map([
        ["modified.txt", "parent edit"],
        ["new.txt", "parent addition"],
      ]);
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const fork = forkSnapshotOp(fx.ctx, {
          topicId: topic.id,
          sandboxMode: "cow_isolated",
          branchKey: `branch-${i}`,
        });
        if (!fork.ok || !fork.sandboxDir) throw new Error(JSON.stringify(fork));
        ids.push(fork.snapshot.id);
        const name = `output-${i}.txt`;
        writeFileSync(join(fork.sandboxDir, name), `verified ${i}`);
        expected.set(name, `verified ${i}`);
        expect(existsSync(join(ws, name))).toBe(false);
      }
      const blob = (bytes: string) =>
        join(ws, ".desk", "blobs", createHash("sha256").update(bytes).digest("hex"));
      for (const name of ["modified.txt", "new.txt"]) {
        const bytes = expected.get(name) as string;
        writeFileSync(join(ws, name), bytes);
        expect(existsSync(blob(bytes))).toBe(false);
      }
      const result =
        count === 1
          ? promoteSnapshotOp(fx.ctx, { snapshotId: ids[0] as string })
          : mergeSnapshotsOp(fx.ctx, { snapshotIds: ids, promoteToWorkspace: true });
      if (!result.ok || !("checkpoint" in result)) throw new Error(JSON.stringify(result));
      for (const [name, bytes] of expected) {
        expect(readFileSync(join(ws, name), "utf8")).toBe(bytes);
        expect(readFileSync(blob(bytes), "utf8")).toBe(bytes);
        rmSync(join(ws, name));
      }
      writeFileSync(join(ws, "modified.txt"), "later edit");
      expect(rewindCheckpointOp(fx.ctx, result.checkpoint.id).status).toBe(200);
      for (const [name, bytes] of expected) {
        expect(readFileSync(join(ws, name), "utf8")).toBe(bytes);
      }
      const parentBlob = blob("parent addition");
      const missing = { status: 404, code: "manifest_missing" };
      writeFileSync(parentBlob, "corrupt");
      expect(rewindCheckpointOp(fx.ctx, result.checkpoint.id)).toEqual(missing);
      expect(readFileSync(parentBlob, "utf8")).toBe("corrupt");
      rmSync(parentBlob);
      expect(rewindCheckpointOp(fx.ctx, result.checkpoint.id)).toEqual(missing);
      expect(existsSync(parentBlob)).toBe(false);
    },
  );

  it("enforces non-Git dual cow_isolated zero leak, postExecTreeSha256 receipt, depth=2 readonly stripping, 3 conflict gates, WAL promote preserving .venv/node_modules, discovery readSet exclusion & A06-02 permutation invariance", async () => {
    const root = makeTempDir("mgb-snapshot-iso-");
    const workspaceDir = join(root, "plain-project");
    const sandboxRoot = join(root, "sandboxes");
    const globalMemDir = join(root, "global-memory");
    mkdirSync(join(workspaceDir, "src"), { recursive: true });
    mkdirSync(join(workspaceDir, ".venv", "lib"), { recursive: true });
    mkdirSync(join(workspaceDir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(globalMemDir, { recursive: true });

    const initialAppText = "v0-app-content\nTOKEN_SHARED_A\n";
    const initialConfigText = "v0-config\nTOKEN_CFG\n";
    const venvSentinelText = "venv-sentinel-must-survive\n";
    const nmSentinelText = "nm-sentinel-must-survive\n";

    writeFileSync(join(workspaceDir, "src", "app.txt"), initialAppText, "utf8");
    writeFileSync(join(workspaceDir, "src", "config.txt"), initialConfigText, "utf8");
    writeFileSync(join(workspaceDir, ".venv", "lib", "sentinel.txt"), venvSentinelText, "utf8");
    writeFileSync(
      join(workspaceDir, "node_modules", "pkg", "sentinel.txt"),
      nmSentinelText,
      "utf8",
    );

    // Plain non-Git directory
    expect(existsSync(join(workspaceDir, ".git"))).toBe(false);

    const db = openDatabase(":memory:");
    const fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      workspace: getWorkspaceEngine(db),
      snapshots: getSnapshotStore(db),
      globalMemoryDir: globalMemDir,
      env: { DESK_SANDBOX_ROOT: sandboxRoot },
    });
    cleanups.push(() => fx.close());

    const recordWorkerTurnTools = (
      threadId: string,
      executionRootDir: string,
      executions: Array<{
        readonly toolName: string;
        readonly args: Record<string, unknown>;
        readonly rawOutput: string;
        readonly ok: boolean;
        readonly postExecTreeSha256?: string | undefined;
      }>,
    ) => {
      return fx.store.transaction(() => {
        const started = fx.store.startRun({
          threadId,
          submissionId: `sub_${randomUUID()}`,
          userText: "exec branch turn",
          ownerKind: "human",
        });
        const recorded = fx.store.receipts.recordTurnExecutions({
          threadId,
          runId: started.runId,
          workspacePath: workspaceDir,
          executionRootDir,
          executions: executions.map((e, idx) => ({
            seq: idx + 1,
            llmTurnIndex: 0,
            toolCallId: `call_${idx + 1}`,
            toolName: e.toolName,
            args: e.args,
            rawOutput: e.rawOutput,
            ok: e.ok,
            durationMs: 5,
            ...(e.postExecTreeSha256 ? { postExecTreeSha256: e.postExecTreeSha256 } : {}),
          })),
        });
        fx.store.completeRun({
          runId: started.runId,
          threadId,
          replyText: "done",
        });
        return recorded;
      });
    };

    // 1. Create topic
    const topic = fx.ctx.createTopic({
      title: "Non-Git Snapshot Project",
      workspacePath: workspaceDir,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });

    // 2. Fork two cow_isolated branches (A and B) with dedicated workers
    const branchA = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-a",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-a", depth: 1 },
    });
    expect(branchA.ok).toBe(true);
    if (!branchA.ok || !branchA.sandboxDir || !branchA.workerThreadId) return;
    expect(branchA.sandboxDir.includes(".desk")).toBe(false);

    const branchB = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-b",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-b", depth: 1 },
    });
    expect(branchB.ok).toBe(true);
    if (!branchB.ok || !branchB.sandboxDir || !branchB.workerThreadId) return;

    // 3. Branch A writes src/app.txt + executes real runProjectScript inside sandbox -> records postExecTreeSha256
    const branchAAppContent = "v1-branch-a-app\nTOKEN_SHARED_A\n";
    const branchAScriptPayload = "branch-a-script-artifact-ok";

    const writeARes = writeWorkspaceFile(branchA.sandboxDir, "src/app.txt", branchAAppContent);
    expect(writeARes.ok).toBe(true);
    const scriptARes = await runProjectScript({
      rootDir: workspaceDir,
      executionRootDir: branchA.sandboxDir,
      command: "node",
      args: ["-e", `require('fs').writeFileSync('src/a-script-out.txt','${branchAScriptPayload}')`],
    });
    expect(scriptARes.ok).toBe(true);
    const postExecSha = computeManifestTreeSha256(scanWorkspaceManifest(branchA.sandboxDir));
    const branchAReceipts = recordWorkerTurnTools(branchA.workerThreadId, branchA.sandboxDir, [
      {
        toolName: "write_project_file",
        args: { path: "src/app.txt", content: branchAAppContent },
        rawOutput: JSON.stringify(writeARes),
        ok: true,
      },
      {
        toolName: "run_project_script",
        args: { command: "node -e ..." },
        rawOutput: JSON.stringify({ ...scriptARes, postExecTreeSha256: postExecSha }),
        ok: true,
        postExecTreeSha256: postExecSha,
      },
    ]);

    expect(readFileSync(join(branchA.sandboxDir, "src", "app.txt"), "utf8")).toBe(
      branchAAppContent,
    );
    expect(readFileSync(join(branchA.sandboxDir, "src", "a-script-out.txt"), "utf8")).toBe(
      branchAScriptPayload,
    );
    expect(readFileSync(join(workspaceDir, "src", "app.txt"), "utf8")).toBe(initialAppText);
    expect(existsSync(join(workspaceDir, "src", "a-script-out.txt"))).toBe(false);

    const execReceipt = branchAReceipts.find((r) => r.toolName === "run_project_script");
    expect(execReceipt?.fileSha256).toMatch(/^[0-9a-f]{64}$/);

    // 4. depth=2 readonly_shared child snapshot physically strips write tools, ask, and ungranted packs
    const childReadonly = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      parentSnapshotId: branchA.snapshot.id,
      branchKey: "branch-a-readonly-child",
      sandboxMode: "readonly_shared",
      depth: 2,
      allowedPacks: ["project_fs"],
      createWorker: {
        name: "worker-readonly-child",
        parentThreadId: branchA.workerThreadId,
        depth: 2,
        allowedPacks: ["project_fs"],
      },
    });
    expect(childReadonly.ok).toBe(true);
    if (!childReadonly.ok || !childReadonly.workerThreadId) return;

    const childWorker = fx.store.getWorkerSession(childReadonly.workerThreadId);
    expect(childWorker).not.toBeNull();
    const registry = createTopicCapabilityRegistry(
      (tid) => fx.store.getTopic(tid)?.capabilityPackIds ?? [],
      policyView,
    );
    const childToolNames = new Set(
      registry.resolveAllowedWorkerTools(topic.id, {
        sessionKind: childWorker?.sessionKind,
        sandboxMode: "readonly_shared",
        callerDepth: childWorker?.depth,
        allowedPacks: childWorker?.allowedPacks,
        agentType: childWorker?.agentType,
      }),
    );
    expect(childToolNames.has("read_project_file")).toBe(true);
    expect(childToolNames.has("write_project_file")).toBe(false);
    expect(childToolNames.has("edit_project_file")).toBe(false);
    expect(childToolNames.has("run_project_script")).toBe(false);
    expect((childToolNames as ReadonlySet<string>).has("memory_upsert")).toBe(false);
    expect(childToolNames.has("ask")).toBe(false);
    expect(childToolNames.has("web_search")).toBe(false);

    // 5. Branch B Turn 1: explicit read_project_file on src/app.txt (readSet) + disjoint write on src/config.txt -> read_write_conflict
    const grepB1 = grepWorkspaceFiles(branchB.sandboxDir, { pattern: "TOKEN_SHARED_A" });
    const readB1 = readWorkspaceFileRange(branchB.sandboxDir, "src/app.txt");
    const writeB1 = writeWorkspaceFile(
      branchB.sandboxDir,
      "src/config.txt",
      "v1-branch-b-config\n",
    );
    recordWorkerTurnTools(branchB.workerThreadId, branchB.sandboxDir, [
      {
        toolName: "grep_project_files",
        args: { pattern: "TOKEN_SHARED_A" },
        rawOutput: JSON.stringify(grepB1),
        ok: true,
      },
      {
        toolName: "read_project_file",
        args: { path: "src/app.txt" },
        rawOutput: JSON.stringify(readB1),
        ok: true,
      },
      {
        toolName: "write_project_file",
        args: { path: "src/config.txt", content: "v1-branch-b-config\n" },
        rawOutput: JSON.stringify(writeB1),
        ok: true,
      },
    ]);

    const rwMerge = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchA.snapshot.id, branchB.snapshot.id],
    });
    expect(rwMerge.ok).toBe(false);
    if (!rwMerge.ok && rwMerge.code === "snapshot_conflict") {
      expect(rwMerge.reason).toBe("read_write_conflict");
      expect(rwMerge.conflictPaths).toContain("src/app.txt");
    }
    expect(readFileSync(join(workspaceDir, "src", "app.txt"), "utf8")).toBe(initialAppText);
    expect(readFileSync(join(workspaceDir, "src", "config.txt"), "utf8")).toBe(initialConfigText);

    // 6. Branch B Turn 2: write src/app.txt -> write_write_conflict
    const writeB2 = writeWorkspaceFile(branchB.sandboxDir, "src/app.txt", "v1-branch-b-conflict\n");
    recordWorkerTurnTools(branchB.workerThreadId, branchB.sandboxDir, [
      {
        toolName: "write_project_file",
        args: { path: "src/app.txt", content: "v1-branch-b-conflict\n" },
        rawOutput: JSON.stringify(writeB2),
        ok: true,
      },
    ]);
    const wwMerge = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchA.snapshot.id, branchB.snapshot.id],
    });
    expect(wwMerge.ok).toBe(false);
    if (!wwMerge.ok && wwMerge.code === "snapshot_conflict") {
      expect(wwMerge.reason).toBe("write_write_conflict");
      expect(wwMerge.conflictPaths).toContain("src/app.txt");
    }
    expect(readFileSync(join(workspaceDir, "src", "app.txt"), "utf8")).toBe(initialAppText);

    // 7. External live workspace drift blocks promoteSnapshotOp(A) without blind overwrite
    const externalDriftText = "external-human-edit-do-not-clobber\n";
    writeFileSync(join(workspaceDir, "src", "app.txt"), externalDriftText, "utf8");
    const driftPromo = promoteSnapshotOp(fx.ctx, {
      snapshotId: branchA.snapshot.id,
      intentSummary: "Should fail on live drift",
    });
    expect(driftPromo.ok).toBe(false);
    if (!driftPromo.ok && driftPromo.code === "snapshot_conflict") {
      expect(driftPromo.reason).toBe("live_workspace_drift");
      expect(driftPromo.conflictPaths).toContain("src/app.txt");
    }
    expect(readFileSync(join(workspaceDir, "src", "app.txt"), "utf8")).toBe(externalDriftText);

    // 8. Restore baseline, promote Branch A via WAL, verify workspace, Checkpoint, memory & mirror, sandbox cleanup & sentinels
    writeFileSync(join(workspaceDir, "src", "app.txt"), initialAppText, "utf8");
    const promo = promoteSnapshotOp(fx.ctx, {
      snapshotId: branchA.snapshot.id,
      intentSummary: "Promote verified Branch A",
    });
    expect(promo.ok).toBe(true);
    if (!promo.ok) return;
    expect(readFileSync(join(workspaceDir, "src", "app.txt"), "utf8")).toBe(branchAAppContent);
    expect(readFileSync(join(workspaceDir, "src", "a-script-out.txt"), "utf8")).toBe(
      branchAScriptPayload,
    );

    const cpRes = listCheckpointsOp(fx.ctx, topic.id);
    expect(cpRes.status).toBe(200);
    if (cpRes.status === 200) {
      expect(cpRes.data.checkpoints.some((cp) => cp.id === promo.checkpoint.id)).toBe(true);
    }
    expect(promo.promotedMemoryIds).toEqual([]);

    expect(existsSync(branchA.sandboxDir)).toBe(false);
    expect(readFileSync(join(workspaceDir, ".venv", "lib", "sentinel.txt"), "utf8")).toBe(
      venvSentinelText,
    );
    expect(readFileSync(join(workspaceDir, "node_modules", "pkg", "sentinel.txt"), "utf8")).toBe(
      nmSentinelText,
    );

    // 9. Drop Branch B -> 0 dropped memories, sandbox deleted, sentinels intact
    const dropB = dropSnapshotSubtreeOp(fx.ctx, branchB.snapshot.id);
    expect(dropB.ok).toBe(true);
    if (dropB.ok) {
      expect(dropB.droppedIds).toContain(branchB.snapshot.id);
      expect(dropB.droppedMemories).toBe(0);
    }
    expect(existsSync(branchB.sandboxDir)).toBe(false);
    expect(readFileSync(join(workspaceDir, ".venv", "lib", "sentinel.txt"), "utf8")).toBe(
      venvSentinelText,
    );
    expect(readFileSync(join(workspaceDir, "node_modules", "pkg", "sentinel.txt"), "utf8")).toBe(
      nmSentinelText,
    );

    // 10. Pure discovery tools (grep/find/list) hitting peer-modified src/app.txt must NOT trigger false read_write_conflict
    const branchC = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-c",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-c", depth: 1 },
    });
    const branchD = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-d",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-d", depth: 1 },
    });
    expect(branchC.ok && branchD.ok).toBe(true);
    if (
      !branchC.ok ||
      !branchC.sandboxDir ||
      !branchC.workerThreadId ||
      !branchD.ok ||
      !branchD.sandboxDir ||
      !branchD.workerThreadId
    ) {
      return;
    }

    const branchCAppContent = "v2-branch-c-app\nTOKEN_SHARED_A\n";
    const branchDConfigContent = "v2-branch-d-config\n";
    const writeC = writeWorkspaceFile(branchC.sandboxDir, "src/app.txt", branchCAppContent);
    recordWorkerTurnTools(branchC.workerThreadId, branchC.sandboxDir, [
      {
        toolName: "write_project_file",
        args: { path: "src/app.txt", content: branchCAppContent },
        rawOutput: JSON.stringify(writeC),
        ok: true,
      },
    ]);

    const grepD = grepWorkspaceFiles(branchD.sandboxDir, { pattern: "TOKEN_SHARED_A" });
    const findD = findWorkspaceFiles(branchD.sandboxDir, { pattern: "app" });
    const writeD = writeWorkspaceFile(branchD.sandboxDir, "src/config.txt", branchDConfigContent);
    recordWorkerTurnTools(branchD.workerThreadId, branchD.sandboxDir, [
      {
        toolName: "grep_project_files",
        args: { pattern: "TOKEN_SHARED_A" },
        rawOutput: JSON.stringify(grepD),
        ok: true,
      },
      {
        toolName: "find_project_files",
        args: { pattern: "app" },
        rawOutput: JSON.stringify(findD),
        ok: true,
      },
      {
        toolName: "list_project_files",
        args: {},
        rawOutput: JSON.stringify({ ok: true, entries: ["src/app.txt", "src/config.txt"] }),
        ok: true,
      },
      {
        toolName: "write_project_file",
        args: { path: "src/config.txt", content: branchDConfigContent },
        rawOutput: JSON.stringify(writeD),
        ok: true,
      },
    ]);

    const cleanDisjointMerge = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchC.snapshot.id, branchD.snapshot.id],
    });
    expect(cleanDisjointMerge.ok).toBe(true);
    expect(readFileSync(join(workspaceDir, "src", "app.txt"), "utf8")).toBe(branchCAppContent);
    expect(readFileSync(join(workspaceDir, "src", "config.txt"), "utf8")).toBe(
      branchDConfigContent,
    );

    // 11. A06-02: Multi-baseline merge CAS checks each branch against its own baseManifest (permutation-invariant)
    writeFileSync(join(workspaceDir, "src", "e.txt"), "e-v0\n", "utf8");
    writeFileSync(join(workspaceDir, "src", "f.txt"), "f-v0\n", "utf8");
    writeFileSync(join(workspaceDir, "src", "g.txt"), "g-v0\n", "utf8");
    writeFileSync(join(workspaceDir, "src", "h.txt"), "h-v0\n", "utf8");

    const branchE1 = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-e1",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-e1", depth: 1 },
    });
    const branchE2 = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-e2",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-e2", depth: 1 },
    });
    const branchG = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-g",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-g", depth: 1 },
    });
    const prepF = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "prep-f",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-prep-f", depth: 1 },
    });
    if (
      !branchE1.ok ||
      !branchE1.sandboxDir ||
      !branchE1.workerThreadId ||
      !branchE2.ok ||
      !branchE2.sandboxDir ||
      !branchE2.workerThreadId ||
      !branchG.ok ||
      !branchG.sandboxDir ||
      !branchG.workerThreadId ||
      !prepF.ok ||
      !prepF.sandboxDir ||
      !prepF.workerThreadId
    ) {
      throw new Error("Expected v0 forks to succeed");
    }

    writeWorkspaceFile(prepF.sandboxDir, "src/f.txt", "f-v1\n");
    expect(
      promoteSnapshotOp(fx.ctx, {
        snapshotId: prepF.snapshot.id,
        intentSummary: "Advance f.txt to f-v1",
      }).ok,
    ).toBe(true);

    const branchF1 = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-f1",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-f1", depth: 1 },
    });
    const branchF2 = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-f2",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-f2", depth: 1 },
    });
    const branchH = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "branch-h",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-h", depth: 1 },
    });
    if (
      !branchF1.ok ||
      !branchF1.sandboxDir ||
      !branchF1.workerThreadId ||
      !branchF2.ok ||
      !branchF2.sandboxDir ||
      !branchF2.workerThreadId ||
      !branchH.ok ||
      !branchH.sandboxDir ||
      !branchH.workerThreadId
    ) {
      throw new Error("Expected v1 forks to succeed");
    }

    writeWorkspaceFile(branchE1.sandboxDir, "src/e.txt", "e-from-E\n");
    writeWorkspaceFile(branchE2.sandboxDir, "src/e.txt", "e-from-E\n");
    writeWorkspaceFile(branchF1.sandboxDir, "src/f.txt", "f-from-F\n");
    writeWorkspaceFile(branchF2.sandboxDir, "src/f.txt", "f-from-F\n");
    const staleReadG = readWorkspaceFileRange(branchG.sandboxDir, "src/f.txt");
    const writeG = writeWorkspaceFile(branchG.sandboxDir, "src/g.txt", "g-from-G\n");
    recordWorkerTurnTools(branchG.workerThreadId, branchG.sandboxDir, [
      {
        toolName: "read_project_file",
        args: { path: "src/f.txt" },
        rawOutput: JSON.stringify(staleReadG),
        ok: true,
      },
      {
        toolName: "write_project_file",
        args: { path: "src/g.txt", content: "g-from-G\n" },
        rawOutput: JSON.stringify(writeG),
        ok: true,
      },
    ]);
    writeWorkspaceFile(branchH.sandboxDir, "src/h.txt", "h-from-H\n");

    const mergeOrder1 = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchE1.snapshot.id, branchF1.snapshot.id],
      promoteToWorkspace: false,
      mergedBranchKey: "merged-ef-1",
    });
    const mergeOrder2 = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchF2.snapshot.id, branchE2.snapshot.id],
      promoteToWorkspace: true,
      intentSummary: "Multi-baseline merge [F2, E2]",
    });
    expect(mergeOrder1.ok).toBe(true);
    expect(mergeOrder2.ok).toBe(true);
    if (
      mergeOrder1.ok &&
      mergeOrder2.ok &&
      "mergedWriteSet" in mergeOrder1 &&
      "mergedWriteSet" in mergeOrder2
    ) {
      expect(mergeOrder1.mergedWriteSet).toEqual(mergeOrder2.mergedWriteSet);
    }
    expect(readFileSync(join(workspaceDir, "src", "e.txt"), "utf8")).toBe("e-from-E\n");
    expect(readFileSync(join(workspaceDir, "src", "f.txt"), "utf8")).toBe("f-from-F\n");

    const staleFirst = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchG.snapshot.id, branchH.snapshot.id],
    });
    const staleSecond = mergeSnapshotsOp(fx.ctx, {
      snapshotIds: [branchH.snapshot.id, branchG.snapshot.id],
    });
    expect(staleFirst).toMatchObject({
      ok: false,
      code: "snapshot_conflict",
      reason: "live_workspace_drift",
      conflictPaths: ["src/f.txt"],
    });
    expect(staleSecond).toMatchObject({
      ok: false,
      code: "snapshot_conflict",
      reason: "live_workspace_drift",
      conflictPaths: ["src/f.txt"],
    });
  });

  it("enforces snapshots STRICT table indexes, CHECK constraints, branch provenance & ignored-file preservation on promoteWithWal", () => {
    const root = makeTempDir("snap-wal-checks-");
    const ws = join(root, "ws");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "dist"), { recursive: true });
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());

    const store = createSessionStore(db);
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
    const missingSha = createHash("sha256").update("same", "utf8").digest("hex");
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

    // Ignored .env / dist / *.sqlite stay intact across promoteWithWal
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
  });

  it("clones mid-timeline Turn-1 slice on forkCheckpointOp, isolates v3 CoW edits, diffs against base & live, rejects strict_patch drift (409), promotes while preserving .env & dist/, and rewinds to backupCheckpoint", async () => {
    const root = makeTempDir("mgb-fork-cp-");
    const ws = join(root, "real-repo");
    const sandboxRoot = join(root, "sandboxes");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "dist"), { recursive: true });
    writeFileSync(
      join(ws, ".gitignore"),
      ["# repo ignore", ".env", "dist/", "*.log", "!important.log"].join("\n"),
      "utf8",
    );
    writeFileSync(join(ws, ".env"), "OPENAI_API_KEY=local-secret-do-not-touch\n", "utf8");
    writeFileSync(join(ws, "dist", "bundle.js"), "console.log('compiled-v0');\n", "utf8");
    writeFileSync(join(ws, "noise.log"), "ephemeral debug noise\n", "utf8");
    writeFileSync(join(ws, "important.log"), "tracked audit log\n", "utf8");
    writeFileSync(join(ws, "src", "calc.js"), "export const calc = (n) => n;\n", "utf8");

    const db = openDatabase(":memory:");
    const snapshots = getSnapshotStore(db);
    const fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      workspace: getWorkspaceEngine(db),
      snapshots,
      env: { DESK_SANDBOX_ROOT: sandboxRoot },
      onSpawnDelegatedTurn: async (workerSessionId, task) => {
        const worker = fx.store.getWorkerSession(workerSessionId);
        const snap = worker?.activeSnapshotId ? snapshots.getById(worker.activeSnapshotId) : null;
        if (!worker || !snap?.sandboxRelDir) return;
        writeWorkspaceFile(
          snap.sandboxRelDir,
          "src/calc.js",
          "export const calc = (n) => (n * (n + 1)) / 2; // v3 gauss formula\n",
        );
        fx.store.transaction(() => {
          const started = fx.store.startRun({
            threadId: workerSessionId,
            submissionId: `sub_${randomUUID()}`,
            userText: task,
            ownerKind: "human",
          });
          fx.store.completeRun({
            runId: started.runId,
            threadId: workerSessionId,
            replyText: "已完成本轮代码与经验更新。",
          });
          fx.store.saveWorkerReceipt(
            workerSessionId,
            { status: "done", summary: "v3 gauss formula", changedFiles: ["src/calc.js"] },
            "done",
          );
        });
        settleForkedCoworkerTurnOp(fx.ctx, workerSessionId);
      },
    });
    cleanups.push(() => fx.close());

    const topic = fx.ctx.createTopic({
      title: "算法方案对比仓库",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: ws,
    });
    const treePaths = listWorkspaceTree(ws).map((e) => e.path);
    expect(treePaths).toContain("src/calc.js");
    expect(treePaths).toContain("important.log");
    expect(treePaths).not.toContain(".env");
    expect(treePaths).not.toContain("noise.log");
    expect(treePaths.some((p) => p.startsWith("dist"))).toBe(false);

    const workerRes = createCoworkerSessionOp(fx.ctx, {
      topicId: topic.id,
      name: "主线工程师",
    });
    expect(workerRes.status).toBe(201);
    if (workerRes.status !== 201) return;
    const mainWorkerId = workerRes.data.id;

    const runMainlineEditTurn = (userText: string, nextCalcJs: string) => {
      const topicRow = fx.store.getTopic(topic.id);
      if (!topicRow) throw new Error("Topic missing");
      const baselineManifest = scanWorkspaceManifest(ws);
      writeWorkspaceFile(ws, "src/calc.js", nextCalcJs);
      const replyText = "已完成本轮代码与经验更新。";
      fx.store.transaction(() => {
        const started = fx.store.startRun({
          threadId: mainWorkerId,
          submissionId: `sub_${randomUUID()}`,
          userText,
          ownerKind: "human",
        });
        fx.store.completeRun({
          runId: started.runId,
          threadId: mainWorkerId,
          replyText,
        });
        fx.store.saveWorkerReceipt(
          mainWorkerId,
          { status: "done", summary: userText, changedFiles: ["src/calc.js"] },
          "done",
        );
      });
      const worker = fx.store.getWorkerSession(mainWorkerId);
      if (!worker) throw new Error("Worker missing");
      const prepared = prepareTaskCompletionCheckpoint(fx.ctx, {
        worker,
        topic: topicRow,
        baselineManifest,
        receipt: { status: "done", summary: userText, changedFiles: ["src/calc.js"] },
        task: userText,
        replyText,
      });
      const committed = fx.store.transaction(() =>
        commitPreparedTaskCompletionInTx(fx.ctx, {
          workerId: mainWorkerId,
          topic: topicRow,
          prepared,
        }),
      );
      if (!committed.checkpoint) throw new Error("Expected checkpoint");
      return committed.checkpoint;
    };

    const cp1 = runMainlineEditTurn(
      "第一轮：写基础累加 v1",
      "export const calc = (n) => n + 1; // v1 baseline\n",
    );
    expect(cp1.files.map((f) => f.path)).toEqual(["src/calc.js"]);

    runMainlineEditTurn(
      "第二轮：主线改成 for 循环 v2",
      "export function calc(n) {\n  let s = 0;\n  for (let i = 0; i <= n; i++) s += i;\n  return s; // v2 loop\n}\n",
    );
    writeFileSync(join(ws, "dist", "bundle.js"), "console.log('compiled-after-v2');\n", "utf8");
    expect(listCheckpointsOp(fx.ctx, topic.id)).toMatchObject({ status: 200 });

    const forked = forkCheckpointOp(fx.ctx, {
      checkpointId: cp1.id,
      name: "高斯公式分叉",
      prompt: "分叉实验：改用高斯公式 O(1) 方案 v3",
    });
    expect(forked.status).toBe(200);
    if (forked.status !== 200) return;
    expect(forked.data.forkedFromCheckpointId).toBe(cp1.id);
    expect(forked.data.clonedMessageCount).toBe(2);
    expect(forked.data.promptDispatched).toBe(true);

    await new Promise<void>((resolve) => setImmediate(resolve));
    await fx.flushBackground();

    const forkWorkerId = forked.data.workerSession.id;
    const forkSnapshotId = forked.data.snapshotId;
    const forkMsgs = fx.store.listMessages(forkWorkerId);
    expect(forkMsgs).toHaveLength(4);
    const forkTranscript = forkMsgs.map((m) => m.text).join("\n");
    expect(forkTranscript).toContain("第一轮：写基础累加 v1");
    expect(forkTranscript).not.toContain("第二轮：主线改成 for 循环 v2");

    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v2 loop");
    expect(fx.store.listMessages(mainWorkerId)).toHaveLength(4);

    const diffVsBase = snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: ws,
      snapshotId: forkSnapshotId,
      relPath: "src/calc.js",
      against: "base",
    });
    expect(diffVsBase.ok).toBe(true);
    if (diffVsBase.ok) {
      expect(diffVsBase.diff.change).toBe("modified");
      expect(diffVsBase.diff.baseText).toContain("v1 baseline");
      expect(diffVsBase.diff.branchText).toContain("v3 gauss formula");
    }

    const diffVsLive = snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: ws,
      snapshotId: forkSnapshotId,
      relPath: "src/calc.js",
      against: "live",
    });
    expect(diffVsLive.ok).toBe(true);
    if (diffVsLive.ok) {
      expect(diffVsLive.diff.change).toBe("modified");
      expect(diffVsLive.diff.baseText).toContain("v2 loop");
      expect(diffVsLive.diff.branchText).toContain("v3 gauss formula");
    }

    const disposableFork = forkCheckpointOp(fx.ctx, {
      checkpointId: cp1.id,
      name: "待丢弃分叉",
    });
    expect(disposableFork.status).toBe(200);
    if (disposableFork.status !== 200) return;
    const disposableSnap = snapshots.getById(disposableFork.data.snapshotId);
    const discarded = discardForkOp(fx.ctx, { workerId: disposableFork.data.workerSession.id });
    expect(discarded.status).toBe(200);
    if (discarded.status === 200) {
      expect(discarded.data.discarded).toBe(true);
      expect(discarded.data.workerSession.dismissedAt).not.toBeNull();
    }
    if (disposableSnap?.sandboxRelDir) {
      expect(existsSync(disposableSnap.sandboxRelDir)).toBe(false);
    }

    expect(
      promoteForkOp(fx.ctx, {
        workerId: forkWorkerId,
        strategy: "strict_patch",
      }),
    ).toEqual({ status: 409, code: "live_workspace_drift" });

    const promoted = promoteForkOp(fx.ctx, {
      workerId: forkWorkerId,
      note: "采纳 O(1) 高斯公式实现",
    });
    expect(promoted.status).toBe(200);
    if (promoted.status !== 200) return;
    expect(promoted.data.workerSession.activeSnapshotId).toBeNull();
    expect(promoted.data.backupCheckpoint).not.toBeNull();
    expect(promoted.data.promotedMemoryIds).toEqual([]);

    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v3 gauss formula");
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe(
      "OPENAI_API_KEY=local-secret-do-not-touch\n",
    );
    expect(readFileSync(join(ws, "dist", "bundle.js"), "utf8")).toBe(
      "console.log('compiled-after-v2');\n",
    );

    const backupId = promoted.data.backupCheckpoint?.id ?? "";
    const rewoundBack = rewindCheckpointOp(fx.ctx, backupId, { mode: "files_only" });
    expect(rewoundBack.status).toBe(200);
    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v2 loop");
    expect(existsSync(join(ws, ".env"))).toBe(true);
    expect(existsSync(join(ws, "dist", "bundle.js"))).toBe(true);
  });
});
