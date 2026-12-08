import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { V1_CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { startChild, stopChild } from "../server-process.mjs";

const model = "fixture-chat-model";
const key = "offline-bearer-credential";
const memoryNote = "已确认 🚀\n待确认";

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

export default async function verifyLiveOpenAiCompat() {
  let discoveries = 0;
  let maxTokensSeen = 0;
  let sawWriteMemoryToolCall = false;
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
      const lastUserStr = typeof lastUserText === "string" ? lastUserText : "";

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
            topicId: "topic-interview",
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
      } else if (toolNames.has("memory_upsert")) {
        if (lastMsg?.role === "tool") {
          const raw = Array.isArray(lastMsg.content)
            ? lastMsg.content.map((p) => p.text ?? "").join("")
            : lastMsg.content;
          assert.equal(JSON.parse(raw).ok, true, "memory_upsert tool result must succeed");
          chunk({ content: "整理完成：已写入私有记忆 🚀。" });
          chunk({}, "stop");
        } else {
          sawWriteMemoryToolCall = true;
          const callId = `call_wrk_${randomUUID().slice(0, 8)}`;
          const args = JSON.stringify({
            summary: "UTF-8 记忆 🚀",
            detail: memoryNote,
          });
          const split = args.indexOf("🚀");
          chunk({
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name: "memory_upsert", arguments: args.slice(0, split) },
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
  {
    const seedDb = openDatabase(dbPath);
    try {
      const store = new CommandDeskStore(seedDb);
      store.transaction(() => {
        store.ensureSecretarySession();
        store.createTopic({
          id: "topic-interview",
          title: "岗位面试准备",
          capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
          autoDispatch: false,
          memoryDoc: "Redis 限流重点。",
        });
      });
    } finally {
      seedDb.close();
    }
  }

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

    const send = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        topicId: "topic-interview",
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
      const topic = desk.body.topics.find((t) => t.id === "topic-interview");
      const worker = topic?.workers?.[0];
      const last = sec.body.messages?.at(-1);
      if (
        worker &&
        worker.workerState !== "running" &&
        last?.author === "bot" &&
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
    assert(
      workerSession.body.messages.some((m) => m.text.includes("整理完成：已写入私有记忆 🚀。")),
      "worker session must persist final bot reply after split UTF-8 memory_upsert call",
    );
    assert.equal(sawWriteMemoryToolCall, true);
    assert.equal(
      discoveries,
      0,
      "live agent uses configured/default context window without blocking on /models",
    );
    assert(maxTokensSeen >= 8_192, `live max_tokens should be >= 8192, got ${maxTokensSeen}`);

    console.log(
      "live-openai-compat: split UTF-8 memory_upsert SSE tool call -> callback persisted update with max_tokens>=8192",
    );
  } finally {
    try {
      await closeServer(upstream);
    } finally {
      try {
        if (running) await stopChild(running.child);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
}
