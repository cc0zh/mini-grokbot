import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

const chief = "chief-of-staff";
const analyst = "briefing-analyst";
const create = { operation: "create", blocks: ["  已确认 🚀\r\n", ""] };

async function complete(api, submissionId, text, cursor) {
  const { run } = await expectT2Json(await api.submit({ submissionId, text }), 202);
  return finishT2Run(api, cursor, run.id);
}

export default async function verifyToolRegistry() {
  await withT2Service(async (api) => {
    const advertised = new Map();
    let chiefResult;
    let replacement;
    await api.startRelay(
      await createRelay({
        mockScript: (botId) => [
          ({ messages }) => {
            advertised.set(
              botId,
              getCurrentTools(messages).map(({ name }) => name),
            );
            if (botId === analyst || botId === chief) {
              const change = botId === analyst ? create : replacement;
              return fauxAssistantMessage(fauxToolCall("write_page", { change }));
            }
            return fauxAssistantMessage("自建 Bot 已回复。");
          },
          ({ messages }) => {
            if (botId === chief) chiefResult = messages.at(-1);
            return fauxAssistantMessage("已处理。");
          },
        ],
      }),
    );

    const json = (method, body) => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const { groups } = await expectT2Json(await api.request("/api/v1/workspace"), 200);
    const bot = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "自建", color: "pink", instructions: "" }),
      ),
      201,
    );
    await expectT2Json(
      await api.request(
        `/api/v1/groups/${groups[0].id}`,
        json("PATCH", { botIds: [chief, analyst, bot.id] }),
      ),
      200,
    );

    const empty = await api.snapshot();
    const { terminal } = await complete(api, "seed", "@简报整理 创建 Page", empty.eventCursor);
    const before = await api.snapshot();
    assert.deepEqual(before.page, terminal.page);
    assert.deepEqual(
      before.page?.blocks.map(({ text }) => text),
      create.blocks,
    );
    replacement = {
      operation: "replace_block",
      expectedVersion: before.page.version,
      blockId: before.page.blocks[0].id,
      text: "不应写入",
    };
    const rejected = await complete(api, "denied", "@统筹 @自建 尝试更新 Page", before.eventCursor);
    assert.deepEqual(advertised.get(chief), [], "Pi must not advertise tools to 统筹");
    assert.deepEqual(advertised.get(analyst), ["write_page"], "Pi tools for 简报整理");
    assert.deepEqual(advertised.get(bot.id), ["write_page"], "Pi tools for the custom Bot");
    assert.equal(chiefResult?.role, "toolResult");
    assert.equal(chiefResult.isError, true, "Pi must reject the unadvertised tool call");
    assert.equal(rejected.terminal.page, null, "no Page write is published");
    assert.deepEqual(
      (await api.snapshot()).page,
      before.page,
      "rejected call leaves Page unchanged",
    );
  });

  await withT2Service(async (api) => {
    let rejection;
    // Bypass Pi's tool lookup to exercise the independent service-side guard.
    await api.start(
      ({ startBot }) => {
        const turn = startBot(chief);
        try {
          turn.writePage(create);
        } catch (error) {
          rejection = error;
        }
        turn.appendText("统筹已回复。");
        turn.commitMessage();
      },
      [chief],
    );
    const before = await api.snapshot();
    const { terminal } = await complete(api, "bypass", "@统筹 测试服务防线", before.eventCursor);
    assert.match(
      rejection?.message ?? "",
      /not allowed to use write_page/,
      "service must reject a direct unauthorized write",
    );
    assert.equal(terminal.page, null);
    assert.equal((await api.snapshot()).page, before.page);
  });
}
