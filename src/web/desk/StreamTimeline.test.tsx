import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowBlueprint, WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import { CommandDeskApp } from "../desk-app.js";
import {
  createTestDeskBackend,
  type DomHarness,
  makeTestCheckpoint,
  makeTestSecretary,
  makeTestTaskMeta,
  makeTestTopic,
  makeTestWorker,
  mountDom,
} from "../dom-test-fixture.js";

const ISO = "2026-12-15T10:00:00.000Z";

function makeArenaWorkflow(overrides?: Partial<WorkflowRunSummary>): WorkflowRunSummary {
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

  return {
    id: "wf-1",
    topicId: "t-1",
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
    nodeStates: {
      "prepare:main": {
        nodeId: "prepare",
        branchKey: "main",
        status: "passed",
        workerSessionId: null,
        snapshotId: null,
        bounceCount: 1,
        subagentCount: 0,
        verifyReceiptId: "rcpt-prep",
        verifySummary: "拆解通过",
        verifyStdout: "check ok",
        verifyStderr: "",
        errorMessage: null,
        startedAt: "2026-12-15T10:00:00.000Z",
        endedAt: "2026-12-15T10:00:02.000Z",
        updatedAt: "2026-12-15T10:00:02.000Z",
      },
    },
    edgeBounces: { loop_1__main: 1 },
    branches: [
      {
        branchKey: "branch_1",
        label: "B1子方案",
        snapshotId: "snap-b1",
        status: "verified",
        verifyStatus: "passed",
        verifyReceiptId: "rcpt-1",
        verifySummary: "all green",
        changedFilesCount: 1,
        linesAdded: 18,
        linesDeleted: 3,
        durationMs: 1200,
        writeSet: [
          {
            path: "src/app.ts",
            change: "modified",
            beforeHash: "a".repeat(64),
            afterHash: "b".repeat(64),
            sizeBytes: 128,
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
            path: "src/app.ts",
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
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

describe("src/web/desk/StreamTimeline, InlineChoiceCards & InlineWorkflowBlock zero-mock interactive tests", () => {
  let dom: DomHarness | null = null;

  afterEach(async () => {
    if (dom) {
      await dom.cleanup();
      dom = null;
    }
  });

  it("folds/expands execution_unit dispatch+updates, jumps to worker, renders handoff/failure/blocked-tool banners, expands ToolCallCard, previews & executes checkpoint rewind, and toggles rewound branch", async () => {
    const cp1 = makeTestCheckpoint({
      id: "cp-1",
      topicId: "t-1",
      taskId: "w-1",
      originMessageId: "m-w-ans",
    });
    const worker = makeTestWorker({
      id: "w-1",
      name: "重构同事",
      topicId: "t-1",
      handoffSummary: "上一轮已完成类型检查收敛。",
      taskMeta: makeTestTaskMeta({
        taskId: "w-1",
        rewoundMessageGroups: [
          {
            checkpointId: "cp-0",
            anchorMessageId: null,
            excludedMessageIds: ["m-w-rewound"],
          },
        ],
      }),
    });
    const backend = createTestDeskBackend({
      secretary: makeTestSecretary({ handoffSummary: "秘书历史摘要：已完成架构探路。" }),
      topics: [makeTestTopic({ id: "t-1", title: "核心重构", workers: [worker] })],
      checkpointsByTopic: { "t-1": [cp1] },
      workspaceFiles: {
        "src/app.ts": {
          previewKind: "text",
          path: "src/app.ts",
          size: 32,
          mtimeMs: 1,
          content: "export const app = 1;\n",
          truncated: false,
        },
      },
      sessions: {
        secretary: {
          messages: [
            {
              id: "m-disp",
              author: "assistant",
              runId: "r-disp",
              senderKind: "secretary",
              thinkingText: "决定派发给重构同事",
              text: '<desk-dispatch topicId="t-1" topicTitle="核心重构" workerSessionId="w-1" brief="执行深模块合拢">请收敛导出符号</desk-dispatch>',
              createdAt: "2026-12-15T10:00:01.000Z",
            },
            {
              id: "m-upd",
              author: "user",
              senderKind: "secretary",
              text: '<desk-updates count="1" summary="同事已完成"><update kind="worker_done" topicId="t-1" topicTitle="核心重构" workerSessionId="w-1">全部测试绿灯</update></desk-updates>',
              createdAt: "2026-12-15T10:00:02.000Z",
            },
            {
              id: "m-u-fail",
              author: "user",
              senderKind: "user",
              text: "测试异常回合",
              createdAt: "2026-12-15T10:00:03.000Z",
            },
          ],
          runs: [
            {
              id: "r-fail",
              inputMessageId: "m-u-fail",
              ownerKind: "human",
              status: "failed",
              reason: "model_config",
              detail: "API key missing",
              startedAt: "2026-12-15T10:00:03.100Z",
              endedAt: "2026-12-15T10:00:03.500Z",
            },
          ],
          latestRun: {
            id: "r-fail",
            inputMessageId: "m-u-fail",
            ownerKind: "human",
            status: "failed",
            reason: "model_config",
            detail: "API key missing",
            startedAt: "2026-12-15T10:00:03.100Z",
            endedAt: "2026-12-15T10:00:03.500Z",
          },
        },
        "w-1": {
          messages: [
            {
              id: "m-w-ans",
              author: "assistant",
              runId: "r-w-1",
              senderKind: "coworker",
              thinkingText: "检查 src/app.ts",
              text: "已修改 `src/app.ts#L1` 并生成存档点。",
              createdAt: "2026-12-15T10:01:00.000Z",
            },
            {
              id: "m-w-rewound",
              author: "assistant",
              runId: "r-w-old",
              senderKind: "coworker",
              thinkingText: null,
              text: "已被回退的旧消息内容",
              createdAt: "2026-12-15T10:02:00.000Z",
            },
          ],
          toolReceipts: [
            {
              receiptId: "rc-1",
              runId: "r-w-1",
              seq: 1,
              toolName: "write_project_file",
              argsSummary: "src/app.ts",
              argsJson: '{"path":"src/app.ts"}',
              ok: true,
              durationMs: 25,
              byteLen: 21,
              lineCount: 1,
              targetPath: "src/app.ts",
              isReadTool: false,
              outputPreview: "wrote 21 bytes",
              createdAt: "2026-12-15T10:00:59.000Z",
            },
          ],
        },
      },
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);

    // 1. Handoff divider toggle + RunFailureCard + blocked tool gate banner
    expect(dom.queryByTestId("handoff-summary-content")).toBeNull();
    await dom.click("handoff-divider-toggle");
    expect(dom.getByTestId("handoff-summary-content").textContent).toContain("秘书历史摘要");
    expect(dom.queryByTestId("run-failure-card")).not.toBeNull();

    backend.setNextBlockedAttempts([
      { toolName: "write_project_file", code: "secretary_tool_forbidden" },
    ]);
    await dom.inputText("chat-composer-input", "尝试触发拦截横幅");
    await dom.click("chat-send-btn");
    expect(dom.getByTestId("tool-gate-blocked-banner").textContent).toContain(
      "常驻秘书不可直接执行项目工具",
    );

    // 2. Expand execution_unit dispatch+updates detail and jump directly to worker w-1
    expect(dom.queryByTestId("dispatch-bar-m-disp")).not.toBeNull();
    expect(dom.queryByTestId("exec-detail-m-upd")).toBeNull();
    await dom.click("exec-toggle-m-upd");
    expect(dom.getByTestId("exec-detail-m-upd").textContent).toContain("请收敛导出符号");
    await dom.click("exec-jump-worker-w-1");

    // 3. On worker w-1: expand thinking, expand ToolCallGroup & ToolCallCard, click workspace-path-link
    await dom.click("thinking-toggle-m-w-ans");
    expect(dom.getByTestId("thinking-content-m-w-ans").textContent).toContain("检查 src/app.ts");

    const toolGroupBtn = dom.getByTestId("tool-group-r-w-1").querySelector("button");
    if (toolGroupBtn) await dom.click(toolGroupBtn);
    const receiptCardBtn = dom.getByTestId("tool-receipt-rc-1").querySelector("button");
    if (receiptCardBtn) await dom.click(receiptCardBtn);
    const copyPayloadBtn = dom
      .getByTestId("tool-receipt-rc-1")
      .querySelector("button.ui-tclc__mini-btn");
    if (copyPayloadBtn) await dom.click(copyPayloadBtn);
    expect(dom.clipboardWrites.at(-1)).toContain('"path": "src/app.ts"');

    await dom.click("workspace-path-link");
    expect(dom.queryByTestId("context-inspector")).not.toBeNull();

    // 4. Rewound branch fold toggle + CheckpointAnchorBar preview, mode switch to files_only, and confirm rewind
    expect(dom.getByTestId("rewound-history-branch").textContent).not.toContain(
      "已被回退的旧消息内容",
    );
    await dom.click("toggle-rewound-branch-btn");
    expect(dom.getByTestId("rewound-history-branch").textContent).toContain("已被回退的旧消息内容");

    await dom.click("checkpoint-rewind-btn-cp-1");
    expect(dom.queryByTestId("checkpoint-rewind-panel-cp-1")).not.toBeNull();
    expect(backend.actions).toContainEqual({
      action: "rewind_checkpoint",
      checkpointId: "cp-1",
      dryRun: true,
      mode: "files_and_context",
    });
    await dom.click("rewind-mode-files-cp-1");
    await dom.click("confirm-rewind-btn-cp-1");
    expect(backend.actions).toContainEqual({
      action: "rewind_checkpoint",
      checkpointId: "cp-1",
      dryRun: false,
      mode: "files_only",
    });
  });

  it("handles NEED_DECISION quick keyboard 1-9 shortcuts with multi-card focus isolation and auto-resolves via DeskComposer direct reply", async () => {
    const worker = makeTestWorker({ id: "w-1", name: "决策同事", topicId: "t-1" });
    const backend = createTestDeskBackend({
      topics: [makeTestTopic({ id: "t-1", title: "核心重构", workers: [worker] })],
      attentionItems: [
        {
          id: "att-1",
          type: "NEED_DECISION",
          status: "open",
          topicId: "t-1",
          workerSessionId: "w-1",
          createdAt: "2026-12-15T10:00:00.000Z",
          updatedAt: "2026-12-15T10:00:00.000Z",
          resolvedAt: null,
          payload: {
            needs_user_input: "存储引擎选型？",
            options: ["SQLite（推荐）", "PostgreSQL"],
            suggestedAction: "SQLite（推荐）",
          },
        },
        {
          id: "att-2",
          type: "NEED_DECISION",
          status: "open",
          topicId: "t-1",
          workerSessionId: "w-1",
          createdAt: "2026-12-15T10:01:00.000Z",
          updatedAt: "2026-12-15T10:01:00.000Z",
          resolvedAt: null,
          payload: {
            needs_user_input: "缓存策略选型？",
            options: ["LRU", "LFU"],
          },
        },
      ],
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);
    await dom.click("nav-worker-w-1");

    // Focusing att-2 switches shortcut target away from att-1; pressing "2" resolves ONLY att-2 ("LFU")
    expect(dom.getByTestId("attention-card-att-1").getAttribute("data-shortcut-target")).toBe(
      "true",
    );
    await dom.mouseDown("attention-card-att-2");
    expect(dom.getByTestId("attention-card-att-2").getAttribute("data-shortcut-target")).toBe(
      "true",
    );
    expect(dom.getByTestId("attention-card-att-1").getAttribute("data-shortcut-target")).toBeNull();

    await dom.keyDown(dom.win, "2");
    expect(backend.actions).toContainEqual({
      action: "resolve_attention",
      attentionId: "att-2",
      decision: "resolve",
      note: "LFU",
    });
    expect(dom.queryByTestId("attention-card-att-2")).toBeNull();
    expect(dom.queryByTestId("attention-card-att-1")).not.toBeNull();

    // Non-empty draft in DeskComposer suppresses 1-9 shortcuts, and submitting resolves remaining att-1 directly
    await dom.inputText("chat-composer-input", "采用 SQLite WAL 模式");
    await dom.keyDown(dom.win, "1");
    expect(dom.queryByTestId("attention-card-att-1")).not.toBeNull();
    await dom.click("chat-send-btn");
    expect(backend.actions).toContainEqual({
      action: "resolve_attention",
      attentionId: "att-1",
      decision: "resolve",
      note: "采用 SQLite WAL 模式",
    });
    expect(backend.sentMessages).toHaveLength(0);
    expect(dom.queryByTestId("attention-card-att-1")).toBeNull();
  });

  it("renders 2D SVG workflow topology (.ui-alpc), node detail tray, DecisionInbox jump, candidate branch states/derivation/promote, and cancel/resume actions", async () => {
    const waitingWf = makeArenaWorkflow({ id: "wf-arena", status: "waiting_human" });
    const runningWf = makeArenaWorkflow({
      id: "wf-run",
      title: "运行中流水线",
      status: "running",
      branches: [],
      createdAt: "2026-12-15T10:05:00.000Z",
      updatedAt: "2026-12-15T10:05:00.000Z",
    });
    const failedWf = makeArenaWorkflow({
      id: "wf-fail",
      title: "失败待续跑流水线",
      status: "failed",
      branches: [],
      createdAt: "2026-12-15T10:06:00.000Z",
      updatedAt: "2026-12-15T10:06:00.000Z",
    });

    const topic = makeTestTopic({
      id: "t-1",
      title: "核心重构",
      workflowRuns: [waitingWf, runningWf, failedWf],
    });
    const backend = createTestDeskBackend({
      topics: [topic],
      workflowsByTopic: { "t-1": [waitingWf, runningWf, failedWf] },
      attentionItems: [
        {
          id: "att-wf-1",
          type: "NEED_DECISION",
          status: "open",
          topicId: "t-1",
          workerSessionId: null,
          createdAt: ISO,
          updatedAt: ISO,
          resolvedAt: null,
          payload: {
            workflowRunId: "wf-arena",
            workflowTitle: "基于方案B继续衍生",
            summary: "候选分支已完成门禁验证，请对比裁决。",
          },
        },
      ],
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);

    // 1. DecisionInbox renders workflow decision item and jumps to topic workflow block
    expect(dom.queryByTestId("decision-inbox-item-att-wf-1")).not.toBeNull();
    await dom.click("decision-inbox-jump-att-wf-1");

    // 2. 2D SVG topology (.ui-alpc) renders nodes, edges, loop arc pill, and opens node detail tray on click
    const arenaEl = dom.getByTestId("inline-workflow-wf-arena");
    expect(arenaEl.classList.contains("ui-alpc")).toBe(true);
    expect(arenaEl.querySelectorAll("path.ui-alpc__edge").length).toBeGreaterThanOrEqual(4);
    expect(arenaEl.querySelectorAll("path.ui-alpc__loop")).toHaveLength(1);
    expect(arenaEl.querySelector(".ui-alpc__loop-pill")?.textContent).toContain("1/2");
    expect(arenaEl.textContent).toContain("衍生自 branch_2");
    expect(arenaEl.textContent).toContain("主线有变更（合入自动备份）");

    await dom.click(
      arenaEl.querySelector('[data-testid="workflow-node-prepare"]') ?? "workflow-node-prepare",
    );
    expect(dom.getByTestId("workflow-node-detail-prepare").textContent).toContain("拆解通过");
    expect(dom.getByTestId("workflow-node-detail-prepare").textContent).toContain("check ok");

    // 3. Dropped branch_3 disables diff, promote, and derive actions; verified branch_1 is enabled
    expect(dom.getByTestId("promote-branch-branch_3").disabled).toBe(true);
    expect(dom.getByTestId("derive-branch-branch_3").disabled).toBe(true);
    expect(dom.getByTestId("promote-branch-branch_1").disabled).toBe(false);
    expect(dom.getByTestId("derive-branch-branch_1").disabled).toBe(false);

    // 4. Derive from branch_1 injects derivation baseline quote card into secretary composer
    await dom.click("derive-branch-branch_1");
    expect(dom.getByTestId("composer-quote-tray").textContent).toContain("衍生基线 · 方案 A");
    expect(dom.getByTestId("composer-quote-tray").textContent).toContain("baseSnapshotId=snap-b1");

    // 5. Promote branch_1, cancel running workflow, and resume failed workflow
    await dom.click("promote-branch-branch_1");
    expect(backend.actions).toContainEqual({
      action: "promote_workflow_branch",
      workflowRunId: "wf-arena",
      branchKey: "branch_1",
    });

    await dom.click("cancel-workflow-wf-run");
    expect(backend.actions).toContainEqual({
      action: "cancel_workflow",
      workflowRunId: "wf-run",
    });

    await dom.click("resume-workflow-wf-fail");
    expect(backend.actions).toContainEqual({
      action: "resume_workflow",
      workflowRunId: "wf-fail",
    });
  });
});
