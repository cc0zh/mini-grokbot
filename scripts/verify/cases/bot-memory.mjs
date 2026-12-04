import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

function lastToolResult(messages) {
  const entry = messages.at(-1);
  assert.equal(entry?.role, "toolResult");
  const text =
    typeof entry.content === "string"
      ? entry.content
      : (entry.content?.map((part) => part.text ?? "").join("") ?? "");
  return { isError: entry.isError, payload: JSON.parse(text) };
}

function userPromptText(messages) {
  const userMsg = messages.find((m) => m.role === "user");
  if (!userMsg) return "";
  return typeof userMsg.content === "string"
    ? userMsg.content
    : userMsg.content.map((p) => p.text ?? "").join("");
}

export default async function verifyBotMemory() {
  // 1) Cross-thread persistence, 4KB overwrite, >4KB rejection, and failure rollback
  await withT2Service(async (api) => {
    const promptsSeen = [];
    let toolResults = [];
    let mode = "write-v1";

    await api.startRelay(
      await createRelay({
        mockScript: () => {
          if (mode === "write-v1") {
            return [
              ({ messages }) => {
                promptsSeen.push(userPromptText(messages));
                return fauxAssistantMessage(
                  fauxToolCall("write_memory", { content: "偏好：输出保持三段式结构。" }),
                );
              },
              ({ messages }) => {
                toolResults.push(lastToolResult(messages));
                return fauxAssistantMessage("已记住偏好。");
              },
            ];
          }
          if (mode === "overwrite-v2") {
            return [
              ({ messages }) => {
                promptsSeen.push(userPromptText(messages));
                return fauxAssistantMessage(
                  fauxToolCall("write_memory", { content: "最新偏好：只保留关键结论。" }),
                );
              },
              ({ messages }) => {
                toolResults.push(lastToolResult(messages));
                return fauxAssistantMessage("已覆写记忆。");
              },
            ];
          }
          if (mode === "too-large") {
            return [
              ({ messages }) => {
                promptsSeen.push(userPromptText(messages));
                return fauxAssistantMessage(
                  fauxToolCall("write_memory", { content: "x".repeat(4097) }),
                );
              },
              ({ messages }) => {
                toolResults.push(lastToolResult(messages));
                return fauxAssistantMessage("超长记忆已拒绝。");
              },
            ];
          }
          if (mode === "fail-discard") {
            return [
              fauxAssistantMessage(
                fauxToolCall("write_memory", { content: "失败轮次的记忆不应落盘" }),
              ),
              () => {
                throw new Error("forced failure");
              },
            ];
          }
          return [
            ({ messages }) => {
              promptsSeen.push(userPromptText(messages));
              return fauxAssistantMessage("已读取记忆。");
            },
          ];
        },
      }),
    );

    // Thread 1 (default): write v1
    const s0 = await api.snapshot();
    const r1 = await expectT2Json(
      await api.submit({ submissionId: "mem-1", text: "@统筹 记住我的输出偏好" }),
      202,
    );
    await finishT2Run(api, s0.eventCursor, r1.run.id);
    assert.deepEqual(toolResults, [{ isError: false, payload: { accepted: true } }]);
    assert(!promptsSeen[0].includes("<memory>"), "no memory tag when empty");

    // Create Thread 2 (new group with same bot): verify memory from Thread 1 is injected!
    const group2 = await expectT2Json(
      await api.request("/api/v1/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "新工作群", botIds: ["chief-of-staff"] }),
      }),
      201,
    );
    mode = "overwrite-v2";
    toolResults = [];
    const s2Before = await expectT2Json(await api.request(`/api/v1/threads/${group2.id}`), 200);
    const r2 = await expectT2Json(
      await api.request(`/api/v1/threads/${group2.id}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submissionId: "mem-2", text: "@统筹 在新群更新偏好" }),
      }),
      202,
    );
    await finishT2Run(
      { ...api, snapshot: () => expectT2Json(api.request(`/api/v1/threads/${group2.id}`), 200) },
      s2Before.eventCursor,
      r2.run.id,
    ).catch(async () => {
      // Poll thread 2 snapshot directly
      for (let i = 0; i < 40; i++) {
        const snap = await expectT2Json(await api.request(`/api/v1/threads/${group2.id}`), 200);
        if (snap.latestRun?.status !== "running") return;
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    assert(
      promptsSeen[1].includes("<memory>偏好：输出保持三段式结构。</memory>"),
      "thread 2 must receive bot memory from thread 1",
    );
    assert.deepEqual(toolResults, [{ isError: false, payload: { accepted: true } }]);

    // Thread 1: verify >4KB rejected and overwritten v2 is visible
    mode = "too-large";
    toolResults = [];
    const s3 = await api.snapshot();
    const r3 = await expectT2Json(
      await api.submit({ submissionId: "mem-3", text: "@统筹 写入超长记忆" }),
      202,
    );
    await finishT2Run(api, s3.eventCursor, r3.run.id);
    assert(
      promptsSeen[2].includes("<memory>最新偏好：只保留关键结论。</memory>"),
      "overwritten memory persists across threads",
    );
    assert.deepEqual(toolResults, [
      { isError: true, payload: { accepted: false, code: "memory_too_large" } },
    ]);

    // Failed run must not overwrite memory
    mode = "fail-discard";
    const s4 = await api.snapshot();
    const r4 = await expectT2Json(
      await api.submit({ submissionId: "mem-4", text: "@统筹 失败轮次" }),
      202,
    );
    await finishT2Run(api, s4.eventCursor, r4.run.id, "run.failed");

    mode = "read-check";
    const s5 = await api.snapshot();
    const r5 = await expectT2Json(
      await api.submit({ submissionId: "mem-5", text: "@统筹 检查最终记忆" }),
      202,
    );
    await finishT2Run(api, s5.eventCursor, r5.run.id);
    assert(
      promptsSeen[3].includes("<memory>最新偏好：只保留关键结论。</memory>"),
      "failed run must not alter committed memory",
    );

    // Deleting a bot must purge its plaintext memory row from bot_memories
    const tempBot = await expectT2Json(
      await api.request("/api/v1/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "临时参谋", color: "purple", instructions: "" }),
      }),
      201,
    );
    const tempGroup = await expectT2Json(
      await api.request("/api/v1/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "临时群", botIds: [tempBot.id] }),
      }),
      201,
    );
    mode = "write-v1";
    await expectT2Json(
      await api.request(`/api/v1/threads/${tempGroup.id}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submissionId: "mem-temp-1", text: "记住机密偏好" }),
      }),
      202,
    );
    for (let i = 0; i < 40; i++) {
      const snap = await expectT2Json(await api.request(`/api/v1/threads/${tempGroup.id}`), 200);
      if (snap.latestRun?.status !== "running") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const dbBeforeDelete = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      const row = dbBeforeDelete
        .prepare("SELECT content FROM bot_memories WHERE bot_id = ?")
        .get(tempBot.id);
      assert.equal(row?.content, "偏好：输出保持三段式结构。");
    } finally {
      dbBeforeDelete.close();
    }
    await expectT2Json(await api.request(`/api/v1/bots/${tempBot.id}`, { method: "DELETE" }), 200);
    const dbAfterDelete = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      const row = dbAfterDelete
        .prepare("SELECT content FROM bot_memories WHERE bot_id = ?")
        .get(tempBot.id);
      assert.equal(row, undefined, "soft-deleting bot must clear its bot_memories row");
    } finally {
      dbAfterDelete.close();
    }
  });

  // 2) Tool-gate enforcement on write_memory (taint + delegated hop)
  await withT2Service(async (api) => {
    let taintDenial;
    let delegatedDenial;

    await api.startRelay(
      await createRelay({
        toolGatePolicy: {
          blockWritesOnDelegatedHop: true,
          isTainted: ({ inputText }) => inputText.includes("[TAINTED]"),
        },
        mockScript: (botId) => {
          if (botId === "chief-of-staff") {
            return [
              fauxAssistantMessage(fauxToolCall("write_memory", { content: "不应写入" })),
              ({ messages }) => {
                const res = lastToolResult(messages);
                if (res.payload.code === "tainted_context_denied") {
                  taintDenial = res;
                  return fauxAssistantMessage("污点写入已拦截。");
                }
                return fauxAssistantMessage(
                  fauxToolCall("handoff_to_bot", {
                    botId: "briefing-analyst",
                    handoffNote: "检查委托写记忆拦截",
                  }),
                );
              },
              fauxAssistantMessage("已交棒。"),
            ];
          }
          return [
            fauxAssistantMessage(fauxToolCall("write_memory", { content: "委托跳记忆" })),
            ({ messages }) => {
              delegatedDenial = lastToolResult(messages);
              return fauxAssistantMessage("委托跳写记忆已拦截。");
            },
          ];
        },
      }),
    );

    const s1 = await api.snapshot();
    const r1 = await expectT2Json(
      await api.submit({ submissionId: "mem-taint", text: "@统筹 [TAINTED] 尝试写记忆" }),
      202,
    );
    await finishT2Run(api, s1.eventCursor, r1.run.id);
    assert.equal(taintDenial?.isError, true);
    assert.equal(taintDenial?.payload.code, "tainted_context_denied");

    const s2 = await api.snapshot();
    const stream = await api.openEvents(s2.eventCursor);
    await expectT2Json(
      await api.submit({ submissionId: "mem-hop", text: "@统筹 交棒给简报整理" }),
      202,
    );
    try {
      for (;;) {
        const frame = await stream.next();
        if (frame.event === "run.completed" && frame.data.nextRun === null) break;
      }
    } finally {
      await stream.close();
    }
    assert.equal(delegatedDenial?.isError, true);
    assert.equal(delegatedDenial?.payload.code, "delegated_hop_denied");
  });
}
