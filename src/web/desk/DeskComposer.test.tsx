import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDeskFixture, type DeskFixture } from "../../server/http/desk-service-fixture.js";
import { makeRealPng } from "../../server/infra/png-fixture.js";
import { createDeskApi } from "../stores/desk-api.js";
import { mountDesk } from "./desk-fixture.js";

function seedReply(fx: DeskFixture) {
  fx.store.ensureSecretarySession();
  const { reply } = fx.seedTurn(
    "secretary",
    "从哪里开始？",
    "建议先把零引用导出从共享协议层剥离干净。",
  );
  return reply.id;
}

async function selectQuote(dom: Awaited<ReturnType<typeof mountDesk>>, messageId: string) {
  const streamZone = dom.doc.querySelector(
    `[data-message-id="${messageId}"] [data-quote-zone="stream"]`,
  );
  expect(streamZone).not.toBeNull();
  if (!streamZone) throw new Error("Missing quote zone in the assistant message");
  await dom.selectTextInElement(streamZone, "先把零引用导出从共享协议层剥离干净");
}

describe("DeskComposer drafts and quotes", () => {
  it("preserves separate secretary and coworker drafts across thread switches", async () => {
    const fx = createDeskFixture();
    const topic = fx.seedTopic();
    fx.store.createWorkerSession({ id: "w-1", name: "重构同事", topicId: topic.id });
    const dom = await mountDesk(fx);
    await dom.inputText("chat-composer-input", "秘书草稿内容");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");

    await dom.click("nav-worker-w-1");
    expect(dom.getByTestId("chat-composer-input").value).toBe("");
    await dom.inputText("chat-composer-input", "同事专属草稿");

    await dom.click("nav-secretary");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");
    await dom.click("nav-worker-w-1");
    expect(dom.getByTestId("chat-composer-input").value).toBe("同事专属草稿");
  });

  it("adds the selected passage to the quote tray and dismisses the selection popover", async () => {
    const fx = createDeskFixture();
    const messageId = seedReply(fx);
    const dom = await mountDesk(fx);
    await selectQuote(dom, messageId);
    expect(dom.queryByTestId("quote-selection-btn")).not.toBeNull();
    await dom.click("quote-selection-btn");
    expect(dom.queryByTestId("quote-selection-btn")).toBeNull();
    expect(dom.queryByTestId("composer-quote-tray")).not.toBeNull();
    expect(dom.queryAllByTestId("composer-quote-item")).toHaveLength(1);
    expect(dom.getByTestId("composer-quote-item").textContent).toContain(
      "先把零引用导出从共享协议层剥离干净",
    );
  });

  it("retains draft and quote on HTTP 409 submission_conflict and clears both only after a successful retry", async () => {
    const fx = createDeskFixture({ reply: "已收到带引用的重构草稿。" });
    const messageId = seedReply(fx);
    // Commit a different draft under the first submission ID before it reaches the HTTP handler.
    const request: typeof fetch = async (input, init) => {
      if (!fx.sentMessages.length && String(input).endsWith("/messages")) {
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
    await dom.inputText("chat-composer-input", "秘书草稿内容");
    await selectQuote(dom, messageId);
    await dom.click("quote-selection-btn");
    await dom.click("chat-send-btn");
    expect(fx.requests.at(-1)?.status).toBe(409);
    expect(dom.getByTestId("desk-error-banner").textContent).toContain("发送消息失败");
    expect(dom.getByTestId("chat-composer-input").value).toBe("秘书草稿内容");
    expect(dom.queryAllByTestId("composer-quote-item")).toHaveLength(1);

    await dom.click("chat-send-btn");
    expect(fx.sentMessages).toHaveLength(2);
    expect(fx.sentMessages[1]?.text).toBe(fx.sentMessages[0]?.text);
    expect(fx.sentMessages[1]?.submissionId).not.toBe(fx.sentMessages[0]?.submissionId);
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
});

async function skillDesk() {
  const fx = createDeskFixture({
    skills: { "deploy-check": "检查部署门禁", "daily-brief": "每日简报" },
  });
  return { fx, dom: await mountDesk(fx) };
}

describe("Composer keyboard handling", () => {
  it("ignores a leading slash in a file path when skills are available", async () => {
    const { dom } = await skillDesk();
    await dom.inputText("chat-composer-input", "/src/web/desk-app.tsx");
    expect(dom.queryByTestId("slash-skill-menu")).toBeNull();
  });

  it("filters slash skills and completes the selection on Enter without sending", async () => {
    const { fx, dom } = await skillDesk();
    await dom.inputText("chat-composer-input", "/dep");
    expect(dom.queryByTestId("slash-skill-menu")).not.toBeNull();
    expect(dom.queryByTestId("slash-skill-opt-deploy-check")).not.toBeNull();
    expect(dom.queryByTestId("slash-skill-opt-daily-brief")).toBeNull();

    await dom.keyDown("chat-composer-input", "Enter");
    expect(dom.getByTestId("chat-composer-input").value).toBe("/skill:deploy-check ");
    expect(dom.queryByTestId("slash-skill-menu")).toBeNull();
    expect(fx.sentMessages).toHaveLength(0);
  });

  it.for([
    { name: "an IME composition", keys: { isComposing: true } },
    { name: "IME key code 229", keys: { keyCode: 229 } },
    { name: "both IME signals", keys: { isComposing: true, keyCode: 229 } },
    { name: "Shift", keys: { shiftKey: true } },
  ])("keeps the draft when Enter is pressed with $name", async ({ keys }) => {
    const { fx, dom } = await skillDesk();
    await dom.inputText("chat-composer-input", "/skill:deploy-check 执行检查");
    await dom.keyDown("chat-composer-input", "Enter", keys);
    expect(fx.sentMessages).toHaveLength(0);
    expect(dom.getByTestId("chat-composer-input").value).toBe("/skill:deploy-check 执行检查");
  });
});

async function runningWorker() {
  const fx = createDeskFixture();
  const topic = fx.seedTopic();
  const worker = fx.store.createWorkerSession({
    id: "w-run",
    name: "执行同事",
    topicId: topic.id,
    workerState: "running",
  });
  const { runId } = fx.store.startRun({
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
  await dom.click("nav-worker-w-run");
  return { fx, dom, worker, runId };
}

describe("Worker progress and controls", () => {
  it("shows running status and the current and completed steps in the dock", async () => {
    const { dom } = await runningWorker();
    expect(dom.queryByTestId("docked-todo-tracker")).not.toBeNull();
    expect(dom.getByTestId("todo-step-td-1").textContent).toContain("扫描依赖图");
    expect(dom.getByTestId("todo-step-td-2").textContent).toContain("合拢组件模块");
    expect(dom.queryByTestId("composer-running-status")).not.toBeNull();
  });

  it("steers the current worker without replacing its active run", async () => {
    const { fx, dom, worker, runId } = await runningWorker();
    await dom.inputText("chat-composer-input", "优先收敛导出符号");
    await dom.keyDown("chat-composer-input", "Enter");
    expect(fx.sentMessages).toHaveLength(1);
    expect(fx.sentMessages[0]).toMatchObject({
      threadId: "w-run",
      text: "优先收敛导出符号",
      mode: "steer",
    });
    expect(fx.store.getActiveRunId(worker.id)).toBe(runId);
  });

  it("stops the active worker even with a pending steer", async () => {
    const { fx, dom, worker } = await runningWorker();
    await dom.inputText("chat-composer-input", "优先收敛导出符号");
    await dom.keyDown("chat-composer-input", "Enter");
    expect(fx.sentMessages[0]?.mode).toBe("steer");
    await dom.click("composer-running-stop-btn");
    expect(fx.actions).toContainEqual({ action: "stop_worker", workerId: "w-run" });
    expect(fx.store.getActiveRunId(worker.id)).toBeNull();
    expect(fx.store.getWorkerSession(worker.id)?.workerState).toBe("paused");
  });

  it("expands, collapses and dismisses a completed todo summary", async () => {
    const fx = createDeskFixture();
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
    const dom = await mountDesk(fx);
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
});

describe("Context window", () => {
  it("renders real prefix cache metrics, full over-budget history and rule details", async () => {
    const fx = createDeskFixture({ contextWindow: 16384 });
    fx.store.ensureSecretarySession();
    const api = createDeskApi(fx.request, fx.token);
    await api.memory("create", {
      scope: "global",
      kind: "rule",
      summary: "单向分层铁律",
      detail: "共享协议层保持零平台依赖。",
    });
    for (let i = 0; i < 12; i++)
      fx.seedTurn("secretary", `查看模块 ${i}`, "已检查分层。".repeat(210));
    const { contextTelemetry: metrics } = await api.get("deskSession", { threadId: "secretary" });
    if (!metrics) throw new Error("missing session telemetry");
    expect(metrics.cachedPrefixTokens).toBeGreaterThan(0);
    expect(metrics.newInputTokens).toBeGreaterThan(0);
    expect(metrics.historyOmitted).toBe(0);
    expect(metrics.historyIncluded).toBe(24);
    expect(metrics.usedTokens).toBeGreaterThan(metrics.contextWindow);
    expect(metrics.segments.filter((s) => s.tokens > 0).map((s) => s.id)).toEqual(
      expect.arrayContaining(["rules", "messages", "system_prompt", "system_tools"]),
    );
    const dom = await mountDesk(fx);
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
    expect(dom.queryByTestId("context-history-omitted-row")).toBeNull();
    await dom.click("context-segment-rules");
    expect(dom.getByTestId("context-segment-details-rules").textContent).toContain("单向分层铁律");
  });

  it("requests handoff for the active secretary session", async () => {
    const fx = createDeskFixture({
      reply:
        "## 目标与当前话题\n已检查 #1\n## 进行中的事与下一步\n无\n## 刚完成的事\n无\n## 等待中的事\n无\n## 检索线索\n#1\n<ledger></ledger>\n<media></media>",
    });
    fx.store.ensureSecretarySession();
    fx.seedTurn("secretary", "查看模块", "已检查分层。");
    const dom = await mountDesk(fx);
    await dom.click("context-gauge-trigger");
    await dom.click("context-handoff-btn");
    expect(fx.actions).toContainEqual({ action: "handoff_session", threadId: "secretary" });
    expect(fx.store.sessions.getHandoffContext("secretary").handoffSummary).toContain(
      "已检查 [msg:",
    );
  });
});

describe("Composer attachments", () => {
  it("disables image uploads without vision support", async () => {
    const dom = await mountDesk(createDeskFixture({ vision: false }));
    expect(dom.getByTestId("composer-attach-image-btn").disabled).toBe(true);
  });

  it("removes and reattaches a real PNG before persisting its CAS reference", async () => {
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
    await dom.inputText("chat-composer-input", "核对重新附加的图片");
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
  });

  it("pastes SVG as text alongside a PNG without treating the SVG as an image attachment", async () => {
    const fx = createDeskFixture({ vision: true, reply: "已核对图片。" });
    const dom = await mountDesk(fx);
    const png = makeRealPng(32, 32);
    const file = new File([new Uint8Array(png)], "chart.png", { type: "image/png" });
    await dom.changeFiles("composer-file-input", [file]);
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
    expect(fx.sentMessages[0]?.text).toContain("<svg");
    expect(
      fx.store
        .listMessages("secretary")
        .some((m) => m.text.includes(sha) && m.text.includes("<svg")),
    ).toBe(true);
  });
});
