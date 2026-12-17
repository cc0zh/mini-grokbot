import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
} from "../contracts/driver-port.js";
import type { WorkflowRunSummary } from "../contracts/workflow-schemas.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import { buildSituationXml } from "../runtime/desk-prompt-parts.js";
import { TEST_DEFINED_TOOLS } from "../runtime/tool-test-fixture.js";
import type { ProjectToolRuntimeContext } from "../runtime/tools/define-tool.js";

const fxTool = (id: string) => {
  const found = TEST_DEFINED_TOOLS.find((t) => t.descriptor.id === id);
  if (!found) throw new Error(`Missing fixture tool: ${id}`);
  return found;
};

import { prepareCheckpointDiffAssets } from "../state/checkpoints.js";
import { openDatabase } from "../state/db.js";
import {
  editWorkspaceFile,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { selectTopicWorkflowSummaries } from "./desk-actions.js";
import { DeskCoordinator } from "./desk-coordinator.js";
import { createCoworkerSessionOp, rewindCheckpointOp } from "./project-operations.js";
import {
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  resolveSnapshotExecutionDir,
} from "./snapshot-operations.js";
import { dispatchWorkflowOp, promoteWorkflowBranchOp } from "./workflow-runner.js";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function computeTreeSha256(wsPath: string): string {
  return SnapshotMergePolicy.computeTreeSha256(scanWorkspaceManifest(wsPath));
}

function makeWorkspaceHooks() {
  return {
    listProjectFiles: (_topicId: string, wsPath: string | null) =>
      wsPath ? listWorkspaceTree(wsPath) : { ok: false, code: "workspace_not_bound" },
    readProjectFile: (
      _topicId: string,
      wsPath: string | null,
      relPath: string,
      options?: { offset?: number; limit?: number },
    ) =>
      wsPath
        ? readWorkspaceFileRange(wsPath, relPath, options)
        : { ok: false, code: "workspace_not_bound" },
    writeProjectFile: (
      _topicId: string,
      wsPath: string | null,
      relPath: string,
      content: string,
    ) =>
      wsPath
        ? writeWorkspaceFile(wsPath, relPath, content)
        : { ok: false, code: "workspace_not_bound" },
    editProjectFile: (
      _topicId: string,
      wsPath: string | null,
      input: Parameters<typeof editWorkspaceFile>[2] & { path: string },
    ) =>
      wsPath
        ? editWorkspaceFile(wsPath, input.path, input)
        : { ok: false, code: "workspace_not_bound" },
    runProjectScript: (wsPath: string | null) => ({
      ok: true,
      exitCode: 0,
      stdout: "VERIFY_OK\n",
      stderr: "",
      durationMs: 1,
      ...(wsPath ? { postExecTreeSha256: computeTreeSha256(wsPath) } : {}),
    }),
  };
}

function makeOkResult(
  text: string,
  extra?: Partial<AgentTurnExecutionResult["evidence"]>,
): AgentTurnExecutionResult {
  return {
    status: "completed",
    finalTurnText: text,
    lastAnyTurnText: text,
    stopReason: "stop",
    errorMessage: null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 1,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: {
      dispatchedWorkers: [],
      changedFiles: [],
      verificationNotes: [],
      askRequest: null,
      ...extra,
    },
  };
}

async function waitForWorkflowStatus(
  desk: DeskCoordinator,
  workflowRunId: string,
  expected: WorkflowRunSummary["status"],
): Promise<WorkflowRunSummary> {
  const immediate = desk.store.workflows.getSummaryById(workflowRunId);
  if (immediate?.status === expected) return immediate;
  const ac = new AbortController();
  try {
    for await (const frame of desk.events.follow(0, ac.signal)) {
      if (!frame) continue;
      const latest = desk.store.workflows.getSummaryById(workflowRunId);
      if (latest?.status === expected) {
        return latest;
      }
      if (latest && (latest.status === "failed" || latest.status === "cancelled")) {
        throw new Error(
          `Workflow ${workflowRunId} terminated as ${latest.status} while waiting for ${expected}`,
        );
      }
    }
  } finally {
    ac.abort();
  }
  throw new Error(`Event stream ended before workflow ${workflowRunId} reached ${expected}`);
}

describe("concurrent candidate branches, cross-branch reads, drift promotion & multi-gen derivation", () => {
  const makeEnv = (root: string): NodeJS.ProcessEnv => ({
    DESK_SANDBOX_ROOT: path.join(root, "sandboxes"),
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
  });

  it.concurrent("1. isolates waiting_human candidate branches from main-workspace checkpoint rewind and reconciles orphan waiting_human workflows", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-branch-rewind-"));
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const resumeFile = path.join(ws, "resume.md");
    writeFileSync(resumeFile, "# V1 initial\n", "utf8");

    const db = openDatabase(":memory:");
    const env = makeEnv(root);
    const hooks = makeWorkspaceHooks();

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req: AgentTurnExecutionRequest) => {
        if (req.toolSpec.plane === "data") {
          const nodeId = req.toolSpec.workflowNodeId ?? "";
          if (nodeId === "prepare") {
            return makeOkResult("契约：直接修改根目录 resume.md");
          }
          const execRoot = req.toolSpec.executionRootDir;
          if (!execRoot) throw new Error("Missing executionRootDir for branch worker");
          const variant = nodeId.includes("branch_1") ? "# Branch A\n" : "# Branch B\n";
          writeWorkspaceFile(execRoot, "resume.md", variant);
          const treeSha = computeTreeSha256(execRoot);
          return makeOkResult(`已完成 ${nodeId}`, {
            changedFiles: ["resume.md"],
            fileMutations: [{ path: "resume.md", seq: 1 }],
            currentTreeSha256: treeSha,
          });
        }
        return makeOkResult("ok");
      },
    };

    const desk = new DeskCoordinator(db, driver, env, null, null, null, hooks);
    try {
      const topic = desk.createTopic({
        title: "简历优化",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      const m0 = {};
      const m1 = scanWorkspaceManifest(ws);
      const cp1 = desk.store.checkpoints.commitPrepared(
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: m0,
          currentManifest: m1,
          taskId: null,
          kind: "task_complete",
          intentSummary: "初版简历 V1",
        }),
      );

      writeFileSync(resumeFile, "# V2 main\n", "utf8");
      const m2 = scanWorkspaceManifest(ws);
      const cp2 = desk.store.checkpoints.commitPrepared(
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: m1,
          currentManifest: m2,
          taskId: null,
          kind: "task_complete",
          intentSummary: "主线改版 V2",
        }),
      );

      const dispatched = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        presetId: "arena-compare",
        title: "并发候选简历对比",
        prompt: "产出两版简历",
        verifyCommand: "node -e 0",
        branches: ["严谨架构版", "高并发实战版"],
      });
      expect(dispatched.status).toBe(200);
      if (dispatched.status !== 200) throw new Error("dispatch failed");
      const wfId = dispatched.data.workflowRun.id;

      const settled = await waitForWorkflowStatus(desk, wfId, "waiting_human");
      expect(settled.branches).toHaveLength(2);

      writeFileSync(path.join(ws, "fusion.md"), "# Bad fusion\n", "utf8");
      const m3 = scanWorkspaceManifest(ws);
      desk.store.checkpoints.commitPrepared(
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: m2,
          currentManifest: m3,
          taskId: null,
          kind: "task_complete",
          intentSummary: "主线融合草稿 V3",
        }),
      );

      // Rewind main workspace back to checkpoint #2!
      const rewound = rewindCheckpointOp(desk.ctx, cp2.id);
      expect(rewound.status).toBe(200);
      expect(existsSync(path.join(ws, "fusion.md"))).toBe(false);
      expect(readFileSync(resumeFile, "utf8")).toBe("# V2 main\n");

      // Candidate branches & sandboxes & open attention MUST remain completely untouched!
      const afterRewind = desk.store.workflows.getSummaryById(wfId);
      expect(afterRewind?.status).toBe("waiting_human");
      for (const br of afterRewind?.branches ?? []) {
        const snap = desk.store.snapshots.getById(br.snapshotId);
        expect(snap?.status).toBe("verified");
        expect(Boolean(snap?.sandboxRelDir && existsSync(snap.sandboxRelDir))).toBe(true);
      }
      const openAttentions = desk.store
        .listAttentionItems({ status: "open", topicId: topic.id })
        .filter((item) => (item.payload as { workflowRunId?: string }).workflowRunId === wfId);
      expect(openAttentions).toHaveLength(1);

      // Simulate all non-root snapshots of wfId becoming dropped (orphan waiting_human state),
      // then rewind to cp1 -> orphan waiting_human workflow is automatically cancelled & attention dismissed!
      for (const br of afterRewind?.branches ?? []) {
        desk.store.dropSnapshotSubtreeInTx(br.snapshotId);
      }
      expect(rewindCheckpointOp(desk.ctx, cp1.id).status).toBe(200);
      expect(desk.store.workflows.getSummaryById(wfId)?.status).toBe("cancelled");
      const remainingOpen = desk.store
        .listAttentionItems({ status: "open", topicId: topic.id })
        .filter((item) => (item.payload as { workflowRunId?: string }).workflowRunId === wfId);
      expect(remainingOpen).toHaveLength(0);
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("2. persists CAS blobs on refresh, guards dropped cow_isolated snapshots against main-workspace fallback, and promotes human branch overlays with automatic rewind_backup on drift", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-branch-drift-"));
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "resume.md"), "line-0\n", "utf8");

    const db = openDatabase(":memory:");
    const env = makeEnv(root);
    const hooks = makeWorkspaceHooks();

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req: AgentTurnExecutionRequest) => {
        if (req.toolSpec.plane === "data") {
          const nodeId = req.toolSpec.workflowNodeId ?? "";
          if (nodeId === "prepare") return makeOkResult("契约就绪");
          const execRoot = req.toolSpec.executionRootDir as string;
          const body = nodeId.includes("branch_1") ? "branch-1-text\n" : "branch-2-winner\n";
          writeWorkspaceFile(execRoot, "resume.md", body);
          writeWorkspaceFile(execRoot, "highlights.md", `extra-${nodeId}\n`);
          const treeSha = computeTreeSha256(execRoot);
          return makeOkResult("done", {
            changedFiles: ["resume.md", "highlights.md"],
            fileMutations: [
              { path: "resume.md", seq: 1 },
              { path: "highlights.md", seq: 2 },
            ],
            currentTreeSha256: treeSha,
          });
        }
        return makeOkResult("ok");
      },
    };

    const desk = new DeskCoordinator(db, driver, env, null, null, null, hooks);
    try {
      const topic = desk.createTopic({
        title: "漂移合入验证",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      const dispatched = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        presetId: "arena-compare",
        title: "漂移容忍测试",
        prompt: "写简历",
        verifyCommand: "node -e 0",
        branches: ["方案A", "方案B"],
      });
      if (dispatched.status !== 200) throw new Error("dispatch failed");
      const wf = await waitForWorkflowStatus(desk, dispatched.data.workflowRun.id, "waiting_human");

      const branch1 = wf.branches.find((b) => b.branchKey === "branch_1");
      const branch2 = wf.branches.find((b) => b.branchKey === "branch_2");
      if (!branch1 || !branch2) throw new Error("missing branches");

      // CAS blobs for branch_2 outputs were persisted immediately upon branch settle!
      expect(existsSync(path.join(ws, ".desk", "blobs", sha256("branch-2-winner\n")))).toBe(true);

      // Drop branch_1 and write unrelated main-workspace file -> dropped snapshot must NEVER scan main workspace
      // and summary must report verifyStatus === "failed" even though verify_gate had passed!
      desk.store.dropSnapshotSubtreeInTx(branch1.snapshotId);
      const droppedSnap = desk.store.snapshots.getById(branch1.snapshotId);
      if (!droppedSnap) throw new Error("missing droppedSnap");
      expect(resolveSnapshotExecutionDir(desk.store, droppedSnap, ws).executionRootDir).toBeNull();

      writeFileSync(path.join(ws, "resume.md"), "main-drifted-edit\n", "utf8");
      writeFileSync(path.join(ws, "unrelated-notes.md"), "keep-me\n", "utf8");

      expect(promoteSnapshotOp(desk.ctx, { snapshotId: branch1.snapshotId })).toEqual({
        ok: false,
        code: "invalid_snapshot_status",
      });
      expect(
        desk.store.snapshots
          .getById(branch1.snapshotId)
          ?.writeSet.some((w) => w.path === "unrelated-notes.md"),
      ).toBe(false);
      const summaryWithDropped = desk.store.workflows.getSummaryById(wf.id);
      expect(
        summaryWithDropped?.branches.find((b) => b.branchKey === "branch_1")?.verifyStatus,
      ).toBe("failed");

      // Strict automated promotion on branch_2 detects live_workspace_drift,
      // while human promoteWorkflowBranch (adopt_branch_tree) succeeds, preserves unrelated-notes.md,
      // and creates an automatic rewind_backup checkpoint of main-drifted-edit!
      const strictRes = promoteSnapshotOp(desk.ctx, {
        snapshotId: branch2.snapshotId,
        strategy: "strict_patch",
      });
      expect(strictRes.ok).toBe(false);
      if (!strictRes.ok) {
        expect(strictRes.code).toBe("snapshot_conflict");
      }

      const humanPromo = promoteWorkflowBranchOp(desk.ctx, {
        workflowRunId: wf.id,
        branchKey: "branch_2",
      });
      expect(humanPromo.status).toBe(200);
      if (humanPromo.status !== 200) throw new Error("human promote failed");
      expect(humanPromo.data.backupCheckpointId).toBeTruthy();

      expect(readFileSync(path.join(ws, "resume.md"), "utf8")).toBe("branch-2-winner\n");
      expect(readFileSync(path.join(ws, "highlights.md"), "utf8")).toBe("extra-impl_branch_2\n");
      expect(readFileSync(path.join(ws, "unrelated-notes.md"), "utf8")).toBe("keep-me\n");

      // Rewinding to backupCheckpointId restores the drifted main-workspace edit cleanly!
      const backupId = humanPromo.data.backupCheckpointId as string;
      expect(rewindCheckpointOp(desk.ctx, backupId).status).toBe(200);
      expect(readFileSync(path.join(ws, "resume.md"), "utf8")).toBe("main-drifted-edit\n");
      expect(existsSync(path.join(ws, "highlights.md"))).toBe(false);
      expect(readFileSync(path.join(ws, "unrelated-notes.md"), "utf8")).toBe("keep-me\n");
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("3. supports cross-branch read_project_file/list_project_files by snapshotId without polluting main freshness, and multi-generation derivation (B -> B1, B2) with cumulative promotion", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-branch-derive-"));
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "doc.md"), "base-v0\n", "utf8");

    const db = openDatabase(":memory:");
    const env = makeEnv(root);
    const hooks = makeWorkspaceHooks();

    let coworkerCrossBranchRead: unknown = null;
    let coworkerCrossBranchList: unknown = null;
    let resolveFuseTurn: (() => void) | null = null;
    let rejectFuseTurn: ((err: unknown) => void) | null = null;
    const fuseTurnDone = new Promise<void>((res, rej) => {
      resolveFuseTurn = res;
      rejectFuseTurn = rej;
    });

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req: AgentTurnExecutionRequest) => {
        const toolSpec = req.toolSpec;
        if (toolSpec.plane !== "data") return makeOkResult("ok");
        const promptText = req.promptSpec.plane === "data" ? req.promptSpec.inputText : "";
        const execRoot = toolSpec.executionRootDir ?? toolSpec.topic.workspacePath;

        // Main-workspace coworker cross-branch read test ("B + D 融合")
        if (promptText.startsWith("FUSE_FROM:")) {
          const snapBId = promptText.slice("FUSE_FROM:".length).trim();
          const topicId = toolSpec.topic.id;
          const toolCtx: ProjectToolRuntimeContext = {
            executionRootDir: execRoot,
            listProjectFiles: () => hooks.listProjectFiles(topicId, execRoot),
            readProjectFile: (p, opts) => hooks.readProjectFile(topicId, execRoot, p, opts),
            writeProjectFile: (p, c) => hooks.writeProjectFile(topicId, execRoot, p, c),
            editProjectFile: (inp) => hooks.editProjectFile?.(topicId, execRoot, inp),
            ...(toolSpec.listSnapshotFiles
              ? { listSnapshotFiles: (sid: string) => toolSpec.listSnapshotFiles?.(sid) }
              : {}),
            ...(toolSpec.readSnapshotFile
              ? { readSnapshotFile: (inp) => toolSpec.readSnapshotFile?.(inp) }
              : {}),
          };

          // Seed main-workspace freshness receipt for doc.md ("base-v0\n")
          const mainRead = await fxTool("read_project_file").execute(toolCtx, { path: "doc.md" });
          desk.store.receipts.recordTurnExecutions({
            threadId: req.threadId,
            runId: req.runId,
            workspacePath: ws,
            executionRootDir: execRoot,
            executions: [
              {
                seq: 1,
                toolCallId: "tc-read-main",
                toolName: "read_project_file",
                args: { path: "doc.md" },
                ok: !mainRead.isError,
                durationMs: 1,
                rawOutput: JSON.stringify(mainRead.details),
              },
            ],
          });

          const listSnapRes = await fxTool("list_project_files").execute(toolCtx, {
            snapshotId: snapBId,
          });
          coworkerCrossBranchList = listSnapRes.details;

          const readSnapOnly = await fxTool("read_project_file").execute(toolCtx, {
            path: "b-only.md",
            snapshotId: snapBId,
          });
          coworkerCrossBranchRead = readSnapOnly.details;

          // Cross-branch read of doc.md (which has "gen1-B\n" in snapshot B!)
          const readSnapDoc = await fxTool("read_project_file").execute(toolCtx, {
            path: "doc.md",
            snapshotId: snapBId,
          });
          desk.store.receipts.recordTurnExecutions({
            threadId: req.threadId,
            runId: req.runId,
            workspacePath: ws,
            executionRootDir: execRoot,
            executions: [
              {
                seq: 2,
                toolCallId: "tc-read-snap",
                toolName: "read_project_file",
                args: { path: "doc.md", snapshotId: snapBId },
                ok: !readSnapDoc.isError,
                durationMs: 1,
                rawOutput: JSON.stringify(readSnapDoc.details),
              },
            ],
          });

          try {
            // Freshness check on main-workspace doc.md MUST remain ok (not poisoned by snapshot B's read)!
            expect(toolSpec.checkFileWriteFreshness?.("doc.md")).toEqual({ ok: true });
            const editRes = await fxTool("edit_project_file").execute(toolCtx, {
              path: "doc.md",
              oldText: "base-v0",
              newText: "base-v0-checked",
            });
            expect(editRes.isError).toBe(false);
            await fxTool("write_project_file").execute(toolCtx, {
              path: "doc.md",
              content: "base-v0\n",
            });
            resolveFuseTurn?.();
            return makeOkResult("融合审阅完成");
          } catch (err) {
            rejectFuseTurn?.(err);
            throw err;
          }
        }

        const nodeId = toolSpec.workflowNodeId ?? "";
        if (nodeId === "prepare") {
          return makeOkResult("契约确认");
        }
        if (!execRoot) throw new Error("Missing execRoot");
        const isGen2 = promptText.includes("GEN2_DERIVE");

        if (!isGen2) {
          if (nodeId.includes("branch_1")) {
            writeWorkspaceFile(execRoot, "doc.md", "gen1-A\n");
          } else {
            writeWorkspaceFile(execRoot, "doc.md", "gen1-B\n");
            writeWorkspaceFile(execRoot, "b-only.md", "created-in-B\n");
          }
        } else {
          // Generation 2 (B1, B2) MUST inherit B's uncommitted files ("gen1-B\n" and "created-in-B\n")!
          expect(readFileSync(path.join(execRoot, "doc.md"), "utf8")).toBe("gen1-B\n");
          expect(readFileSync(path.join(execRoot, "b-only.md"), "utf8")).toBe("created-in-B\n");
          if (nodeId.includes("branch_1")) {
            writeWorkspaceFile(execRoot, "doc.md", "gen2-B1\n");
          } else {
            writeWorkspaceFile(execRoot, "doc.md", "gen2-B2-final\n");
            writeWorkspaceFile(execRoot, "b2-extra.md", "added-in-B2\n");
          }
        }

        const treeSha = computeTreeSha256(execRoot);
        return makeOkResult("done", {
          changedFiles: ["doc.md"],
          fileMutations: [{ path: "doc.md", seq: 1 }],
          currentTreeSha256: treeSha,
        });
      },
    };

    const desk = new DeskCoordinator(db, driver, env, null, null, null, hooks);
    try {
      const topic = desk.createTopic({
        title: "多代分支衍生",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      // Generation 1: A & B
      const gen1Res = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        presetId: "arena-compare",
        title: "第一代赛马",
        prompt: "GEN1",
        verifyCommand: "node -e 0",
        branches: ["方案A", "方案B"],
      });
      if (gen1Res.status !== 200) throw new Error("gen1 dispatch failed");
      const wf1 = await waitForWorkflowStatus(desk, gen1Res.data.workflowRun.id, "waiting_human");
      const branchB = wf1.branches.find((b) => b.branchKey === "branch_2");
      if (!branchB) throw new Error("missing branch_2");

      // Verify Position 3 <desk-situation> exposes candidate branch snapshotId & files to Secretary!
      const workflowsForSituation = selectTopicWorkflowSummaries(
        desk.store.workflows.listSummariesByTopic(topic.id, 30),
      );
      const situationXml = buildSituationXml({
        openAttentionCount: 1,
        topics: [
          {
            topicId: topic.id,
            title: topic.title,
            openAttentionCount: 1,
            activeCoworkerCount: 0,
            maxActiveCoworkers: 4,
            workers: [],
            workflows: workflowsForSituation,
          },
        ],
      });
      expect(situationXml.xml).toContain(`snapshotId="${branchB.snapshotId}"`);
      expect(situationXml.xml).toContain("b-only.md");

      // Cross-branch read from a main-workspace coworker ("B + D 融合")
      const sessionCreated = createCoworkerSessionOp(desk.ctx, {
        topicId: topic.id,
        name: "融合执行者",
      });
      if (sessionCreated.status !== 201) throw new Error("createCoworkerSession failed");
      const coworkerId = sessionCreated.data.id;
      await desk.sendMessage(coworkerId, {
        submissionId: "sub-fuse-1",
        text: `FUSE_FROM:${branchB.snapshotId}`,
      });
      await fuseTurnDone;

      expect(coworkerCrossBranchList).toMatchObject({
        ok: true,
        snapshotId: branchB.snapshotId,
      });
      expect(coworkerCrossBranchRead).toMatchObject({
        ok: true,
        snapshotId: branchB.snapshotId,
        path: "b-only.md",
        content: "created-in-B\n",
      });

      // Generation 2: Derive B1 & B2 from Branch B (without promoting B to main workspace!)
      expect(existsSync(path.join(ws, "b-only.md"))).toBe(false);
      const gen2Res = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        baseSnapshotId: branchB.snapshotId,
        presetId: "arena-compare",
        title: "基于方案B继续衍生",
        prompt: "GEN2_DERIVE",
        verifyCommand: "node -e 0",
        branches: ["B1子方案", "B2子方案"],
      });
      expect(gen2Res.status).toBe(200);
      if (gen2Res.status !== 200) throw new Error("gen2 dispatch failed");
      const wf2 = await waitForWorkflowStatus(desk, gen2Res.data.workflowRun.id, "waiting_human");

      expect(wf2.derivedFrom).toEqual({
        snapshotId: branchB.snapshotId,
        branchKey: "branch_2",
        workflowRunId: wf1.id,
      });

      const branchB2 = wf2.branches.find((b) => b.branchKey === "branch_2");
      if (!branchB2) throw new Error("missing B2");
      expect(branchB2.writeSet.map((w) => w.path).sort()).toEqual([
        "b-only.md",
        "b2-extra.md",
        "doc.md",
      ]);

      // Diff inspector against="base" shows cumulative diff from main baseline ("base-v0") -> "gen2-B2-final"
      const diffRes = desk.store.snapshots.readFileDiff({
        topicId: topic.id,
        workspacePath: ws,
        snapshotId: branchB2.snapshotId,
        relPath: "doc.md",
        against: "base",
      });
      expect(diffRes.ok).toBe(true);
      if (diffRes.ok) {
        expect(diffRes.diff.baseText).toBe("base-v0\n");
        expect(diffRes.diff.branchText).toBe("gen2-B2-final\n");
        expect(diffRes.diff.unifiedDiff).toContain("-base-v0");
        expect(diffRes.diff.unifiedDiff).toContain("+gen2-B2-final");
      }

      // Promoting B2 applies cumulative (main -> B -> B2) files AND settles both wf2 and parent wf1!
      const promoB2 = promoteWorkflowBranchOp(desk.ctx, {
        workflowRunId: wf2.id,
        branchKey: "branch_2",
      });
      expect(promoB2.status).toBe(200);
      expect(readFileSync(path.join(ws, "doc.md"), "utf8")).toBe("gen2-B2-final\n");
      expect(readFileSync(path.join(ws, "b-only.md"), "utf8")).toBe("created-in-B\n");
      expect(readFileSync(path.join(ws, "b2-extra.md"), "utf8")).toBe("added-in-B2\n");

      expect(desk.store.workflows.getSummaryById(wf2.id)?.status).toBe("completed");
      expect(desk.store.workflows.getSummaryById(wf1.id)?.status).toBe("completed");
      expect(desk.store.snapshots.getById(branchB.snapshotId)?.status).toBe("promoted");
      const openWfAttentions = desk.store
        .listAttentionItems({ status: "open", topicId: topic.id })
        .filter((item) => {
          const id = (item.payload as { workflowRunId?: string }).workflowRunId;
          return id === wf1.id || id === wf2.id;
        });
      expect(openWfAttentions).toHaveLength(0);

      const postPromoRefresh = refreshSnapshotStateOp(
        { store: desk.store, env } as Parameters<typeof refreshSnapshotStateOp>[0],
        branchB2.snapshotId,
      );
      expect(postPromoRefresh.ok).toBe(true);
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
