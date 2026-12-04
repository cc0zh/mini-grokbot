import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MAX_BOT_TURNS_PER_CHAIN, MAX_HANDOFF_HOPS } from "../../../dist/contracts.js";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, withT2Service } from "../service.mjs";

const chief = "chief-of-staff";
const analyst = "briefing-analyst";

function textOf(message) {
  const { content } = message ?? {};
  return typeof content === "string"
    ? content
    : (content?.map((part) => part.text ?? "").join("") ?? "");
}

export default async function verifyHandoffLoopGuard() {
  await withT2Service(async (api) => {
    const observed = [];
    let blockedToolResult = "";
    const relay = await createRelay({
      mockScript(botId) {
        const hop = observed.length;
        const peer = botId === chief ? analyst : chief;
        return [
          ({ messages }) => {
            const system = messages
              .filter((msg) => msg.role === "system")
              .map(textOf)
              .join("\n");
            const user = messages
              .filter((msg) => msg.role === "user")
              .map(textOf)
              .join("\n");
            observed.push({ hop, botId, system, user });
            return fauxAssistantMessage(
              fauxToolCall("handoff_to_bot", {
                botId: peer,
                handoffNote: `第 ${hop} 跳交接核对`,
              }),
            );
          },
          ({ messages }) => {
            const toolResult = messages.findLast((msg) => msg.role === "toolResult");
            const resultText = textOf(toolResult);
            if (toolResult?.isError) {
              blockedToolResult = resultText;
              return fauxAssistantMessage("单成员接力次数已达上限，直接向用户收尾答复。");
            }
            return fauxAssistantMessage(`第 ${hop} 跳已交棒给 ${peer}。`);
          },
        ];
      },
    });
    await api.startRelay(relay);

    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    const { run: root } = await expectT2Json(
      await api.submit({ submissionId: "loop-guard-ping-pong", text: "你试试怎么交接" }),
      202,
    );
    assert.equal(root.hop, 0);

    const completed = [];
    try {
      for (;;) {
        const frame = await stream.next();
        assert.notEqual(frame.event, "run.failed");
        if (frame.event === "run.completed") {
          completed.push(frame.data);
          if (frame.data.nextRun === null) break;
        }
      }
    } finally {
      await stream.close();
    }

    // Two bots with MAX_BOT_TURNS_PER_CHAIN=2: hop 0 (A#1) -> hop 1 (B#1) -> hop 2 (A#2) -> hop 3 (B#2, blocked).
    const expectedRuns = MAX_BOT_TURNS_PER_CHAIN * 2;
    assert.equal(completed.length, expectedRuns, "two-bot ping-pong stops at per-bot turn cap");
    assert.deepEqual(
      completed.map(({ run }) => run.hop),
      Array.from({ length: expectedRuns }, (_, hop) => hop),
    );
    assert(
      blockedToolResult.includes("bot_turn_limit_reached"),
      `expected bot_turn_limit_reached, got: ${blockedToolResult}`,
    );
    assert(
      blockedToolResult.includes("不再交给该成员") &&
        blockedToolResult.includes("如无其他合适成员接手"),
      "tool result allows handing off to another member or finishing directly",
    );

    // System prompt stays byte-identical across hops for the same bot (preserves prompt cache prefix).
    assert.equal(
      observed[0].system,
      observed[2].system,
      "same bot system prompt must not vary by hop",
    );
    assert.equal(
      observed[1].system,
      observed[3].system,
      "same peer system prompt must not vary by hop",
    );
    assert(observed[0].system.includes("不要为了确认、汇报或演示再把任务交棒回上一位成员"));

    // hop 0 keeps <request> and puts hop budget in user prompt.
    assert(observed[0].user.includes("<request>你试试怎么交接</request>"));
    assert(!observed[0].user.includes("<origin_request>"));
    assert(
      observed[0].user.includes(`<handoff_budget hop="0" remaining_hops="${MAX_HANDOFF_HOPS}" />`),
    );

    // hop > 0 isolates original user message as <origin_request>, keeps <handoff_note> at top, and updates <handoff_budget>.
    assert(observed[1].user.startsWith("<handoff_note>第 0 跳交接核对</handoff_note>"));
    assert(observed[1].user.includes("<origin_request>你试试怎么交接</origin_request>"));
    assert(!observed[1].user.includes("<request>"));
    assert(
      observed[1].user.includes(
        `<handoff_budget hop="1" remaining_hops="${MAX_HANDOFF_HOPS - 1}" />`,
      ),
    );

    const after = await api.snapshot();
    assert.equal(after.latestRun.status, "completed");
    assert.equal(after.latestRun.hop, expectedRuns - 1);
    console.log(
      `handoff-loop-guard: 2-bot ping-pong stopped at hop ${expectedRuns - 1} (bot_turn_limit_reached) + origin_request isolation`,
    );
  });
}
