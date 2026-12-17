import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WorkflowBlueprint, WorkflowRunSummary } from "../../contracts/workflow-schemas.js";
import { InlineWorkflowBlock } from "./InlineWorkflowBlock.js";

function makeArenaSummary(overrides?: Partial<WorkflowRunSummary>): WorkflowRunSummary {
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
        promptTemplate: "prepare",
        sandboxMode: "readonly_shared",
      },
      {
        kind: "task",
        nodeId: "impl_branch_1",
        title: "B1子方案",
        agentType: "worker",
        promptTemplate: "b1",
        sandboxMode: "cow_isolated",
      },
      {
        kind: "task",
        nodeId: "impl_branch_2",
        title: "B2子方案",
        agentType: "worker",
        promptTemplate: "b2",
        sandboxMode: "cow_isolated",
      },
      {
        kind: "task",
        nodeId: "impl_branch_3",
        title: "已清理方案",
        agentType: "worker",
        promptTemplate: "b3",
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
          { branchKey: "branch_1", label: "B1子方案", targetNodeId: "impl_branch_1" },
          { branchKey: "branch_2", label: "B2子方案", targetNodeId: "impl_branch_2" },
          { branchKey: "branch_3", label: "已清理方案", targetNodeId: "impl_branch_3" },
        ],
      },
      { kind: "next", edgeId: "e1", fromNodeId: "impl_branch_1", toNodeId: "join_arena" },
      { kind: "next", edgeId: "e2", fromNodeId: "impl_branch_2", toNodeId: "join_arena" },
      { kind: "next", edgeId: "e3", fromNodeId: "impl_branch_3", toNodeId: "join_arena" },
    ],
  };

  return {
    id: "wf-derived-1",
    topicId: "topic-1",
    rootSnapshotId: "snap-root",
    derivedFrom: {
      snapshotId: "snap-parent-b",
      branchKey: "branch_2",
      workflowRunId: "wf-parent-1",
    },
    presetId: "arena-compare",
    presetSource: "builtin",
    triggerSource: "secretary",
    scheduleId: null,
    stoppedByUser: false,
    title: "基于方案B继续衍生",
    status: "waiting_human",
    mergedCheckpointId: null,
    blueprint,
    nodeStates: {},
    edgeBounces: {},
    branches: [
      {
        branchKey: "branch_1",
        label: "B1子方案",
        snapshotId: "snap-b1",
        status: "verified",
        verifyStatus: "passed",
        verifyReceiptId: "rcpt-1",
        verifySummary: "all green",
        changedFilesCount: 2,
        linesAdded: 18,
        linesDeleted: 3,
        durationMs: 1200,
        writeSet: [
          {
            path: "resume.md",
            change: "modified",
            beforeHash: "a".repeat(64),
            afterHash: "b".repeat(64),
            sizeBytes: 128,
          },
          {
            path: "b1.md",
            change: "added",
            beforeHash: null,
            afterHash: "c".repeat(64),
            sizeBytes: 64,
          },
        ],
      },
      {
        branchKey: "branch_2",
        label: "B2子方案",
        snapshotId: "snap-b2",
        status: "conflicted",
        verifyStatus: "passed",
        verifyReceiptId: "rcpt-2",
        verifySummary: "all green",
        changedFilesCount: 1,
        linesAdded: 10,
        linesDeleted: 2,
        durationMs: 1100,
        writeSet: [
          {
            path: "resume.md",
            change: "modified",
            beforeHash: "a".repeat(64),
            afterHash: "d".repeat(64),
            sizeBytes: 120,
          },
        ],
      },
      {
        branchKey: "branch_3",
        label: "已清理方案",
        snapshotId: "snap-b3",
        status: "dropped",
        verifyStatus: "failed",
        verifyReceiptId: null,
        verifySummary: "候选快照已失效或已被清理。",
        changedFilesCount: 1,
        linesAdded: 0,
        linesDeleted: 0,
        durationMs: 900,
        writeSet: [
          {
            path: "gone.md",
            change: "added",
            beforeHash: null,
            afterHash: "e".repeat(64),
            sizeBytes: 32,
          },
        ],
      },
    ],
    createdAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T10:01:00.000Z",
    ...overrides,
  };
}

describe("InlineWorkflowBlock candidate branch states & derivation controls", () => {
  it("renders derivedFrom lineage badge, derive action buttons, drift notice, and disables dropped branch actions", () => {
    const html = renderToStaticMarkup(
      <InlineWorkflowBlock
        run={makeArenaSummary()}
        checkpointAnchor={null}
        highlighted={false}
        busyActionId={null}
        onPromoteBranch={() => {}}
        onDeriveBranch={() => {}}
        onCancelWorkflow={() => {}}
        onResumeWorkflow={() => {}}
        onInspectSnapshotDiff={() => {}}
        onInspectFile={() => {}}
        onPreviewRewind={() => Promise.reject(new Error("unused"))}
        onConfirmRewind={async () => {}}
      />,
    );

    expect(html).toContain("衍生自 branch_2");
    expect(html).toContain("门禁通过");
    expect(html).toContain("主线有变更（合入自动备份）");
    expect(html).toContain("快照已失效");
    expect(html).toContain('data-testid="derive-branch-branch_1"');
    expect(html).toContain("继续衍生…");

    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="branch-diff-trigger-branch_3-gone.md"/,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="promote-branch-branch_3"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="derive-branch-branch_3"/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="promote-branch-branch_1"/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="derive-branch-branch_1"/);
  });
});
