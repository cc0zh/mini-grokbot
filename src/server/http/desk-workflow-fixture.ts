import { join } from "node:path";
import {
  type WorkflowBlueprint,
  workflowNodeRuntimeStateSchema,
} from "../../shared/workflow-protocol.js";
import { forkSnapshotOp, refreshSnapshotStateOp } from "../session/session-snapshots.js";
import { getWorkflowStore } from "../workflow/workflow-store.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import { writeWorkspaceFile } from "../workspace/workspace-fs.js";
import type { DeskFixture } from "./desk-service-fixture.js";

const blueprint: WorkflowBlueprint = {
  title: "基于方案B继续衍生",
  entryNodeId: "prepare",
  autoPromoteOnVerify: false,
  nodes: [
    {
      kind: "task",
      nodeId: "prepare",
      title: "方案拆解",
      agentType: "scout",
      promptTemplate: "分析现有切分",
      sandboxMode: "readonly_shared",
    },
    {
      kind: "task",
      nodeId: "impl_b1",
      title: "B1子方案",
      agentType: "worker",
      promptTemplate: "实现 B1",
      sandboxMode: "cow_isolated",
    },
    {
      kind: "task",
      nodeId: "impl_b2",
      title: "B2子方案",
      agentType: "worker",
      promptTemplate: "实现 B2",
      sandboxMode: "cow_isolated",
    },
    {
      kind: "task",
      nodeId: "impl_b3",
      title: "已清理方案",
      agentType: "worker",
      promptTemplate: "实现 B3",
      sandboxMode: "cow_isolated",
    },
    {
      kind: "join",
      nodeId: "join_arena",
      title: "对比裁决",
      joinMode: "human_compare_pick",
      waitPolicy: "all_settled",
    },
  ],
  edges: [
    {
      kind: "fork",
      edgeId: "fork_1",
      fromNodeId: "prepare",
      branches: [
        { branchKey: "branch_1", label: "B1子方案", targetNodeId: "impl_b1" },
        { branchKey: "branch_2", label: "B2子方案", targetNodeId: "impl_b2" },
        { branchKey: "branch_3", label: "已清理方案", targetNodeId: "impl_b3" },
      ],
    },
    { kind: "next", edgeId: "e1", fromNodeId: "impl_b1", toNodeId: "join_arena" },
    { kind: "next", edgeId: "e2", fromNodeId: "impl_b2", toNodeId: "join_arena" },
    { kind: "next", edgeId: "e3", fromNodeId: "impl_b3", toNodeId: "join_arena" },
    {
      kind: "loop",
      edgeId: "loop_1",
      fromNodeId: "join_arena",
      toNodeId: "prepare",
      onCondition: "gate_failed",
      maxBounces: 2,
    },
  ],
};

export function seedArena(fx: DeskFixture, topicId: string) {
  const { store, db } = fx;
  const snapshots = getSnapshotStore(db);
  const workflows = getWorkflowStore(db);
  const ctx = { store, snapshots, env: { DESK_SANDBOX_ROOT: join(fx.root, "sandboxes") } };
  const fork = (workflowRunId: string, branchKey: string, parentSnapshotId?: string) => {
    const result = forkSnapshotOp(ctx, {
      topicId,
      workflowRunId,
      branchKey,
      parentSnapshotId: parentSnapshotId ?? null,
    });
    if (!result.ok || !result.sandboxDir) throw new Error("could not fork candidate");
    return result.snapshot;
  };
  const parent = fork("wf-parent", "branch_2");
  const root = fork("wf-arena", "main", parent.id);
  const verifier = store.createWorkerSession({
    topicId,
    workflowRunId: "wf-arena",
    workflowNodeId: "prepare",
    name: "方案拆解",
    workerState: "done",
  });
  const { runId } = fx.seedTurn(verifier.id, "验证候选方案", "拆解通过");
  const [receipt] = store.receipts.recordTurnExecutions({
    threadId: verifier.id,
    runId,
    workspacePath: fx.workspace,
    executions: [
      {
        seq: 1,
        toolCallId: "verify",
        toolName: "run_project_script",
        args: { command: "node", args: ["check.mjs"] },
        ok: true,
        durationMs: 1200,
        rawOutput: "PASS 12 tests",
      },
    ],
  });
  if (!receipt) throw new Error("missing verification receipt");
  const branches = ["verified", "conflicted", "dropped"] as const;
  const candidates = branches.map((status, i) => {
    const candidate = fork("wf-arena", `branch_${i + 1}`, root.id);
    if (!candidate.sandboxRelDir) throw new Error("missing branch sandbox");
    writeWorkspaceFile(candidate.sandboxRelDir, "src/app.ts", `export const value = ${43 + i};\n`);
    const refreshed = refreshSnapshotStateOp(ctx, candidate.id);
    if (!refreshed.ok) throw new Error("missing branch changes");
    snapshots.markStatus(
      candidate.id,
      status,
      status === "dropped"
        ? { clearSandboxRelDir: true }
        : { verifyReceiptId: receipt.receiptId, verifySummary: "PASS 12 tests" },
    );
    return candidate.id;
  });

  const updatedAt = new Date().toISOString();
  const prepare = workflowNodeRuntimeStateSchema.parse({
    nodeId: "prepare",
    status: "passed",
    workerSessionId: verifier.id,
    snapshotId: root.id,
    bounceCount: 1,
    verifyReceiptId: receipt.receiptId,
    verifySummary: "拆解通过",
    verifyStdout: "check ok",
    updatedAt,
  });
  const arena = workflows.createRun({
    id: "wf-arena",
    topicId,
    rootSnapshotId: root.id,
    blueprint,
    title: blueprint.title,
    presetId: "arena-compare",
    triggerSource: "secretary",
    status: "waiting_human",
    nodeStates: { prepare },
    edgeBounces: { loop_1: 1 },
  });
  const decision = store.createAttentionItem({
    type: "NEED_DECISION",
    topicId,
    workerSessionId: null,
    payload: {
      workflowRunId: arena.id,
      workflowTitle: arena.title,
      summary: "候选分支已完成门禁验证，请对比裁决。",
    },
  });
  return { arena, decision, candidateId: candidates[0], workflows };
}

export function seedInterruptibleWorkflows(fx: DeskFixture, topicId: string) {
  const workflows = getWorkflowStore(fx.db);
  const snapshots = getSnapshotStore(fx.db);
  for (const status of ["running", "failed"] as const) {
    const failed = status === "failed";
    const id = failed ? "wf-fail" : "wf-run";
    const title = failed ? "失败待续跑流水线" : "运行中流水线";
    const snap = forkSnapshotOp(
      { store: fx.store, snapshots, env: { DESK_SANDBOX_ROOT: join(fx.root, "sandboxes") } },
      { topicId, branchKey: "main", workflowRunId: id },
    );
    if (!snap.ok) throw new Error("could not create workflow root");
    workflows.createRun({
      id,
      topicId,
      title,
      blueprint: { ...blueprint, title },
      rootSnapshotId: snap.snapshot.id,
      status,
      nodeStates: {
        prepare: workflowNodeRuntimeStateSchema.parse({
          nodeId: "prepare",
          status,
          snapshotId: snap.snapshot.id,
          updatedAt: new Date().toISOString(),
        }),
      },
    });
  }
}
