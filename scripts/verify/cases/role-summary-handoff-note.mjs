import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

function textOf(message) {
  const content = message?.content;
  return typeof content === "string"
    ? content
    : (content?.map((part) => part.text ?? "").join("") ?? "");
}

function lastToolResult(messages) {
  const entry = messages.at(-1);
  assert.equal(entry?.role, "toolResult");
  return { isError: entry.isError, text: textOf(entry) };
}

export default async function verifyRoleSummaryAndHandoffNote() {
  await withT2Service(async (api) => {
    const ids = { lead: "", reviewer: "" };
    const handoffInstruction = "请重点核查并发锁与超时边界，不要重写前两段。";
    let leadSystemPrompt = "";
    let reviewerUserPrompt = "";
    let reviewerRetryPrompt = "";
    let numberTypeResult;
    let nullTypeResult;
    let reviewerTurns = 0;

    await api.startRelay(
      await createRelay({
        mockScript(botId) {
          if (botId === ids.lead) {
            return [
              ({ messages }) => {
                leadSystemPrompt = messages
                  .filter((message) => message.role === "system")
                  .map(textOf)
                  .join("\n");
                return fauxAssistantMessage(
                  fauxToolCall("handoff_to_bot", {
                    botId: ids.reviewer,
                    handoffNote: 123,
                  }),
                );
              },
              ({ messages }) => {
                numberTypeResult = lastToolResult(messages);
                return fauxAssistantMessage(
                  fauxToolCall("handoff_to_bot", {
                    botId: ids.reviewer,
                    handoffNote: null,
                  }),
                );
              },
              ({ messages }) => {
                nullTypeResult = lastToolResult(messages);
                return fauxAssistantMessage(
                  fauxToolCall("handoff_to_bot", {
                    botId: ids.reviewer,
                    handoffNote: handoffInstruction,
                  }),
                );
              },
              fauxAssistantMessage("初稿已就绪，交由红队重点核查并发与超时边界。"),
            ];
          }
          reviewerTurns += 1;
          if (reviewerTurns === 1) {
            return [
              ({ messages }) => {
                reviewerUserPrompt = messages
                  .filter((message) => message.role === "user")
                  .map(textOf)
                  .join("\n");
                return fauxAssistantMessage("   ");
              },
            ];
          }
          return [
            ({ messages }) => {
              reviewerRetryPrompt = messages
                .filter((message) => message.role === "user")
                .map(textOf)
                .join("\n");
              return fauxAssistantMessage("重试后已按交接指令完成边界核查。");
            },
          ];
        },
      }),
    );

    const json = (method, body) => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const lead = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", {
          name: "主笔",
          color: "blue",
          roleSummary: "负责起草技术方案并交棒给红队审查",
          instructions: "起草方案后交棒给红队。",
        }),
      ),
      201,
    );
    assert.equal(lead.roleSummary, "负责起草技术方案并交棒给红队审查");
    ids.lead = lead.id;

    const reviewer = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", {
          name: "红队",
          color: "orange",
          instructions: "挑出逻辑漏洞。",
        }),
      ),
      201,
    );
    assert.equal(reviewer.roleSummary, "", "omitting roleSummary defaults to empty string");
    ids.reviewer = reviewer.id;

    const updatedReviewer = await expectT2Json(
      await api.request(
        `/api/v1/bots/${reviewer.id}`,
        json("PATCH", { roleSummary: "专挑架构漏洞与边界条件" }),
      ),
      200,
    );
    assert.equal(updatedReviewer.roleSummary, "专挑架构漏洞与边界条件");

    await expectT2Json(
      await api.request(
        "/api/v1/groups/default",
        json("PATCH", { botIds: [lead.id, reviewer.id] }),
      ),
      200,
    );

    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    await expectT2Json(
      await api.submit({ submissionId: "role-handoff-note-1", text: "请起草并审查方案。" }),
      202,
    );

    let nextRunFromEvent = null;
    let failedRun = null;
    try {
      for (;;) {
        const frame = await stream.next();
        if (frame.event === "run.completed" && frame.data.nextRun) {
          nextRunFromEvent = frame.data.nextRun;
        }
        if (frame.event === "run.failed") {
          failedRun = frame.data;
          break;
        }
      }
    } finally {
      await stream.close();
    }

    assert.equal(numberTypeResult?.isError, true, "numeric handoffNote must be rejected");
    assert.equal(nullTypeResult?.isError, true, "null handoffNote must be rejected");
    assert(
      leadSystemPrompt.includes("专挑架构漏洞与边界条件"),
      "peer directory exposes roleSummary to other bots",
    );
    assert.equal(
      nextRunFromEvent?.handoffNote,
      handoffInstruction,
      "child run persists structured handoffNote",
    );
    assert(
      reviewerUserPrompt.startsWith(`<handoff_note>${handoffInstruction}</handoff_note>`),
      "receiving bot prompt places <handoff_note> at the top",
    );
    assert.equal(failedRun?.handoffNote, handoffInstruction);

    const afterFail = await api.snapshot();
    const { run: retried } = await expectT2Json(
      await api.submit({ submissionId: "role-handoff-note-retry", retryRunId: failedRun.id }),
      202,
    );
    assert.equal(retried.handoffNote, handoffInstruction, "retry Run preserves handoffNote");
    await finishT2Run(api, afterFail.eventCursor, retried.id);
    assert(
      reviewerRetryPrompt.startsWith(`<handoff_note>${handoffInstruction}</handoff_note>`),
      "retried child run still receives <handoff_note> at the top",
    );
  });
}
