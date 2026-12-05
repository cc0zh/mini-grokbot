import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sseEvents } from "../../../dist/contracts/index.js";
import { startChild, stopChild } from "../server-process.mjs";
import { expectT2Json, waitForT2Fixture } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

const model = "fixture-chat-model";
const key = "offline-bearer-credential";
const callId = "call_page_37";
const blocks = ["已确认 🚀", "待确认"];
const reply = ["整理完成：", "请看简报。"];

export default async function verifyLiveOpenAiCompat() {
  let scenario;
  let requests = 0;
  let discoveries = 0;
  let fixtureError;
  const closed = Promise.withResolvers();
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
      assert(
        body.tools?.some((tool) => tool.type === "function" && tool.function.name === "write_page"),
        "write_page not declared",
      );
      const attempt = ++requests;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason = null) => {
        const frame = {
          id: `chatcmpl-${attempt}`,
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }],
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      };
      chunk({ role: "assistant" });
      if (scenario === "page" && attempt === 1) {
        const args = JSON.stringify({ change: { operation: "create", blocks } });
        const split = args.indexOf("🚀");
        const start = { name: "write_page", arguments: args.slice(0, split) };
        chunk({ tool_calls: [{ index: 0, id: callId, type: "function", function: start }] });
        chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] });
        chunk({}, "tool_calls");
      } else if (scenario === "page") {
        assert.equal(attempt, 2, "one follow-up completion after the tool call");
        const tool = body.messages.at(-1);
        assert.equal(tool.role, "tool");
        assert.equal(tool.tool_call_id, callId);
        const result = Array.isArray(tool.content)
          ? tool.content.map((part) => part.text).join("")
          : tool.content;
        assert.deepEqual(JSON.parse(result), { accepted: true });
        for (const content of reply) chunk({ content });
        chunk({}, "stop");
      } else {
        assert.equal(attempt, 1, `${scenario} must not retry`);
        chunk({ content: `partial ${scenario}` });
        if (scenario === "cancel") {
          // No finish, end or timeout here: only the real client can close this response.
          res.once("close", () => closed.resolve());
          return;
        }
        if (scenario === "length") chunk({}, "length");
        else assert.equal(scenario, "no-finish");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      fixtureError ??= error;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });

  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-live-api-"));
  const token = randomUUID();
  let running;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    running = await startChild(join(dir, "live.sqlite"), token, {
      AI_MODE: "live",
      OPENAI_MODEL: model,
      OPENAI_API_KEY: key,
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
    });
    assert.equal(discoveries, 0, "live startup must not block on context discovery");
    const request = (path, options = {}) =>
      fetch(`${running.origin}${path}`, {
        signal: AbortSignal.timeout(10_000),
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...options.headers },
      });
    const { groups } = await expectT2Json(await request("/api/v1/workspace"), 200);
    const thread = `/api/v1/threads/${encodeURIComponent(groups[0].id)}`;
    const snapshot = async () => expectT2Json(await request(thread), 200);
    let persistedPage;
    for (scenario of ["page", "length", "no-finish", "cancel"]) {
      requests = 0;
      const before = await snapshot();
      const { run } = await expectT2Json(
        await request(`${thread}/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ submissionId: scenario, text: `@简报整理 ${scenario}` }),
        }),
        202,
      );
      const feed = await request(`${thread}/events`, {
        headers: { "Last-Event-ID": `${before.eventEpoch}:${before.eventCursor}` },
      });
      assert.equal(feed.status, 200);
      const deltas = [];
      let terminal;
      for await (const { event, data } of readEvents(feed.body)) {
        const frame = sseEvents[event].parse(JSON.parse(data));
        if (fixtureError) throw fixtureError;
        if (event === "run.text_delta") {
          assert.equal(frame.runId, run.id);
          deltas.push(frame.text);
          if (scenario === "cancel") {
            const cancelled = await expectT2Json(
              await request(`${thread}/runs/${run.id}/cancel`, { method: "POST" }),
              200,
            );
            assert.equal(cancelled.reason, "interrupted");
          }
        }
        if (event === "run.failed" || event === "run.completed") {
          terminal = frame.run ?? frame;
          break;
        }
      }
      assert.equal(terminal?.id, run.id, `${scenario}: missing terminal event`);
      const after = await snapshot();
      assert.deepEqual(after.latestRun, terminal);
      assert.deepEqual(after.drafts, []);
      const replies = after.messages.filter((msg) => msg.runId === run.id);
      if (scenario === "page") {
        assert.equal(
          terminal.status,
          "completed",
          `tool round trip ended ${terminal.status}/${terminal.reason}`,
        );
        assert.equal(requests, 2);
        assert.deepEqual(deltas, reply);
        assert.deepEqual(
          replies.map((msg) => msg.text),
          [reply.join("")],
        );
        persistedPage = after.page;
        assert.deepEqual(
          persistedPage?.blocks.map((block) => block.text),
          blocks,
        );
      } else {
        assert.equal(terminal.status, "failed", `${scenario} must not commit a partial answer`);
        assert.equal(
          terminal.reason,
          scenario === "cancel"
            ? "interrupted"
            : scenario === "length"
              ? "model_output_truncated"
              : "model_error",
        );
        assert.equal(requests, 1);
        assert.deepEqual(replies, []);
        assert.deepEqual(after.page, persistedPage);
        if (scenario === "cancel") {
          assert.deepEqual(deltas, ["partial cancel"]);
          await waitForT2Fixture(closed.promise, AbortSignal.timeout(3_000)).catch(() => {
            assert.fail("cancel did not close the upstream streaming response before cleanup");
          });
        }
      }
    }
    assert.equal(discoveries, 1, "discover context once on first model use, then cache it");
    console.log(
      "live-openai-compat: tool round trip persisted Page; length classified as truncation, missing finish as model_error; cancel closed upstream",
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
