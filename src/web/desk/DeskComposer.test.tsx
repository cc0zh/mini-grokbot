import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDeskFixture } from "../../server/http/desk-service-fixture.js";
import { makeRealPng } from "../../server/infra/png-fixture.js";
import { getMemoryStore } from "../../server/memory/memory.js";
import { createDeskApi } from "../stores/desk-api.js";
import { mountDesk } from "./desk-fixture.js";

describe("DeskComposer and Quote-to-Steer with the desk service", () => {
  it("persists per-thread draft buffers across thread switches, wires Quote-to-Steer selection popover, and preserves draft + quotes on HTTP 409 submission_conflict", async () => {
    const fx = createDeskFixture({ reply: "已收到带引用的重构草稿。" });
    const topic = fx.seedTopic();
    fx.store.createWorkerSession({ id: "w-1", name: "重构同事", topicId: topic.id });
    const { reply } = fx.seedTurn(
      "secretary",
      "从哪里开始？",
      "建议先把零引用导出从共享协议层剥离干净。",
    );
    // Simulate two clients submitting different drafts under the same id.
    let conflict = false;
    const request: typeof fetch = async (input, init) => {
      if (conflict && String(input).endsWith("/messages")) {
        conflict = false;
        const { submissionId } = JSON.parse(String(init?.body));
        const { runId } = fx.store.startRun({
          threadId: "secretary",
          submissionId,
          userText: "另一条消息",
          ownerKind: "human",
        });
        fx.store.completeRun({ threadId: "secretary", runId, replyText: "收到。" });
      }
      return fx.request(input, init);
    };
    const dom = await mountDesk({ request, token: fx.token });
    // 1. Draft buffer persists per thread in sessionStorage across thread switch
    await dom.inputText("chat-composer-input", "秘书草稿内容");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");

    await dom.click("nav-worker-w-1");
    expect(dom.getByTestId("chat-composer-input").value).toBe("");
    await dom.inputText("chat-composer-input", "同事专属草稿");

    await dom.click("nav-secretary");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");

    // 2. Quote-to-Steer selection inside stream timeline opens SelectionQuotePopover and injects quote card
    const streamZone = dom.doc.querySelector(
      `[data-message-id="${reply.id}"] [data-quote-zone="stream"]`,
    );
    expect(streamZone).not.toBeNull();
    if (streamZone) {
      await dom.selectTextInElement(streamZone, "先把零引用导出从共享协议层剥离干净");
    }
    expect(dom.queryByTestId("quote-selection-btn")).not.toBeNull();
    await dom.click("quote-selection-btn");
    expect(dom.queryByTestId("quote-selection-btn")).toBeNull();
    expect(dom.queryByTestId("composer-quote-tray")).not.toBeNull();
    expect(dom.queryAllByTestId("composer-quote-item")).toHaveLength(1);

    // 3. HTTP 409 submission_conflict failure renders desk-error-banner AND preserves draft text + quote cards
    conflict = true;
    await dom.click("chat-send-btn");
    expect(fx.requests.at(-1)?.status).toBe(409);
    expect(dom.getByTestId("desk-error-banner").textContent).toContain("发送消息失败");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");
    expect(dom.queryAllByTestId("composer-quote-item")).toHaveLength(1);

    // 4. Subsequent retry succeeds, composes `> [对话引用]` + draft, and clears both draft and quotes
    await dom.click("chat-send-btn");
    expect(fx.sentMessages).toHaveLength(2);
    expect(fx.store.getLatestRun("secretary")?.status).toBe("completed");
    expect(dom.doc.body.textContent).toContain("已收到带引用的重构草稿。");
    expect(fx.sentMessages[1]?.text).toContain("> [对话引用]");
    expect(fx.sentMessages[1]?.text).toContain("先把零引用导出从共享协议层剥离干净");
    expect(fx.sentMessages[1]?.text).toContain("秘书草稿内容");
    expect(
      fx.store.listMessages("secretary").some((m) => m.text === fx.sentMessages[1]?.text),
    ).toBe(true);
    expect(dom.getByTestId("chat-composer-input").value).toBe("");
    expect(dom.queryByTestId("composer-quote-tray")).toBeNull();
  });

  it("guards IME composing Enter, completes leading /slash skills without false-triggering on /file/paths, and steers/stops running workers", async () => {
    const fx = createDeskFixture({
      skills: { "deploy-check": "检查部署门禁", "daily-brief": "每日简报" },
    });
    const topic = fx.seedTopic();
    const worker = fx.store.createWorkerSession({
      id: "w-run",
      name: "执行同事",
      topicId: topic.id,
      workerState: "running",
    });
    fx.store.startRun({
      threadId: worker.id,
      submissionId: "live",
      ownerKind: "human",
      userText: "开始重构",
    });
    fx.store.tasks.ensure({ taskId: worker.id });
    fx.store.tasks.update([], worker.id, {
      todos: [
        { id: "td-1", text: "扫描依赖图", status: "done" },
        { id: "td-2", text: "合拢组件模块", status: "in_progress" },
      ],
    });
    const dom = await mountDesk(fx);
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
    expect(fx.sentMessages).toHaveLength(0);

    // 3. IME composing Enter (isComposing / keyCode 229) and Shift+Enter must NOT submit
    await dom.inputText("chat-composer-input", "/skill:deploy-check 执行检查");
    await dom.keyDown("chat-composer-input", "Enter", { isComposing: true, keyCode: 229 });
    await dom.keyDown("chat-composer-input", "Enter", { shiftKey: true });
    expect(fx.sentMessages).toHaveLength(0);

    // 4. Switching to running worker shows docked ProgressTracker + running status, submits mode: "steer", and stops worker
    await dom.click("nav-worker-w-run");
    expect(dom.queryByTestId("docked-todo-tracker")).not.toBeNull();
    expect(dom.getByTestId("todo-step-td-1").textContent).toContain("扫描依赖图");
    expect(dom.getByTestId("todo-step-td-2").textContent).toContain("合拢组件模块");
    expect(dom.queryByTestId("composer-running-status")).not.toBeNull();

    await dom.inputText("chat-composer-input", "优先收敛导出符号");
    await dom.keyDown("chat-composer-input", "Enter");
    expect(fx.sentMessages).toHaveLength(1);
    expect(fx.sentMessages[0]).toMatchObject({
      threadId: "w-run",
      text: "优先收敛导出符号",
      mode: "steer",
    });

    await dom.click("composer-running-stop-btn");
    expect(fx.actions).toContainEqual({ action: "stop_worker", workerId: "w-run" });
    expect(fx.store.getActiveRunId(worker.id)).toBeNull();
  });

  it("renders real prefix cache telemetry, history truncation, rules, handoff and completed todos without vision", async () => {
    const fx = createDeskFixture({ contextWindow: 16384 });
    const topic = fx.seedTopic();
    const worker = fx.store.createWorkerSession({
      id: "w-done",
      name: "收尾同事",
      topicId: topic.id,
      workerState: "done",
    });
    fx.store.tasks.ensure({ taskId: worker.id });
    fx.store.tasks.update([], worker.id, {
      todos: [
        { id: "s1", text: "清理死导出", status: "done" },
        { id: "s2", text: "补齐同目录测试", status: "done" },
      ],
    });
    getMemoryStore(fx.db).createOwner({
      scope: "global",
      kind: "rule",
      summary: "单向分层铁律",
      detail: "共享协议层保持零平台依赖。",
    });
    for (let i = 0; i < 12; i++)
      fx.seedTurn("secretary", `查看模块 ${i}`, "已检查分层。".repeat(210));
    const { contextTelemetry: metrics } = await createDeskApi(fx.request, fx.token).getSession(
      "secretary",
    );
    if (!metrics) throw new Error("missing session telemetry");
    expect(metrics.cachedPrefixTokens).toBeGreaterThan(0);
    expect(metrics.newInputTokens).toBeGreaterThan(0);
    expect(metrics.historyOmitted).toBeGreaterThan(0);
    expect(metrics.segments.filter((s) => s.tokens > 0).map((s) => s.id)).toEqual(
      expect.arrayContaining(["rules", "messages", "system_prompt", "system_tools"]),
    );
    const dom = await mountDesk(fx);
    expect(dom.getByTestId("composer-attach-image-btn").disabled).toBe(true);
    await dom.click("context-gauge-trigger");
    expect(dom.queryByTestId("context-window-popover")).not.toBeNull();
    for (const [row, value] of [
      ["cached-prefix", metrics.cachedPrefixTokens],
      ["new-input", metrics.newInputTokens],
      ["output-reserve", metrics.outputReserveTokens],
    ] as const) {
      expect(dom.getByTestId(`context-${row}-row`).textContent).toContain(
        value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`,
      );
    }
    expect(dom.getByTestId("context-history-omitted-row").textContent).toContain(
      String(metrics.historyOmitted),
    );
    await dom.click("context-segment-rules");
    expect(dom.getByTestId("context-segment-details-rules").textContent).toContain("单向分层铁律");
    await dom.click("context-handoff-btn");
    expect(fx.actions).toContainEqual({ action: "handoff_session", threadId: "secretary" });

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
  });

  it("uploads a real PNG, removes and reattaches it, pastes SVG text and persists the CAS reference", async () => {
    const fx = createDeskFixture({ vision: true, reply: "已核对图片。" });
    const dom = await mountDesk(fx);
    const png = makeRealPng(32, 32);
    expect(dom.getByTestId("composer-attach-image-btn").disabled).toBe(false);

    const png1 = new File([new Uint8Array(png)], "first.png", { type: "image/png" });
    await dom.changeFiles("composer-file-input", [png1]);
    expect(dom.queryAllByTestId("composer-attachment-slot")).toHaveLength(1);
    await dom.click("composer-attachment-remove-0");
    expect(dom.queryByTestId("composer-attachment-tray")).toBeNull();

    const png2 = new File([new Uint8Array(png)], "second.png", { type: "image/png" });
    await dom.changeFiles("composer-file-input", [png2]);
    expect(dom.queryAllByTestId("composer-attachment-slot")).toHaveLength(1);

    const svgFile = new File(['<svg viewBox="0 0 10 10"><circle r="4"/></svg>'], "badge.svg", {
      type: "image/svg+xml",
    });
    await dom.pasteFiles("chat-composer-input", [svgFile]);
    expect(dom.getByTestId("chat-composer-input").value).toContain("<svg");

    await dom.click("chat-send-btn");
    expect(fx.sentMessages).toHaveLength(1);
    expect(fx.store.getLatestRun("secretary")?.status).toBe("completed");
    const sha = createHash("sha256").update(png).digest("hex");
    expect(fx.sentMessages[0]?.attachments).toEqual([sha]);
    const stored = await fx.request(`/api/v1/desk/attachments/${sha}`, {
      headers: { authorization: `Bearer ${fx.token}` },
    });
    expect(stored.status).toBe(200);
    expect(Buffer.from(await stored.arrayBuffer())).toEqual(png);
    expect(fx.store.listMessages("secretary").some((m) => m.text.includes(sha))).toBe(true);
    expect(fx.sentMessages[0]?.text).toContain("<svg");
  });
});
