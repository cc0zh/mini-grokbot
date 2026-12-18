import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowBlueprint, WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import { CommandDeskApp } from "../desk-app.js";
import {
  createTestDeskBackend,
  type DomHarness,
  makeTestCheckpoint,
  makeTestMemoryItem,
  makeTestSchedule,
  makeTestTopic,
  makeTestWorker,
  mountDom,
} from "../dom-test-fixture.js";

const ISO = "2026-12-15T10:00:00.000Z";

function makeSimpleBranchWorkflow(): WorkflowRunSummary {
  const blueprint: WorkflowBlueprint = {
    title: "分支对比流水线",
    entryNodeId: "prep",
    autoPromoteOnVerify: false,
    nodes: [
      {
        kind: "task",
        nodeId: "prep",
        title: "准备阶段",
        agentType: "scout",
        promptTemplate: "prep",
      },
      { kind: "task", nodeId: "b1", title: "分支一", agentType: "worker", promptTemplate: "b1" },
      { kind: "task", nodeId: "b2", title: "分支二", agentType: "worker", promptTemplate: "b2" },
      {
        kind: "join",
        nodeId: "join",
        title: "人工裁决",
        joinMode: "human_compare_pick",
        waitPolicy: "all_settled",
      },
    ],
    edges: [
      {
        kind: "fork",
        edgeId: "f1",
        fromNodeId: "prep",
        branches: [
          { branchKey: "branch_1", label: "分支一", targetNodeId: "b1" },
          { branchKey: "branch_2", label: "分支二", targetNodeId: "b2" },
        ],
      },
      { kind: "next", edgeId: "e1", fromNodeId: "b1", toNodeId: "join" },
      { kind: "next", edgeId: "e2", fromNodeId: "b2", toNodeId: "join" },
    ],
  };

  return {
    id: "wf-diff",
    topicId: "t-1",
    rootSnapshotId: "snap-0",
    derivedFrom: null,
    presetId: "arena-compare",
    presetSource: "builtin",
    triggerSource: "manual",
    scheduleId: null,
    stoppedByUser: false,
    title: "分支对比流水线",
    status: "waiting_human",
    mergedCheckpointId: null,
    blueprint,
    nodeStates: {},
    edgeBounces: {},
    branches: [
      {
        branchKey: "branch_1",
        label: "分支一",
        snapshotId: "snap-b1",
        status: "verified",
        verifyStatus: "passed",
        verifyReceiptId: "rc-1",
        verifySummary: "ok",
        changedFilesCount: 1,
        linesAdded: 1,
        linesDeleted: 1,
        durationMs: 500,
        writeSet: [
          {
            path: "src/app.ts",
            change: "modified",
            beforeHash: "1".repeat(64),
            afterHash: "2".repeat(64),
            sizeBytes: 64,
          },
        ],
      },
    ],
    createdAt: ISO,
    updatedAt: ISO,
  };
}

describe("src/web/desk/DeskNavigation, DeskDialogs & ContextInspector zero-mock interactive tests", () => {
  let dom: DomHarness | null = null;

  afterEach(async () => {
    if (dom) {
      await dom.cleanup();
      dom = null;
    }
  });

  it("manages SidebarNav collapse/Ctrl+\\/subagent filtering, DeskTopbar navigation, CreateTopic + FolderPickerModal, TopicSettings archive, and SchedulePanelDialog CRUD", async () => {
    const mainWorker = makeTestWorker({ id: "w-main", name: "主力同事", topicId: "t-1" });
    const subagentWorker = makeTestWorker({
      id: "sub-1",
      name: "临时探路子代理",
      sessionKind: "subagent",
      topicId: "t-1",
    });
    const wfWorker = makeTestWorker({
      id: "w-wf",
      name: "工作流节点代理",
      workflowRunId: "wf-1",
      topicId: "t-1",
    });
    const backend = createTestDeskBackend({
      topics: [
        makeTestTopic({
          id: "t-1",
          title: "核心重构",
          workers: [mainWorker, subagentWorker, wfWorker],
        }),
      ],
      schedules: [makeTestSchedule({ id: "sch-1", topicId: "t-1" })],
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);

    // 1. Sidebar filters out subagents and workflow-internal workers
    expect(dom.queryByTestId("nav-worker-w-main")).not.toBeNull();
    expect(dom.queryByTestId("nav-worker-sub-1")).toBeNull();
    expect(dom.queryByTestId("nav-worker-w-wf")).toBeNull();

    // 2. Collapse & expand sidebar via button and Ctrl+\ keyboard shortcut
    await dom.click("collapse-sidebar-btn");
    expect(dom.queryByTestId("desk-left-sidebar")).toBeNull();
    await dom.click("expand-sidebar-btn");
    expect(dom.queryByTestId("desk-left-sidebar")).not.toBeNull();
    await dom.keyDown(dom.win, "\\", { ctrlKey: true });
    expect(dom.queryByTestId("desk-left-sidebar")).toBeNull();
    await dom.keyDown(dom.win, "\\", { ctrlKey: true });
    expect(dom.queryByTestId("desk-left-sidebar")).not.toBeNull();

    // 3. Select topic on secretary and clear via topbar-clear-topic-btn
    await dom.click("nav-topic-t-1");
    expect(dom.queryByTestId("topbar-clear-topic-btn")).not.toBeNull();
    await dom.click("topbar-clear-topic-btn");
    expect(dom.queryByTestId("topbar-clear-topic-btn")).toBeNull();

    // 4. CreateTopicDialog + FolderPickerModal directory browse & confirm
    await dom.click("new-topic-btn");
    expect(dom.queryByTestId("create-topic-dialog")).not.toBeNull();
    await dom.inputText("create-topic-title-input", "前端瘦身专项");
    await dom.click("open-folder-picker-btn");
    expect(dom.queryByTestId("folder-picker-modal")).not.toBeNull();
    await dom.click("folder-entry-pkg-a");
    await dom.click("folder-picker-confirm-btn");
    expect(dom.queryByTestId("folder-picker-modal")).toBeNull();
    expect(dom.getByTestId("create-topic-workspace-input").value).toBe("D:/repo/pkg-a");
    await dom.click("create-topic-submit-btn");
    expect(backend.createdTopics).toHaveLength(1);
    expect(backend.createdTopics[0]).toMatchObject({
      title: "前端瘦身专项",
      workspacePath: "D:/repo/pkg-a",
    });

    // 5. TopicSettingsDialog update & archive
    await dom.click("topic-settings-btn-t-1");
    expect(dom.queryByTestId("topic-settings-dialog")).not.toBeNull();
    await dom.inputText("edit-topic-title-input", "核心重构V2");
    await dom.click("topic-settings-save-btn");
    expect(backend.updatedTopics[0]).toMatchObject({
      topicId: "t-1",
      patch: { title: "核心重构V2" },
    });

    await dom.click("topic-settings-btn-t-1");
    await dom.click("topic-toggle-archive-btn");
    expect(backend.updatedTopics[1]?.patch).toMatchObject({ archived: true });
    expect(dom.queryByTestId("toggle-archived-topics-btn")).not.toBeNull();

    // 6. SchedulePanelDialog create, runNow, pause, and delete
    await dom.click("open-schedules-btn");
    expect(dom.queryByTestId("schedules-dialog")).not.toBeNull();
    await dom.inputText("schedule-prompt-input", "每晚跑全量单测");
    await dom.click("schedule-create-btn");
    expect(backend.scheduleMutations[0]).toMatchObject({
      action: "create",
      taskPrompt: "每晚跑全量单测",
    });

    await dom.click("schedule-run-sch-1");
    await dom.click("schedule-toggle-sch-1");
    await dom.click("schedule-delete-sch-1");
    expect(backend.scheduleMutations.map((m) => m.action)).toEqual([
      "create",
      "run",
      "pause",
      "delete",
    ]);
  });

  it("renders WorkspaceFilesPane private TreeView, touch counts, reverse turn locate, multi-format previews (Markdown/CSV/PNG/sandboxed HTML), branch diff & clear-on-promote, and MemoryRulesPane CRUD + undo + mirror", async () => {
    const wf = makeSimpleBranchWorkflow();
    const cp = makeTestCheckpoint({
      id: "cp-touch",
      topicId: "t-1",
      taskId: "w-1",
      originMessageId: "m-touch-1",
    });
    const worker = makeTestWorker({ id: "w-1", name: "工作区同事", topicId: "t-1" });
    const backend = createTestDeskBackend({
      topics: [
        makeTestTopic({
          id: "t-1",
          title: "核心重构",
          workers: [worker],
          workflowRuns: [wf],
        }),
      ],
      checkpointsByTopic: { "t-1": [cp] },
      workflowsByTopic: { "t-1": [wf] },
      memoryItems: [
        makeTestMemoryItem({
          id: "mem-1",
          scope: "topic",
          topicId: "t-1",
          kind: "rule",
          source: "owner",
          summary: "禁止反向依赖",
          detail: "下层不导入上层",
        }),
        makeTestMemoryItem({
          id: "mem-exp",
          scope: "topic",
          topicId: "t-1",
          kind: "experience",
          source: "agent_inferred",
          summary: "Vitest 并发经验",
          detail: "保持同目录零 Mock",
        }),
      ],
      workspaceTreeByTopic: {
        "t-1": {
          workspacePath: "D:/repo",
          entries: [
            { path: "src", name: "src", kind: "dir", size: 0, mtimeMs: 1, ext: "" },
            { path: "src/app.ts", name: "app.ts", kind: "file", size: 42, mtimeMs: 1, ext: ".ts" },
            {
              path: "README.md",
              name: "README.md",
              kind: "file",
              size: 24,
              mtimeMs: 1,
              ext: ".md",
            },
            {
              path: "metrics.csv",
              name: "metrics.csv",
              kind: "file",
              size: 30,
              mtimeMs: 1,
              ext: ".csv",
            },
            {
              path: "diagram.png",
              name: "diagram.png",
              kind: "file",
              size: 64,
              mtimeMs: 1,
              ext: ".png",
            },
            {
              path: "report.html",
              name: "report.html",
              kind: "file",
              size: 80,
              mtimeMs: 1,
              ext: ".html",
            },
          ],
        },
      },
      workspaceFiles: {
        "src/app.ts": {
          previewKind: "text",
          path: "src/app.ts",
          size: 42,
          mtimeMs: 1,
          content: "export const value = 42;",
          truncated: false,
        },
        "README.md": {
          previewKind: "markdown",
          path: "README.md",
          size: 24,
          mtimeMs: 1,
          content: "# 架构说明\n\n单向无环分层。",
          truncated: false,
        },
        "metrics.csv": {
          previewKind: "csv",
          path: "metrics.csv",
          size: 30,
          mtimeMs: 1,
          content: "module,files\nweb,23",
          rows: [
            ["module", "files"],
            ["web", "23"],
          ],
          truncated: false,
        },
        "diagram.png": {
          previewKind: "image",
          path: "diagram.png",
          size: 64,
          mtimeMs: 1,
          rawUrl: "/raw/diagram.png",
        },
        "report.html": {
          previewKind: "html",
          path: "report.html",
          size: 80,
          mtimeMs: 1,
          rawUrl: "/raw/report.html",
        },
      },
      sessions: {
        "w-1": {
          messages: [
            {
              id: "m-touch-1",
              author: "assistant",
              runId: "r-touch",
              senderKind: "coworker",
              thinkingText: null,
              text: "已写入 src/app.ts",
              createdAt: ISO,
            },
          ],
        },
      },
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);
    await dom.click("nav-worker-w-1");
    await dom.click("toggle-workspace-btn");
    expect(dom.queryByTestId("workspace-sidebar")).not.toBeNull();

    // 1. Touch count badge & reverse locate-turn button
    expect(dom.getByTestId("file-touch-count-src/app.ts").textContent).toContain("1");
    const findTreeRow = (label: string) => {
      const rows = Array.from(
        dom?.getByTestId("workspace-sidebar").querySelectorAll("button.ui-tvc__row") ?? [],
      );
      const hit = rows.find((r) => (r.textContent ?? "").includes(label));
      if (!hit) throw new Error(`Missing tree row: ${label}`);
      return hit;
    };

    await dom.click(findTreeRow("app.ts"));
    expect(dom.getByTestId("workspace-file-preview").textContent).toContain(
      "export const value = 42;",
    );
    await dom.click("file-locate-turn-btn");
    expect(dom.doc.querySelector("[data-highlighted]")?.getAttribute("data-message-id")).toBe(
      "m-touch-1",
    );

    // 2. Markdown, CSV table, cache-busted PNG, and sandboxed HTML iframe previews
    await dom.click(findTreeRow("README.md"));
    expect(dom.getByTestId("workspace-file-preview").querySelector("h1")?.textContent).toBe(
      "架构说明",
    );

    await dom.click(findTreeRow("metrics.csv"));
    expect(dom.getByTestId("workspace-file-preview").querySelectorAll("tr")).toHaveLength(2);

    await dom.click(findTreeRow("diagram.png"));
    expect(backend.rawFetches.some((u) => u.startsWith("/raw/diagram.png?_ts="))).toBe(true);
    expect(
      dom.getByTestId("workspace-file-preview").querySelector("img")?.getAttribute("src"),
    ).toMatch(/^blob:/);

    await dom.click(findTreeRow("report.html"));
    const iframe = dom.getByTestId("workspace-file-preview").querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("srcdoc")).toContain("<h1>Report</h1>");

    // 3. Candidate branch diff view & auto-clearing diff upon promoting branch
    await dom.click("nav-secretary");
    await dom.click("nav-topic-t-1");
    await dom.click("branch-diff-trigger-branch_1-src/app.ts");
    expect(dom.queryByTestId("branch-diff-view")).not.toBeNull();
    expect(dom.getByTestId("branch-diff-stats").textContent).toContain("+1");
    expect(dom.getByTestId("branch-diff-verify-receipt").textContent).toContain("PASS 12 tests");

    await dom.click("promote-branch-branch_1");
    expect(dom.queryByTestId("branch-diff-view")).toBeNull();

    // 4. MemoryRulesPane search, create, edit, pinAsRule, delete + undo, and read-only mirror preview
    await dom.click("open-memory-drawer-btn");
    expect(dom.queryByTestId("memory-drawer")).not.toBeNull();

    await dom.click("drawer-pin-memory-mem-exp");
    expect(backend.memoryMutations).toContainEqual({
      action: "update",
      memoryId: "mem-exp",
      pinAsRule: true,
    });

    await dom.click("drawer-edit-memory-mem-1");
    await dom.inputText("memory-edit-summary-mem-1", "严禁反向依赖与循环环");
    await dom.click("memory-edit-save-mem-1");
    expect(backend.memoryMutations).toContainEqual({
      action: "update",
      memoryId: "mem-1",
      summary: "严禁反向依赖与循环环",
      detail: "下层不导入上层",
    });

    await dom.click("memory-open-create-btn");
    await dom.inputText("memory-create-summary", "保持单文件职责纯粹");
    await dom.inputText("memory-create-detail", "禁止拼凑杂货铺模块");
    await dom.click("memory-create-submit");
    expect(backend.memoryMutations).toContainEqual({
      action: "create",
      scope: "topic",
      topicId: "t-1",
      kind: "rule",
      summary: "保持单文件职责纯粹",
      detail: "禁止拼凑杂货铺模块",
    });

    await dom.click("drawer-delete-memory-mem-1");
    expect(dom.queryByTestId("undo-delete-memory-btn")).not.toBeNull();
    await dom.click("undo-delete-memory-btn");
    expect(backend.memoryMutations.at(-1)).toMatchObject({
      action: "create",
      summary: "严禁反向依赖与循环环",
    });

    const mirrorBtn = dom.doc.querySelector('[data-testid="memory-path-open-global-rules-mirror"]');
    if (mirrorBtn) {
      await dom.click(mirrorBtn);
    } else {
      const fallbackMirror = Array.from(
        dom.getByTestId("memory-drawer").querySelectorAll("button"),
      ).find((b) => (b.textContent ?? "").includes("全局 RULES.md"));
      if (fallbackMirror) await dom.click(fallbackMirror);
    }
    expect(dom.getByTestId("memory-mirror-preview-content").textContent).toContain("只读镜像");
  });
});
