import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

function userPromptText(messages) {
  const userMsg = messages.find((m) => m.role === "user");
  if (!userMsg) return "";
  return typeof userMsg.content === "string"
    ? userMsg.content
    : userMsg.content.map((p) => p.text ?? "").join("");
}

export default async function verifyBotConfigAndMemoryApi() {
  await withT2Service(async (api) => {
    const advertised = [];
    const seenPrompts = [];

    await api.startRelay(
      await createRelay({
        mockScript: () => [
          ({ messages }) => {
            advertised.push(getCurrentTools(messages).map(({ name }) => name));
            seenPrompts.push(userPromptText(messages));
            return fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["动态开启文档权限后写入的内容"] },
              }),
            );
          },
          fauxAssistantMessage("已执行本轮任务。"),
        ],
      }),
    );

    const json = (method, body) => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    // 1) Create a custom bot with restricted allowedTools (no write_page, no write_memory)
    const reviewer = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", {
          name: "只读参谋",
          color: "green",
          roleSummary: "只审阅与交棒，不直接修改文档",
          instructions: "只做审阅。",
          allowedTools: ["handoff_to_bot"],
        }),
      ),
      201,
    );
    assert.deepEqual(reviewer.allowedTools, ["handoff_to_bot"]);

    const group = await expectT2Json(
      await api.request(
        "/api/v1/groups",
        json("POST", { name: "通用方案组", botIds: [reviewer.id] }),
      ),
      201,
    );

    // 2) Verify REST GET/PUT memory API + 4KB validation + prompt injection
    const memEmpty = await expectT2Json(
      await api.request(`/api/v1/bots/${reviewer.id}/memory`),
      200,
    );
    assert.deepEqual(memEmpty, { botId: reviewer.id, content: "", updatedAt: null });

    await expectT2Json(
      await api.request(
        `/api/v1/bots/${reviewer.id}/memory`,
        json("PUT", { content: "x".repeat(4097) }),
      ),
      400,
      "invalid_request",
    );

    const memSaved = await expectT2Json(
      await api.request(
        `/api/v1/bots/${reviewer.id}/memory`,
        json("PUT", { content: "人工写入偏好：先给结论再给依据。" }),
      ),
      200,
    );
    assert.equal(memSaved.content, "人工写入偏好：先给结论再给依据。");
    assert.ok(memSaved.updatedAt);

    // Run 1: restricted tools -> write_page is not advertised and rejected; memory is injected
    const before1 = await expectT2Json(await api.request(`/api/v1/threads/${group.id}`), 200);
    const { run: run1 } = await expectT2Json(
      await api.request(
        `/api/v1/threads/${group.id}/runs`,
        json("POST", { submissionId: "cfg-1", text: "尝试写文档" }),
      ),
      202,
    );
    for (let i = 0; i < 40; i++) {
      const snap = await expectT2Json(await api.request(`/api/v1/threads/${group.id}`), 200);
      if (snap.latestRun?.id === run1.id && snap.latestRun.status !== "running") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(advertised[0], ["handoff_to_bot"]);
    assert(seenPrompts[0].includes("<memory>人工写入偏好：先给结论再给依据。</memory>"));
    const after1 = await expectT2Json(await api.request(`/api/v1/threads/${group.id}`), 200);
    assert.equal(after1.page, null, "restricted bot must not commit Page");

    // 3) Enable write_page via PATCH /api/v1/bots/:botId and clear memory via PUT ""
    const updated = await expectT2Json(
      await api.request(
        `/api/v1/bots/${reviewer.id}`,
        json("PATCH", { allowedTools: ["write_page", "handoff_to_bot"] }),
      ),
      200,
    );
    assert.deepEqual(updated.allowedTools, ["write_page", "handoff_to_bot"]);

    const memCleared = await expectT2Json(
      await api.request(`/api/v1/bots/${reviewer.id}/memory`, json("PUT", { content: "" })),
      200,
    );
    assert.deepEqual(memCleared, { botId: reviewer.id, content: "", updatedAt: null });

    // Run 2: newly granted write_page succeeds and cleared memory is absent
    const { run: run2 } = await expectT2Json(
      await api.request(
        `/api/v1/threads/${group.id}/runs`,
        json("POST", { submissionId: "cfg-2", text: "现在写入文档" }),
      ),
      202,
    );
    for (let i = 0; i < 40; i++) {
      const snap = await expectT2Json(await api.request(`/api/v1/threads/${group.id}`), 200);
      if (snap.latestRun?.id === run2.id && snap.latestRun.status !== "running") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(advertised[1], ["write_page", "handoff_to_bot"]);
    assert(!seenPrompts[1].includes("<memory>"), "cleared memory must not be injected");
    const after2 = await expectT2Json(await api.request(`/api/v1/threads/${group.id}`), 200);
    assert.deepEqual(
      after2.page?.blocks.map((b) => b.text),
      ["动态开启文档权限后写入的内容"],
    );
    assert.notEqual(before1.latestRun?.id, run2.id);

    // Ensure default thread still works cleanly with preset allowedTools
    const s0 = await api.snapshot();
    const { run: presetRun } = await expectT2Json(
      await api.submit({ submissionId: "cfg-preset", text: "@统筹 确认默认权限" }),
      202,
    );
    await finishT2Run(api, s0.eventCursor, presetRun.id);
    assert.deepEqual(advertised[2], ["write_memory", "handoff_to_bot"]);
  });

  // 4) In-flight Run blocks concurrent PUT /api/v1/bots/:botId/memory with 409 bot_busy
  await withT2Service(async (api) => {
    const toolEntered = Promise.withResolvers();
    const releaseTool = Promise.withResolvers();

    await api.startRelay(
      await createRelay({
        async beforeToolExecution(toolName) {
          if (toolName === "write_memory") {
            toolEntered.resolve();
            await releaseTool.promise;
          }
        },
        mockScript: () => [
          fauxAssistantMessage(fauxToolCall("write_memory", { content: "运行中 Bot 写入的记忆" })),
          fauxAssistantMessage("已写入记忆。"),
        ],
      }),
    );

    const before = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "mem-busy-1", text: "@统筹 写入记忆" }),
      202,
    );
    await toolEntered.promise;
    await expectT2Json(
      await api.request("/api/v1/bots/chief-of-staff/memory", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "并发人工覆写应被拒" }),
      }),
      409,
      "bot_busy",
    );
    releaseTool.resolve();
    await finishT2Run(api, before.eventCursor, run.id);

    const afterRun = await expectT2Json(
      await api.request("/api/v1/bots/chief-of-staff/memory"),
      200,
    );
    assert.equal(afterRun.content, "运行中 Bot 写入的记忆");

    const manualAfter = await expectT2Json(
      await api.request("/api/v1/bots/chief-of-staff/memory", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "结束后人工修改成功" }),
      }),
      200,
    );
    assert.equal(manualAfter.content, "结束后人工修改成功");
  });
}
