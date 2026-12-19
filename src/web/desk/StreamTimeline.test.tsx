import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { describe, expect, it } from "vitest";
import {
  createDeskFixture,
  type DeskFixture,
  seedFileTurn,
} from "../../server/http/desk-service-fixture.js";
import { seedArena, seedInterruptibleWorkflow } from "../../server/http/desk-workflow-fixture.js";
import { type DeskActionOf, httpEndpoints } from "../../shared/http.js";
import { mountDesk } from "./desk-fixture.js";

function fileTurn() {
  const fx = createDeskFixture();
  const { id: topicId } = fx.seedTopic();
  const turn = seedFileTurn(fx, topicId);
  const openWorker = () =>
    mountDesk(fx, { activeThreadId: turn.threadId, selectedTopicId: topicId });
  return { fx, topicId, ...turn, openWorker };
}

describe("StreamTimeline with the desk service", () => {
  it("expands the handoff summary for the active thread only", async () => {
    const { fx, threadId } = fileTurn();
    const { store } = fx;
    store.sessions.setHandoffBoundary("secretary", "秘书历史摘要：已完成架构探路。", null);
    store.sessions.setHandoffBoundary(threadId, "上一轮已完成类型检查收敛。", null);
    const dom = await mountDesk(fx);
    expect(dom.queryByTestId("handoff-summary-content")).toBeNull();
    await dom.click("handoff-divider-toggle");
    expect(dom.getByTestId("handoff-summary-content").textContent).toContain("秘书历史摘要");
    expect(dom.getByTestId("handoff-summary-content").textContent).not.toContain("类型检查收敛");
    await dom.click("handoff-divider-toggle");
    await dom.click(`nav-worker-${threadId}`);
    await dom.click("handoff-divider-toggle");
    expect(dom.getByTestId("handoff-summary-content").textContent).toContain("类型检查收敛");
  });

  it("identifies the failed run and configuration error in the failure card", async () => {
    const fx = createDeskFixture();
    const { store } = fx;
    store.ensureSecretarySession();
    const failed = store.startRun({
      threadId: "secretary",
      submissionId: "failed",
      ownerKind: "human",
      userText: "测试异常回合",
    });
    store.failRun("secretary", failed.runId, "model_config", undefined, "API key missing");
    const dom = await mountDesk(fx);
    const card = dom.getByTestId("run-failure-card");
    expect(card.getAttribute("data-run-id")).toBe(failed.runId);
    expect(card.getAttribute("data-failure-reason")).toBe("model_config");
    expect(card.textContent).toContain("模型配置或鉴权失败");
  });

  it("warns when the secretary attempts a forbidden project tool", async () => {
    const fx = createDeskFixture();
    const { store } = fx;
    const dom = await mountDesk(fx);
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
  });

  it("groups dispatch and worker updates, then jumps from the expanded detail to the worker", async () => {
    const { fx, topicId, threadId, reply } = fileTurn();
    const { store } = fx;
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
    const dom = await mountDesk(fx);
    expect(dom.queryByTestId(`dispatch-bar-${dispatch.id}`)).not.toBeNull();
    expect(dom.queryByTestId(`exec-detail-${updateId}`)).toBeNull();
    await dom.click(`exec-toggle-${updateId}`);
    expect(dom.getByTestId(`exec-detail-${updateId}`).textContent).toContain("请收敛导出符号");
    await dom.click(`exec-jump-worker-${threadId}`);
    expect(dom.getByTestId("stream-timeline").getAttribute("data-session-id")).toBe(threadId);
    expect(dom.queryByTestId(`thinking-toggle-${reply.id}`)).not.toBeNull();
  });

  it("expands the worker's thinking for the selected message", async () => {
    const { openWorker, reply } = fileTurn();
    const dom = await openWorker();
    expect(dom.queryByTestId(`thinking-content-${reply.id}`)).toBeNull();
    await dom.click(`thinking-toggle-${reply.id}`);
    expect(dom.getByTestId(`thinking-content-${reply.id}`).textContent).toContain(
      "检查 src/app.ts",
    );
  });

  it("expands a tool group and copies the recorded write arguments from its receipt", async () => {
    const { fx, threadId, runId, openWorker } = fileTurn();
    const [receipt] = fx.store.receipts.recordTurnExecutions({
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
    const dom = await openWorker();
    const clickButton = async (id: string, selector = "button") => {
      const button = dom.getByTestId(id).querySelector(selector);
      if (!button) throw new Error(`Missing ${selector} in ${id}`);
      await dom.click(button);
    };
    await clickButton(`tool-group-${runId}`);
    await clickButton(`tool-receipt-${receipt.receiptId}`);
    await clickButton(`tool-receipt-${receipt.receiptId}`, "button.ui-tclc__mini-btn");
    expect(dom.clipboardWrites.at(-1)).toContain('"path": "src/app.ts"');
  });

  it("opens the mentioned workspace file in the inspector from the worker's reply", async () => {
    const { openWorker } = fileTurn();
    const dom = await openWorker();
    await dom.click("workspace-path-link");
    expect(dom.queryByTestId("context-inspector")).not.toBeNull();
    expect(dom.getByTestId("workspace-file-preview").textContent).toContain(
      "export const value = 42;",
    );
  });

  it("keeps rewound messages folded until the history branch is expanded", async () => {
    const { fx, threadId, checkpoint, reply, openWorker } = fileTurn();
    const old = fx.seedTurn(threadId, "旧请求", "已被回退的旧消息内容");
    fx.store.tasks.update([], threadId, {
      addRewoundGroup: {
        checkpointId: checkpoint.id,
        anchorMessageId: reply.id,
        excludedMessageIds: [old.inputMessage.id, old.reply.id],
      },
    });
    const dom = await openWorker();
    expect(dom.getByTestId("rewound-history-branch").textContent).not.toContain(
      "已被回退的旧消息内容",
    );
    await dom.click("toggle-rewound-branch-btn");
    expect(dom.getByTestId("rewound-history-branch").textContent).toContain("已被回退的旧消息内容");
  });

  it("previews a full rewind, then restores just the file when files_only is confirmed", async () => {
    const { fx, checkpoint, openWorker, threadId } = fileTurn();
    const dom = await openWorker();
    const messages = fx.store.listMessages(threadId);
    writeFileSync(join(fx.workspace, "src/app.ts"), "const drift = true;\n");
    await dom.click(`checkpoint-rewind-btn-${checkpoint.id}`);
    expect(dom.queryByTestId(`checkpoint-rewind-panel-${checkpoint.id}`)).not.toBeNull();
    expect(fx.actions).toContainEqual({
      action: "rewind_checkpoint",
      checkpointId: checkpoint.id,
      dryRun: true,
      mode: "files_and_context",
    });
    expect(readFileSync(join(fx.workspace, "src/app.ts"), "utf8")).toBe("const drift = true;\n");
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
    expect(fx.store.listMessages(threadId)).toEqual(messages);
  });
});

function decisionDesk() {
  const fx = createDeskFixture();
  const { id: topicId } = fx.seedTopic();
  const { id: workerSessionId } = fx.store.createWorkerSession({
    id: "w-1",
    name: "决策同事",
    topicId,
  });
  const storageDecision = () =>
    fx.store.createAttentionItem({
      type: "NEED_DECISION",
      topicId,
      workerSessionId,
      payload: {
        needs_user_input: "存储引擎选型？",
        options: ["SQLite（推荐）", "PostgreSQL"],
        suggestedAction: "SQLite（推荐）",
      },
    });
  return { fx, topicId, workerSessionId, storageDecision };
}

describe("Worker decisions", () => {
  it("targets only the focused card when a number key selects an option", async () => {
    const { fx, topicId, workerSessionId, storageDecision } = decisionDesk();
    const second = fx.store.createAttentionItem({
      type: "NEED_DECISION",
      topicId,
      workerSessionId,
      payload: {
        needs_user_input: "缓存策略选型？",
        options: ["LRU", "LFU"],
      },
    });
    const first = storageDecision();
    const dom = await mountDesk(fx);
    await dom.click(`nav-worker-${workerSessionId}`);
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
    expect(fx.actions).toHaveLength(1);
  });

  it("suppresses number shortcuts during drafting and submits the draft as a direct resolution", async () => {
    const { fx, storageDecision, workerSessionId } = decisionDesk();
    const first = storageDecision();
    const dom = await mountDesk(fx);
    await dom.click(`nav-worker-${workerSessionId}`);
    await dom.inputText("chat-composer-input", "采用 SQLite WAL 模式");
    await dom.keyDown(dom.win, "1");
    expect(dom.queryByTestId(`attention-card-${first.id}`)).not.toBeNull();
    expect(fx.actions).toEqual([]);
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
});

function workflowDesk() {
  const { fx, topicId } = fileTurn();
  return { fx, topicId, ...seedArena(fx, topicId) };
}

function expectWorkflowAction(
  fx: DeskFixture,
  body: DeskActionOf<"promote_workflow_branch" | "cancel_workflow" | "resume_workflow">,
) {
  expect(fx.actions).toEqual([body]);
  expect(
    fx.requests
      .filter((r) => r.url.pathname === httpEndpoints.deskAction.path)
      .map((r) => r.status),
  ).toEqual([200]);
}

describe("Inline workflows", () => {
  it("jumps from a pending inbox decision to its topic workflow", async () => {
    const { fx, decision, arena } = workflowDesk();
    const dom = await mountDesk(fx);
    expect(dom.queryByTestId(`decision-inbox-item-${decision.id}`)).not.toBeNull();
    await dom.click(`decision-inbox-jump-${decision.id}`);
    expect(dom.queryByTestId("topbar-clear-topic-btn")).not.toBeNull();
    expect(
      dom.getByTestId(`inline-workflow-${arena.id}`).getAttribute("data-workflow-status"),
    ).toBe("waiting_human");
  });

  it("renders the SVG topology and loop count, and opens the node's verification details", async () => {
    const { fx, topicId } = workflowDesk();
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    const arenaEl = dom.getByTestId("inline-workflow-wf-arena");
    expect(arenaEl.classList.contains("ui-alpc")).toBe(true);
    expect(arenaEl.querySelectorAll("path.ui-alpc__edge").length).toBeGreaterThanOrEqual(4);
    expect(arenaEl.querySelectorAll("path.ui-alpc__loop")).toHaveLength(1);
    expect(arenaEl.querySelector(".ui-alpc__loop-pill")?.textContent).toContain("1/2");
    expect(arenaEl.textContent).toContain("衍生自 branch_2");
    expect(arenaEl.textContent).toContain("主线有变更（合入自动备份）");

    await dom.click("workflow-node-prepare");
    expect(dom.getByTestId("workflow-node-detail-prepare").textContent).toContain("拆解通过");
    expect(dom.getByTestId("workflow-node-detail-prepare").textContent).toContain("check ok");
  });

  it("disables actions on dropped branches and enables them on verified candidates", async () => {
    const { fx, topicId } = workflowDesk();
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    expect(dom.getByTestId("promote-branch-branch_3").disabled).toBe(true);
    expect(dom.getByTestId("derive-branch-branch_3").disabled).toBe(true);
    expect(dom.getByTestId("promote-branch-branch_1").disabled).toBe(false);
    expect(dom.getByTestId("derive-branch-branch_1").disabled).toBe(false);
    expect(dom.getByTestId("branch-diff-trigger-branch_1-src/app.ts").disabled).toBe(false);
  });

  it("quotes the selected candidate snapshot as the derivation baseline", async () => {
    const { fx, topicId, candidateId } = workflowDesk();
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    await dom.click("derive-branch-branch_1");
    expect(dom.getByTestId("composer-quote-tray").textContent).toContain("衍生基线 · 方案 A");
    expect(dom.getByTestId("composer-quote-tray").textContent).toContain(
      `baseSnapshotId=${candidateId}`,
    );
  });

  it("completes the workflow by promoting the verified candidate", async () => {
    const { fx, topicId, workflows } = workflowDesk();
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    await dom.click("promote-branch-branch_1");
    expectWorkflowAction(fx, {
      action: "promote_workflow_branch",
      workflowRunId: "wf-arena",
      branchKey: "branch_1",
    });

    expect(workflows.getById("wf-arena")?.status).toBe("completed");
  });

  it("cancels a running workflow", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const workflows = seedInterruptibleWorkflow(fx, topicId, "running");
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    await dom.click("cancel-workflow-wf-run");
    expectWorkflowAction(fx, {
      action: "cancel_workflow",
      workflowRunId: "wf-run",
    });

    expect(workflows.getById("wf-run")?.status).toBe("cancelled");
  });

  it("resumes a failed workflow", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    seedInterruptibleWorkflow(fx, topicId, "failed");
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    await dom.click("resume-workflow-wf-fail");
    expectWorkflowAction(fx, {
      action: "resume_workflow",
      workflowRunId: "wf-fail",
    });
  });
});
