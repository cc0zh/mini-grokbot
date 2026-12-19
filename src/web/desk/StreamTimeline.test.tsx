import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { describe, expect, it } from "vitest";
import { createDeskFixture, seedFileTurn } from "../../server/http/desk-service-fixture.js";
import { seedArena, seedInterruptibleWorkflows } from "../../server/http/desk-workflow-fixture.js";
import { mountDesk } from "./desk-fixture.js";

describe("StreamTimeline with the desk service", () => {
  it("folds/expands execution_unit dispatch+updates, jumps to worker, renders handoff/failure/blocked-tool banners, expands ToolCallCard, previews & executes checkpoint rewind, and toggles rewound branch", async () => {
    const fx = createDeskFixture();
    const { store } = fx;
    const { id: topicId } = fx.seedTopic();
    const { threadId, runId, reply, checkpoint } = seedFileTurn(fx, topicId);
    const [receipt] = store.receipts.recordTurnExecutions({
      threadId,
      runId,
      workspacePath: fx.workspace,
      executions: [
        {
          seq: 1,
          toolCallId: "write-file",
          toolName: "write_project_file",
          args: { path: "src/app.ts" },
          ok: true,
          durationMs: 25,
          rawOutput: "wrote src/app.ts",
        },
      ],
    });
    if (!receipt) throw new Error("missing write receipt");
    const old = fx.seedTurn(threadId, "旧请求", "已被回退的旧消息内容");
    store.tasks.update([], threadId, {
      addRewoundGroup: {
        checkpointId: checkpoint.id,
        anchorMessageId: reply.id,
        excludedMessageIds: [old.inputMessage.id, old.reply.id],
      },
    });
    store.sessions.setHandoffBoundary("secretary", "秘书历史摘要：已完成架构探路。", null);
    store.sessions.setHandoffBoundary(threadId, "上一轮已完成类型检查收敛。", null);
    const { reply: dispatch } = fx.seedTurn(
      "secretary",
      "派发任务",
      `<desk-dispatch topicId="${topicId}" topicTitle="核心重构" workerSessionId="${threadId}" brief="执行深模块合拢">请收敛导出符号</desk-dispatch>`,
      "决定派发给重构同事",
    );
    const updateId = store.appendUserMessage(
      "secretary",
      `<desk-updates count="1" summary="同事已完成"><update kind="worker_done" topicId="${topicId}" topicTitle="核心重构" workerSessionId="${threadId}">全部测试绿灯</update></desk-updates>`,
      "secretary",
    );
    const failed = store.startRun({
      threadId: "secretary",
      submissionId: "failed",
      ownerKind: "human",
      userText: "测试异常回合",
    });
    store.failRun("secretary", failed.runId, "model_config", undefined, "API key missing");
    const dom = await mountDesk(fx);
    // 1. Handoff divider toggle + RunFailureCard + blocked tool gate banner
    expect(dom.queryByTestId("handoff-summary-content")).toBeNull();
    await dom.click("handoff-divider-toggle");
    expect(dom.getByTestId("handoff-summary-content").textContent).toContain("秘书历史摘要");
    expect(dom.queryByTestId("run-failure-card")).not.toBeNull();

    await dom.inputText("chat-composer-input", "尝试触发拦截横幅");
    await dom.click("chat-send-btn");
    const latest = store.getLatestRun("secretary");
    if (!latest) throw new Error("missing secretary run");
    await act(async () => {
      fx.events.publish("desk.run_finished", {
        threadId: "secretary",
        runId: latest.id,
        role: "secretary",
        topicId: null,
        status: "error",
        blockedToolAttempts: [{ toolName: "write_project_file", code: "secretary_tool_forbidden" }],
      });
    });
    await dom.flush();
    expect(dom.getByTestId("tool-gate-blocked-banner").textContent).toContain(
      "常驻秘书不可直接执行项目工具",
    );

    // 2. Expand execution_unit dispatch+updates detail and jump directly to worker w-1
    expect(dom.queryByTestId(`dispatch-bar-${dispatch.id}`)).not.toBeNull();
    expect(dom.queryByTestId(`exec-detail-${updateId}`)).toBeNull();
    await dom.click(`exec-toggle-${updateId}`);
    expect(dom.getByTestId(`exec-detail-${updateId}`).textContent).toContain("请收敛导出符号");
    await dom.click(`exec-jump-worker-${threadId}`);

    // 3. On worker w-1: expand thinking, expand ToolCallGroup & ToolCallCard, click workspace-path-link
    await dom.click(`thinking-toggle-${reply.id}`);
    expect(dom.getByTestId(`thinking-content-${reply.id}`).textContent).toContain(
      "检查 src/app.ts",
    );

    const toolGroupBtn = dom.getByTestId(`tool-group-${runId}`).querySelector("button");
    if (toolGroupBtn) await dom.click(toolGroupBtn);
    const receiptCardBtn = dom
      .getByTestId(`tool-receipt-${receipt.receiptId}`)
      .querySelector("button");
    if (receiptCardBtn) await dom.click(receiptCardBtn);
    const copyPayloadBtn = dom
      .getByTestId(`tool-receipt-${receipt.receiptId}`)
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

    writeFileSync(join(fx.workspace, "src/app.ts"), "const drift = true;\n");
    await dom.click(`checkpoint-rewind-btn-${checkpoint.id}`);
    expect(dom.queryByTestId(`checkpoint-rewind-panel-${checkpoint.id}`)).not.toBeNull();
    expect(fx.actions).toContainEqual({
      action: "rewind_checkpoint",
      checkpointId: checkpoint.id,
      dryRun: true,
      mode: "files_and_context",
    });
    await dom.click(`rewind-mode-files-${checkpoint.id}`);
    await dom.click(`confirm-rewind-btn-${checkpoint.id}`);
    expect(fx.actions).toContainEqual({
      action: "rewind_checkpoint",
      checkpointId: checkpoint.id,
      dryRun: false,
      mode: "files_only",
    });
    expect(readFileSync(join(fx.workspace, "src/app.ts"), "utf8")).toBe(
      "export const value = 42;\n",
    );
  });

  it("handles NEED_DECISION quick keyboard 1-9 shortcuts with multi-card focus isolation and auto-resolves via DeskComposer direct reply", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const { id: workerSessionId } = fx.store.createWorkerSession({
      id: "w-1",
      name: "决策同事",
      topicId,
    });
    const second = fx.store.createAttentionItem({
      type: "NEED_DECISION",
      topicId,
      workerSessionId,
      payload: {
        needs_user_input: "缓存策略选型？",
        options: ["LRU", "LFU"],
      },
    });
    const first = fx.store.createAttentionItem({
      type: "NEED_DECISION",
      topicId,
      workerSessionId,
      payload: {
        needs_user_input: "存储引擎选型？",
        options: ["SQLite（推荐）", "PostgreSQL"],
        suggestedAction: "SQLite（推荐）",
      },
    });
    const dom = await mountDesk(fx);
    await dom.click("nav-worker-w-1");

    // Focusing att-2 switches shortcut target away from att-1; pressing "2" resolves ONLY att-2 ("LFU")
    expect(dom.getByTestId(`attention-card-${first.id}`).getAttribute("data-shortcut-target")).toBe(
      "true",
    );
    await dom.mouseDown(`attention-card-${second.id}`);
    expect(
      dom.getByTestId(`attention-card-${second.id}`).getAttribute("data-shortcut-target"),
    ).toBe("true");
    expect(
      dom.getByTestId(`attention-card-${first.id}`).getAttribute("data-shortcut-target"),
    ).toBeNull();

    await dom.keyDown(dom.win, "2");
    expect(fx.actions).toContainEqual({
      action: "resolve_attention",
      attentionId: second.id,
      decision: "resolve",
      note: "LFU",
    });
    expect(dom.queryByTestId(`attention-card-${second.id}`)).toBeNull();
    expect(dom.queryByTestId(`attention-card-${first.id}`)).not.toBeNull();

    // Non-empty draft in DeskComposer suppresses 1-9 shortcuts, and submitting resolves remaining att-1 directly
    await dom.inputText("chat-composer-input", "采用 SQLite WAL 模式");
    await dom.keyDown(dom.win, "1");
    expect(dom.queryByTestId(`attention-card-${first.id}`)).not.toBeNull();
    await dom.click("chat-send-btn");
    expect(fx.actions).toContainEqual({
      action: "resolve_attention",
      attentionId: first.id,
      decision: "resolve",
      note: "采用 SQLite WAL 模式",
    });
    expect(fx.sentMessages).toHaveLength(0);
    expect(dom.queryByTestId(`attention-card-${first.id}`)).toBeNull();
  });

  it("renders 2D SVG workflow topology (.ui-alpc), node detail tray, DecisionInbox jump, candidate branch states/derivation/promote, and cancel/resume actions", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    seedFileTurn(fx, topicId);
    const { decision, candidateId, workflows } = seedArena(fx, topicId);
    seedInterruptibleWorkflows(fx, topicId);
    const dom = await mountDesk(fx);
    // 1. DecisionInbox renders workflow decision item and jumps to topic workflow block
    expect(dom.queryByTestId(`decision-inbox-item-${decision.id}`)).not.toBeNull();
    await dom.click(`decision-inbox-jump-${decision.id}`);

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
    expect(dom.getByTestId("composer-quote-tray").textContent).toContain(
      `baseSnapshotId=${candidateId}`,
    );

    // 5. Promote branch_1, cancel running workflow, and resume failed workflow
    await dom.click("promote-branch-branch_1");
    expect(fx.actions).toContainEqual({
      action: "promote_workflow_branch",
      workflowRunId: "wf-arena",
      branchKey: "branch_1",
    });

    expect(workflows.getById("wf-arena")?.status).toBe("completed");
    await dom.click("cancel-workflow-wf-run");
    expect(fx.actions).toContainEqual({
      action: "cancel_workflow",
      workflowRunId: "wf-run",
    });

    expect(workflows.getById("wf-run")?.status).toBe("cancelled");
    await dom.click("resume-workflow-wf-fail");
    expect(fx.actions).toContainEqual({
      action: "resume_workflow",
      workflowRunId: "wf-fail",
    });
    expect(
      fx.requests.filter((r) => r.url.pathname.endsWith("/actions")).map((r) => r.status),
    ).toEqual([200, 200, 200]);
  });
});
