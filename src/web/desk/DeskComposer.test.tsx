import { afterEach, describe, expect, it } from "vitest";
import { CommandDeskApp } from "../desk-app.js";
import {
  createTestDeskBackend,
  type DomHarness,
  makeTestTaskMeta,
  makeTestTopic,
  makeTestWorker,
  makeValidPngFile,
  mountDom,
} from "../dom-test-fixture.js";

const ISO = "2026-12-15T10:00:00.000Z";

describe("src/web/desk/DeskComposer & Quote-to-Steer zero-mock interactive tests", () => {
  let dom: DomHarness | null = null;

  afterEach(async () => {
    if (dom) {
      await dom.cleanup();
      dom = null;
    }
  });

  it("persists per-thread draft buffers across thread switches, wires Quote-to-Steer selection popover, and preserves draft + quotes on HTTP 409 thread_busy", async () => {
    const worker = makeTestWorker({ id: "w-1", name: "重构同事", topicId: "t-1" });
    const backend = createTestDeskBackend({
      topics: [makeTestTopic({ id: "t-1", title: "核心重构", workers: [worker] })],
      sessions: {
        secretary: {
          messages: [
            {
              id: "m-sec-1",
              author: "assistant",
              runId: "r-sec-1",
              senderKind: "secretary",
              thinkingText: null,
              text: "建议先把零引用导出从共享协议层剥离干净。",
              createdAt: ISO,
            },
          ],
        },
        "w-1": { messages: [] },
      },
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);

    // 1. Draft buffer persists per thread in sessionStorage across thread switch
    await dom.inputText("chat-composer-input", "秘书草稿内容");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");

    await dom.click("nav-worker-w-1");
    expect(dom.getByTestId("chat-composer-input").value).toBe("");
    await dom.inputText("chat-composer-input", "同事专属草稿");

    await dom.click("nav-secretary");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");

    // 2. Quote-to-Steer selection inside stream timeline opens SelectionQuotePopover and injects quote card
    const streamZone = dom.doc.querySelector('[data-quote-zone="stream"]');
    expect(streamZone).not.toBeNull();
    if (streamZone) {
      await dom.selectTextInElement(streamZone, "先把零引用导出从共享协议层剥离干净");
    }
    expect(dom.queryByTestId("quote-selection-btn")).not.toBeNull();
    await dom.click("quote-selection-btn");
    expect(dom.queryByTestId("quote-selection-btn")).toBeNull();
    expect(dom.queryByTestId("composer-quote-tray")).not.toBeNull();
    expect(dom.queryAllByTestId("composer-quote-item")).toHaveLength(1);

    // 3. HTTP 409 thread_busy failure renders desk-error-banner AND preserves draft text + quote cards
    backend.setNextSendError(409, "thread_busy");
    await dom.click("chat-send-btn");
    expect(dom.getByTestId("desk-error-banner").textContent).toContain("当前会话正忙");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");
    expect(dom.queryAllByTestId("composer-quote-item")).toHaveLength(1);

    // 4. Subsequent retry succeeds, composes `> [对话引用]` + draft, and clears both draft and quotes
    await dom.click("chat-send-btn");
    expect(backend.sentMessages).toHaveLength(2);
    expect(backend.sentMessages[1]?.text).toContain("> [对话引用]");
    expect(backend.sentMessages[1]?.text).toContain("先把零引用导出从共享协议层剥离干净");
    expect(backend.sentMessages[1]?.text).toContain("秘书草稿内容");
    expect(dom.getByTestId("chat-composer-input").value).toBe("");
    expect(dom.queryByTestId("composer-quote-tray")).toBeNull();
  });

  it("guards IME composing Enter, completes leading /slash skills without false-triggering on /file/paths, and steers/stops running workers", async () => {
    const runningWorker = makeTestWorker({
      id: "w-run",
      name: "执行同事",
      topicId: "t-1",
      workerState: "running",
      activeRunId: "r-live",
      taskMeta: makeTestTaskMeta({
        taskId: "w-run",
        todos: [
          { id: "td-1", text: "扫描依赖图", status: "done" },
          { id: "td-2", text: "合拢组件模块", status: "in_progress" },
        ],
      }),
    });
    const backend = createTestDeskBackend({
      topics: [makeTestTopic({ id: "t-1", title: "核心重构", workers: [runningWorker] })],
      sessions: {
        secretary: {
          availableSkills: [
            {
              name: "deploy-check",
              description: "检查部署门禁",
              origin: "repo",
              manualOnly: false,
            },
            {
              name: "daily-brief",
              description: "每日简报",
              origin: "builtin",
              manualOnly: false,
            },
          ],
        },
        "w-run": {
          availableSkills: [],
        },
      },
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);

    // 1. File path starting with /src/... must NOT trigger slash skill menu
    await dom.inputText("chat-composer-input", "/src/web/desk-app.tsx");
    expect(dom.queryByTestId("slash-skill-menu")).toBeNull();

    // 2. Leading /dep opens slash-skill-menu, filters to deploy-check, and Enter completes without submitting
    await dom.inputText("chat-composer-input", "/dep");
    expect(dom.queryByTestId("slash-skill-menu")).not.toBeNull();
    expect(dom.queryByTestId("slash-skill-opt-deploy-check")).not.toBeNull();
    expect(dom.queryByTestId("slash-skill-opt-daily-brief")).toBeNull();

    await dom.keyDown("chat-composer-input", "Enter");
    expect(dom.getByTestId("chat-composer-input").value).toBe("/skill:deploy-check ");
    expect(dom.queryByTestId("slash-skill-menu")).toBeNull();
    expect(backend.sentMessages).toHaveLength(0);

    // 3. IME composing Enter (isComposing / keyCode 229) and Shift+Enter must NOT submit
    await dom.inputText("chat-composer-input", "/skill:deploy-check 执行检查");
    await dom.keyDown("chat-composer-input", "Enter", { isComposing: true, keyCode: 229 });
    await dom.keyDown("chat-composer-input", "Enter", { shiftKey: true });
    expect(backend.sentMessages).toHaveLength(0);

    // 4. Switching to running worker shows docked ProgressTracker + running status, submits mode: "steer", and stops worker
    await dom.click("nav-worker-w-run");
    expect(dom.queryByTestId("docked-todo-tracker")).not.toBeNull();
    expect(dom.getByTestId("todo-step-td-1").textContent).toContain("扫描依赖图");
    expect(dom.getByTestId("todo-step-td-2").textContent).toContain("合拢组件模块");
    expect(dom.queryByTestId("composer-running-status")).not.toBeNull();

    await dom.inputText("chat-composer-input", "优先收敛导出符号");
    await dom.keyDown("chat-composer-input", "Enter");
    expect(backend.sentMessages).toHaveLength(1);
    expect(backend.sentMessages[0]).toMatchObject({
      threadId: "w-run",
      text: "优先收敛导出符号",
      mode: "steer",
    });

    await dom.click("composer-running-stop-btn");
    expect(backend.actions).toContainEqual({ action: "stop_worker", workerId: "w-run" });
  });

  it("handles vision vs non-vision attachments, SVG text paste, completed ProgressTracker summary, and ContextWindowWidget Prefix Cache & handoff", async () => {
    const doneWorker = makeTestWorker({
      id: "w-done",
      name: "收尾同事",
      topicId: "t-1",
      workerState: "done",
      taskMeta: makeTestTaskMeta({
        taskId: "w-done",
        todos: [
          { id: "s1", text: "清理死导出", status: "done" },
          { id: "s2", text: "补齐同目录测试", status: "done" },
        ],
      }),
    });
    const backend = createTestDeskBackend({
      supportsVision: false,
      topics: [makeTestTopic({ id: "t-1", title: "核心重构", workers: [doneWorker] })],
      sessions: {
        secretary: {
          messages: [
            {
              id: "m-hist-1",
              author: "user",
              senderKind: "user",
              text: "先查看当前模块切分",
              createdAt: ISO,
            },
          ],
          contextTelemetry: {
            modelId: "grok-4",
            roleLabel: "常驻秘书",
            contextWindow: 128000,
            outputReserveTokens: 8000,
            usedTokens: 32000,
            remainingTokens: 88000,
            cachedPrefixTokens: 24000,
            newInputTokens: 8000,
            historyIncluded: 14,
            historyOmitted: 3,
            rollThresholdTokens: 96000,
            segments: [
              {
                id: "rules",
                label: "长期规则",
                tokens: 1800,
                details: [{ id: "r-1", label: "单向分层铁律", tokens: 900 }],
              },
              {
                id: "messages",
                label: "对话历史",
                tokens: 30200,
                details: [],
              },
            ],
            peerSessions: [
              {
                threadId: "w-done",
                name: "收尾同事",
                sessionKind: "coworker",
                roleTag: "执行",
                topicId: "t-1",
                topicTitle: "核心重构",
                workerState: "done",
                isCurrent: false,
                usedTokens: 12000,
                contextWindow: 128000,
              },
            ],
          },
        },
        "w-done": {},
      },
    });

    dom = await mountDom(<CommandDeskApp request={backend.request} credential="test" />);

    // 1. Non-vision model disables image attachment button
    expect(dom.getByTestId("composer-attach-image-btn").disabled).toBe(true);

    // 2. ContextWindowWidget opens popover, renders Prefix Cache metrics, expands segment details, and triggers handoff
    await dom.click("context-gauge-trigger");
    expect(dom.queryByTestId("context-window-popover")).not.toBeNull();
    expect(dom.getByTestId("context-cached-prefix-row").textContent).toContain("24.0k");
    expect(dom.getByTestId("context-new-input-row").textContent).toContain("8.0k");
    expect(dom.getByTestId("context-output-reserve-row").textContent).toContain("8.0k");
    expect(dom.getByTestId("context-history-omitted-row").textContent).toContain("3");

    await dom.click("context-segment-rules");
    expect(dom.getByTestId("context-segment-details-rules").textContent).toContain("单向分层铁律");

    await dom.click("context-handoff-btn");
    expect(backend.actions).toContainEqual({ action: "handoff_session", threadId: "secretary" });

    // 3. Switch to completed worker, inspect completed ProgressTracker summary, toggle expand, and dismiss
    await dom.click("nav-worker-w-done");
    expect(dom.getByTestId("docked-todo-tracker").getAttribute("data-mode")).toBe("completed");
    expect(dom.getByTestId("todo-tracker-summary").textContent).toContain("✓ 已完成 2/2");
    expect(dom.getByTestId("docked-todo-tracker").getAttribute("data-expanded")).toBe("true");
    await dom.click("button.ui-pgtc__dock");
    expect(dom.getByTestId("docked-todo-tracker").getAttribute("data-expanded")).toBe("false");
    await dom.click("button.ui-pgtc__dock");
    expect(dom.getByTestId("docked-todo-tracker").getAttribute("data-expanded")).toBe("true");
    await dom.click("todo-dock-dismiss");
    expect(dom.queryByTestId("docked-todo-tracker")).toBeNull();

    // 4. Enable vision, refresh, upload PNG + remove + re-upload + paste SVG XML + send with attachment SHA
    backend.setSupportsVision(true);
    await dom.click("nav-secretary");
    expect(dom.getByTestId("composer-attach-image-btn").disabled).toBe(false);

    const png1 = makeValidPngFile("first.png");
    await dom.changeFiles("composer-file-input", [png1]);
    expect(dom.queryAllByTestId("composer-attachment-slot")).toHaveLength(1);
    await dom.click("composer-attachment-remove-0");
    expect(dom.queryByTestId("composer-attachment-tray")).toBeNull();

    const png2 = makeValidPngFile("second.png");
    await dom.changeFiles("composer-file-input", [png2]);
    expect(dom.queryAllByTestId("composer-attachment-slot")).toHaveLength(1);

    const svgFile = new File(['<svg viewBox="0 0 10 10"><circle r="4"/></svg>'], "badge.svg", {
      type: "image/svg+xml",
    });
    await dom.pasteFiles("chat-composer-input", [svgFile]);
    expect(dom.getByTestId("chat-composer-input").value).toContain("<svg");

    await dom.click("chat-send-btn");
    expect(backend.sentMessages).toHaveLength(1);
    expect(backend.sentMessages[0]?.attachments).toHaveLength(1);
    expect(backend.sentMessages[0]?.text).toContain("<svg");
  });
});
