import { expect, it } from "vitest";
import { memorySearchTool } from "../tools/worker-session-tools.js";
import { createAgentTurnDriver } from "./agent-turn-driver.js";
import { createDriverWorker } from "./agent-turn-driver-fixture.js";
import { serveCompletions, streamDeltas } from "./openai-stream-fixture.js";

it("reassembles split UTF-8 tool calls and keeps both kinds of reasoning out of the next turn", async () => {
  const query = "限流 已确认 🚀";
  const args = JSON.stringify({ query });
  const split = args.indexOf("🚀");
  const call = {
    index: 0,
    id: "call_wrk_utf8",
    type: "function",
    function: { name: "memory_search", arguments: args.slice(0, split) },
  };
  const answer = "整理完成：已写入私有记忆 🚀。";
  const { env, requests } = serveCompletions(
    streamDeltas(
      [
        { tool_calls: [call] },
        { tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] },
      ],
      { finishReason: "tool_calls", chunkBytes: 3 },
    ),
    streamDeltas(
      [
        { reasoning_content: "THINK_CANARY_REASONING_7712: 先核对检索回执" },
        { content: "<thi" },
        { content: "nk>THINK_CANARY_TAG_8823: 再组织最终结论</th" },
        { content: `ink>\n${answer}` },
      ],
      { chunkBytes: 3 },
    ),
    streamDeltas([{ content: "历史上下文干净。" }], { chunkBytes: 11 }),
  );
  const fx = createDriverWorker([memorySearchTool]);
  const model = "fixture-chat-model";
  const driver = createAgentTurnDriver({ ...fx.binding, env: { ...env, OPENAI_MODEL: model } });
  const handlers = {
    memory_search: (input: { query: string }) => ({ ok: true, query: input.query }),
  };
  const turn = fx.startDelegatedTurn("帮我整理面试要点并记录", handlers);
  const first = await driver.executeTurn(turn);
  expect(first.status).toBe("completed");
  expect(requests[1]?.messages.at(-1)).toMatchObject({
    role: "tool",
    content: JSON.stringify({ ok: true, query }),
  });
  expect(first.finalTurnText).toBe(answer);
  fx.completeRun(turn.runId, first);
  const saved = fx.store.listMessages(turn.threadId).find((m) => m.author === "assistant");
  expect(saved?.text).toBe(answer);

  const second = await driver.executeTurn(fx.humanTurn("第二轮追问验证思考零泄漏", handlers));
  expect(second.status).toBe("completed");
  const history = JSON.stringify(requests[2]?.messages);
  expect(history).toContain("第二轮追问验证思考零泄漏");
  expect(history).toContain(answer);
  for (const marker of ["THINK_CANARY_REASONING_7712", "THINK_CANARY_TAG_8823"]) {
    expect(first.thinkingText).toContain(marker);
    expect(saved?.thinkingText).toContain(marker);
    expect(history).not.toContain(marker);
  }

  for (const request of requests) {
    expect(request.headers.get("authorization")).toBe(`Bearer ${env.OPENAI_API_KEY}`);
    expect(request.model).toBe(model);
    expect(request.stream).toBe(true);
    expect(request.max_completion_tokens ?? request.max_tokens).toBeGreaterThanOrEqual(8_192);
    const names = request.tools?.filter((t) => t.type === "function").map((t) => t.function.name);
    expect(names).toContain("memory_search");
    expect(names).not.toContain("memory_upsert");
  }
});
