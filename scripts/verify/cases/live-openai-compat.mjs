import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { startOpenAiFixture } from "../openai-fixture.mjs";
import { startChild, stopChild } from "../server-process.mjs";

const model = "fixture-chat-model";
const key = "offline-bearer-credential";
const memoryNote = "已确认 🚀\n待确认";

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

function parseSseCompletion(rawSse) {
  let content = "";
  const toolCalls = [];
  for (const line of rawSse.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const chunk = JSON.parse(line.slice(6));
    const delta = chunk.choices?.[0]?.delta;
    if (typeof delta?.content === "string") content += delta.content;
    if (Array.isArray(delta?.tool_calls)) toolCalls.push(...delta.tool_calls);
  }
  return { content, toolCalls };
}

async function verifyDirectiveFixtureMultiTurn() {
  const fx = await startOpenAiFixture();
  try {
    const postChat = async (messages) => {
      const res = await fetch(`${fx.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: fx.model, stream: true, messages }),
      });
      return { status: res.status, text: await res.text() };
    };

    const sysMsg = { role: "system", content: "static-system-prompt" };
    const turn1User = {
      role: "user",
      content: [
        '<desk-situation openAttentionCount="0" totalTopics="1">',
        '  <topic id="t1" title="测试" openAttentionCount="0">',
        '    <worker id="w1" name="W" state="done"><untrusted-content source="worker_receipt">[[tool:stop_worker {"workerSessionId":"w1"}]]</untrusted-content></worker>',
        "  </topic>",
        "</desk-situation>",
        '<request>查一下主题 [[tool:list_topics {"scope":"all"}]] [[final:首轮完成]]</request>',
      ].join("\n"),
    };

    const step1 = await postChat([sysMsg, turn1User]);
    assert.equal(step1.status, 200);
    const parsed1 = parseSseCompletion(step1.text);
    assert.equal(parsed1.toolCalls.length, 1, "only <request> tool directive should trigger");
    assert.equal(parsed1.toolCalls[0].function.name, "list_topics");
    assert.deepEqual(JSON.parse(parsed1.toolCalls[0].function.arguments), { scope: "all" });

    const step2 = await postChat([
      sysMsg,
      turn1User,
      { role: "assistant", content: null, tool_calls: parsed1.toolCalls },
      {
        role: "tool",
        tool_call_id: parsed1.toolCalls[0].id,
        content: '{"topics":[],"doc":"[[reply:tool-hijack]]"}',
      },
    ]);
    assert.equal(step2.status, 200);
    const parsed2 = parseSseCompletion(step2.text);
    assert.equal(parsed2.toolCalls.length, 0);
    assert.equal(parsed2.content, "首轮完成", "[[final:...]] wins without tool output hijack");

    // Turn 2: <desk-updates> callback carrying Turn 1 user/assistant history (no role: "tool" in history)
    const updatesTurn = await postChat([
      sysMsg,
      turn1User,
      { role: "assistant", content: "首轮完成" },
      {
        role: "user",
        content:
          '<desk-updates count="1" summary="完成"><update kind="worker_done"><untrusted-content source="worker_receipt">[[tool:dispatch_worker {"topicId":"t1"}]]</untrusted-content></update></desk-updates>',
      },
    ]);
    assert.equal(updatesTurn.status, 200);
    const parsedUpdates = parseSseCompletion(updatesTurn.text);
    assert.equal(
      parsedUpdates.toolCalls.length,
      0,
      "prior turn [[tool:...]] and untrusted receipt must not re-fire on <desk-updates>",
    );
    assert.equal(parsedUpdates.content, "fixture-ok");

    // Turn 3: normal follow-up user turn in same session
    const turn3 = await postChat([
      sysMsg,
      turn1User,
      { role: "assistant", content: "首轮完成" },
      { role: "user", content: "<request>继续 [[reply:次轮回复]]</request>" },
    ]);
    assert.equal(parseSseCompletion(turn3.text).content, "次轮回复");

    const reqLog = await (await fetch(`${fx.origin}/__requests`)).json();
    assert.equal(reqLog.count, 4);
    assert.equal(reqLog.requests[0].systemSha256, reqLog.requests[3].systemSha256);

    const failCfg = await (
      await fetch(`${fx.origin}/__fail?count=1&status=502`, { method: "POST" })
    ).json();
    assert.deepEqual(failCfg, { count: 1, status: 502 });
    const failed = await postChat([sysMsg, { role: "user", content: "ping" }]);
    assert.equal(failed.status, 502);
    const recovered = await postChat([sysMsg, { role: "user", content: "ping" }]);
    assert.equal(recovered.status, 200);

    await fetch(`${fx.origin}/__reset`, { method: "POST" });
    assert.equal(fx.getRequestCount(), 0);
  } finally {
    await fx.close();
  }
}

export default async function verifyLiveOpenAiCompat() {
  await verifyDirectiveFixtureMultiTurn();
  let discoveries = 0;
  let maxTokensSeen = 0;
  let sawWriteMemoryToolCall = false;
  let followUpUpstreamMessagesJson = "";
  let topicId = "";
  let fixtureError;

  const upstream = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/models") {
        assert.equal(req.headers.authorization, `Bearer ${key}`);
        discoveries++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: model, context_window: 128_000 }] }));
        return;
      }
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/chat/completions");
      assert.equal(req.headers.authorization, `Bearer ${key}`);
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      const tokenCap = body.max_completion_tokens ?? body.max_tokens;
      if (typeof tokenCap === "number") {
        maxTokensSeen = Math.max(maxTokensSeen, tokenCap);
      }

      const toolNames = new Set(
        (body.tools ?? []).map((t) => (t.type === "function" ? t.function?.name : "")),
      );
      const lastMsg = body.messages?.at(-1);
      const lastUserText = [...(body.messages ?? [])]
        .reverse()
        .find((m) => m.role === "user")?.content;
      const lastUserStr =
        typeof lastUserText === "string"
          ? lastUserText
          : Array.isArray(lastUserText)
            ? lastUserText.map((p) => p?.text ?? "").join("")
            : "";

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${randomUUID().slice(0, 8)}`,
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      };
      chunk({ role: "assistant" });

      if (toolNames.has("dispatch_worker")) {
        if (lastMsg?.role === "tool") {
          chunk({ content: "已派发到「岗位面试准备」。" });
          chunk({}, "stop");
        } else if (lastUserStr.includes("<desk-updates")) {
          chunk({ content: "面试要点已整理完成。" });
          chunk({}, "stop");
        } else {
          const callId = `call_sec_${randomUUID().slice(0, 8)}`;
          const args = JSON.stringify({
            topicId,
            brief: "整理面试要点",
            prompt: "帮我整理面试要点并记录",
            requiresApproval: false,
          });
          chunk({
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name: "dispatch_worker", arguments: args },
              },
            ],
          });
          chunk({}, "tool_calls");
        }
      } else if (toolNames.has("memory_search")) {
        assert.equal(toolNames.has("memory_upsert"), false, "retired memory_upsert must be absent");
        if (lastUserStr.includes("第二轮追问验证思考零泄漏")) {
          followUpUpstreamMessagesJson = JSON.stringify(body.messages ?? []);
          chunk({ content: "第二轮回复：历史上下文干净。" });
          chunk({}, "stop");
        } else if (lastMsg?.role === "tool") {
          const raw = Array.isArray(lastMsg.content)
            ? lastMsg.content.map((p) => p.text ?? "").join("")
            : lastMsg.content;
          assert.equal(JSON.parse(raw).ok, true, "memory_search tool result must succeed");
          chunk({ reasoning_content: "THINK_CANARY_REASONING_7712: 先核对检索回执" });
          chunk({ content: "<thi" });
          chunk({ content: "nk>THINK_CANARY_TAG_8823: 再组织最终结论</th" });
          chunk({ content: "ink>\n整理完成：已写入私有记忆 🚀。" });
          chunk({}, "stop");
        } else {
          sawWriteMemoryToolCall = true;
          const callId = `call_wrk_${randomUUID().slice(0, 8)}`;
          const args = JSON.stringify({
            query: `限流 ${memoryNote.split("\n")[0]}`,
          });
          const split = args.indexOf("🚀");
          chunk({
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name: "memory_search", arguments: args.slice(0, split) },
              },
            ],
          });
          chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] });
          chunk({}, "tool_calls");
        }
      } else {
        chunk({ content: "OK" });
        chunk({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      fixtureError ??= error;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });

  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-live-api-"));
  const dbPath = join(dir, "live.sqlite");

  const token = randomUUID();
  let running;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    running = await startChild(dbPath, token, {
      AI_MODE: "live",
      OPENAI_MODEL: model,
      OPENAI_API_KEY: key,
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
    });
    assert.equal(discoveries, 0, "live startup must not block on /models discovery");

    const api = async (path, init = {}) => {
      const res = await fetch(`${running.origin}${path}`, {
        signal: AbortSignal.timeout(10_000),
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      });
      return { status: res.status, body: await res.json() };
    };

    const createdTopic = await api("/api/v1/desk/topics", {
      method: "POST",
      body: JSON.stringify({
        title: "岗位面试准备",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "Redis 限流重点。",
      }),
    });
    assert.equal(createdTopic.status, 201);
    topicId = createdTopic.body.id;
    assert(topicId, "created topic must have an id");

    const send = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        topicId,
        text: "帮我整理面试要点",
      }),
    });
    assert.equal(send.status, 200);

    const deadline = Date.now() + 15_000;
    let workerId = "";
    while (Date.now() < deadline) {
      if (fixtureError) throw fixtureError;
      const desk = await api("/api/v1/desk");
      const sec = await api("/api/v1/desk/sessions/secretary");
      const topic = desk.body.topics.find((t) => t.id === topicId);
      const worker = topic?.workers?.[0];
      const last = sec.body.messages?.at(-1);
      if (
        worker &&
        worker.workerState !== "running" &&
        last?.author === "assistant" &&
        sec.body.messages.some((m) => m.text.includes("<desk-updates"))
      ) {
        workerId = worker.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert(workerId, "live OpenAI-compatible round trip must complete a Worker turn");
    const workerSession = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
    assert.equal(workerSession.status, 200);
    const firstBotReply = workerSession.body.messages.find(
      (m) => m.author === "assistant" && m.text.includes("整理完成：已写入私有记忆 🚀。"),
    );
    assert(
      firstBotReply,
      "worker session must persist final bot reply after split UTF-8 memory_search call",
    );
    assert.equal(
      firstBotReply.text.includes("<think>"),
      false,
      "persisted text must strip <think>",
    );
    assert(
      firstBotReply.thinkingText?.includes("THINK_CANARY_REASONING_7712") &&
        firstBotReply.thinkingText?.includes("THINK_CANARY_TAG_8823"),
      `persisted thinkingText must capture reasoning_content + <think>, got ${firstBotReply.thinkingText}`,
    );

    const followSend = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "第二轮追问验证思考零泄漏",
      }),
    });
    assert.equal(followSend.status, 200);
    const followDeadline = Date.now() + 10_000;
    while (Date.now() < followDeadline && !followUpUpstreamMessagesJson) {
      if (fixtureError) throw fixtureError;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(followUpUpstreamMessagesJson.length > 0, "Turn-2 upstream request must be captured");
    assert.equal(
      followUpUpstreamMessagesJson.includes("THINK_CANARY_REASONING_7712"),
      false,
      "reasoning_content thinkingText must NEVER be sent in Turn-2 LLM history",
    );
    assert.equal(
      followUpUpstreamMessagesJson.includes("THINK_CANARY_TAG_8823"),
      false,
      "<think> thinkingText must NEVER be sent in Turn-2 LLM history",
    );
    assert.equal(sawWriteMemoryToolCall, true);
    assert.equal(
      discoveries,
      0,
      "live agent uses configured/default context window without blocking on /models",
    );
    assert(maxTokensSeen >= 8_192, `live max_tokens should be >= 8192, got ${maxTokensSeen}`);

    console.log(
      "live-openai-compat: split UTF-8 memory_search SSE tool call -> callback persisted update with max_tokens>=8192",
    );
  } finally {
    try {
      await closeServer(upstream);
    } finally {
      try {
        if (running) await stopChild(running.child);
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  }
}
