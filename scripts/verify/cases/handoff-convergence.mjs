import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, withT2Service } from "../service.mjs";

function textOf({ content }) {
  return typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
}

export default async function verifyHandoffConvergence() {
  await withT2Service(async (api) => {
    const botIds = [];
    const prompts = [];
    const handoffNote = "请核对清单里的合计数。";
    await api.startRelay(
      await createRelay({
        mockScript(botId) {
          return [
            ({ messages }) => {
              const system = messages.find(({ role }) => role === "system");
              const user = messages.find(({ role }) => role === "user");
              const handoff = system.toolsAdded.find(({ name }) => name === "handoff_to_bot");
              prompts.push({ system: textOf(system), user: textOf(user), handoff });
              // Deliberately drive the chain to its last hop to inspect the boundary prompt.
              return prompts.length === 21
                ? fauxAssistantMessage("汇总核对完成。")
                : fauxAssistantMessage(
                    fauxToolCall("handoff_to_bot", {
                      botId: botIds.find((id) => id !== botId),
                      handoffNote,
                    }),
                  );
            },
            fauxAssistantMessage("清单已交给下一位成员核对。"),
          ];
        },
      }),
    );

    const json = (method, body) => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    for (const name of ["记录员", "核对员"]) {
      const bot = await expectT2Json(
        await api.request("/api/v1/bots", json("POST", { name, color: "blue", instructions: "" })),
        201,
      );
      botIds.push(bot.id);
    }
    await expectT2Json(await api.request("/api/v1/groups/default", json("PATCH", { botIds })), 200);

    const { eventCursor } = await api.snapshot();
    const stream = await api.openEvents(eventCursor);
    const completed = [];
    try {
      await expectT2Json(
        await api.submit({ submissionId: "convergence", text: "请汇总清单并核对合计数。" }),
        202,
      );
      while (completed.length < 21) {
        const { event, data } = await stream.next();
        assert.notEqual(event, "run.failed", JSON.stringify(data));
        if (event === "run.completed") completed.push(data);
      }
    } finally {
      await stream.close();
    }
    assert.deepEqual(
      completed.map(({ run }) => run.hop),
      Array.from({ length: 21 }, (_, hop) => hop),
    );
    assert.deepEqual(completed[0].run.botIds, [botIds[0]]);
    assert.deepEqual(completed[0].nextRun.botIds, [botIds[1]]);
    assert.equal(completed[0].nextRun.id, completed[1].run.id);
    assert.equal(completed[0].nextRun.handoffNote, handoffNote);
    assert.equal(completed[20].nextRun, null);
    assert.equal(prompts.length, 21);

    const [root, firstHandoff] = prompts;
    const last = prompts[20];
    assert(root.handoff, "mock must receive the handoff_to_bot tool declaration");
    assert(
      /明确.*尚未完成.*子任务/.test(root.handoff.description),
      "handoff_to_bot description must limit handoffs to clear, unfinished subtasks",
    );
    assert.match(root.handoff.description, /已完成.*等用户.*已交回结果.*本跳收尾/);
    assert.match(root.handoff.description, /没做完.*不能交回上一棒/);
    assert.match(root.handoff.description, /不要仅为确认、礼貌回复或演示交接/);
    assert.match(root.handoff.description, /handoffNote.*具体任务与关注点/);
    assert.match(root.system, /一个阶段只有一个所有者/);
    assert.match(root.system, /没有新增实质内容.*收尾/);
    assert.match(root.system, /收到交棒后先判断.*简短回复收尾.*不要交回/);
    for (const { system, user } of prompts) {
      // Normal identity and peer directories still contain the configured names and IDs.
      // Use a custom group to catch leaks of hard-coded preset or model names.
      assert.doesNotMatch(system, /统筹|简报|面试|chief-of-staff|briefing-analyst|deepseek/i);
      assert.doesNotMatch(system, /<handoff_progress>/);
      assert.match(user, /<history>[\s\S]*<\/history>\n<page>null<\/page>\n<request>/);
    }
    assert.equal(root.system, last.system, "the same bot's system prompt is stable across hops");
    assert.match(
      root.user,
      /^<handoff_progress>当前 hop=0，剩余 20 次交棒机会。<\/handoff_progress>/,
    );
    assert(firstHandoff.user.startsWith(`<handoff_note>${handoffNote}</handoff_note>\n`));
    assert.match(
      firstHandoff.user,
      /<handoff_progress>当前 hop=1，剩余 19 次交棒机会。<\/handoff_progress>/,
    );
    assert.match(
      last.user,
      /<handoff_progress>当前 hop=20，剩余 0 次交棒机会。.*不能再交棒.*收尾。<\/handoff_progress>/,
    );
  });
  console.log(
    "handoff-convergence: mock received convergence rules, hop 0/1/20 progress and handoffNote",
  );
}
