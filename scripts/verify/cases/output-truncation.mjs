import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sseEvents } from "../../../dist/contracts/index.js";
import { startChild, stopChild } from "../server-process.mjs";
import { expectT2Json } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

const model = "DeepSeek-Flash";
const apiKey = "sk-Xfixture-only-8Kp2FZ";
const partial = "部分正文-canary";
const thinking = "上游推理-canary";
const input = "@统筹\n材料-canary";
const cap = 32_768;

export default async function verifyOutputTruncation() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-output-"));
  const dbPath = join(dir, "output.sqlite");
  const calls = [];
  let finishReason = "length";
  let content = partial;
  let reasoning = cap - 8;
  let releasePartial;
  const upstream = createServer(async (req, res) => {
    if (req.url === "/compatible/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: model, context_window: 128_000 }] }));
      return;
    }
    assert.equal(req.url, "/compatible/chat/completions");
    const payload = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    calls.push(payload.max_tokens ?? payload.max_completion_tokens);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const frame = (choices, usage) =>
      `data: ${JSON.stringify({ id: "chatcmpl-output", object: "chat.completion.chunk", created: 1, model, choices, usage })}\n\n`;
    const delta = (delta, finish_reason = null) => [{ index: 0, delta, finish_reason }];
    res.write(frame(delta({ role: "assistant", reasoning_content: thinking, content })));
    if (content === partial)
      await new Promise((resolve) => {
        releasePartial = resolve;
      });
    res.end(
      `${frame(delta({}, finishReason))}${frame([], {
        prompt_tokens: 70,
        completion_tokens: cap,
        total_tokens: cap + 70,
        completion_tokens_details: { reasoning_tokens: reasoning },
      })}data: [DONE]\n\n`,
    );
  });
  let running;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const token = randomUUID();
    running = await startChild(dbPath, token, {
      AI_MODE: "live", // The only upstream is the in-process loopback fixture above.
      OPENAI_MODEL: model,
      OPENAI_API_KEY: apiKey,
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/compatible`,
      OPENAI_MAX_TOKENS: String(cap),
    });
    const request = (path, init) =>
      fetch(`${running.origin}${path}`, {
        signal: AbortSignal.timeout(10_000),
        ...init,
        headers: { Authorization: `Bearer ${token}`, ...init?.headers },
      });
    const { groups } = await expectT2Json(await request("/api/v1/workspace"), 200);
    const thread = `/api/v1/threads/${encodeURIComponent(groups[0].id)}`;
    const snapshot = async () => expectT2Json(await request(thread), 200);

    async function submit(body, expected, streamed = "") {
      const before = await snapshot();
      const { run } = await expectT2Json(
        await request(`${thread}/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ submissionId: randomUUID(), ...body }),
        }),
        202,
      );
      const feed = await request(`${thread}/events`, {
        headers: {
          Accept: "text/event-stream",
          "Last-Event-ID": `${before.eventEpoch}:${before.eventCursor}`,
        },
      });
      assert.equal(feed.status, 200);
      let received = "";
      for await (const { event, data } of readEvents(feed.body)) {
        const value = sseEvents[event].parse(JSON.parse(data));
        if (event === "run.text_delta") {
          received += value.text;
          if (releasePartial && received === partial) {
            assert.equal(
              (await snapshot()).drafts[0]?.text,
              partial,
              "draft exists during streaming",
            );
            releasePartial();
            releasePartial = undefined;
          }
        }
        if (event === "message.committed" && expected !== "success") {
          assert.notEqual(value.author, "bot", "failed reply must not commit");
        }
        if (event !== "run.completed" && event !== "run.failed") continue;
        assert.equal(event, expected === "success" ? "run.completed" : "run.failed");
        assert.equal(received, streamed);
        const terminal = event === "run.completed" ? value.run : value;
        assert.equal(terminal.id, run.id);
        if (expected !== "success") assert.equal(terminal.reason, expected);
        const after = await snapshot();
        assert.deepEqual(after.latestRun, terminal);
        assert.deepEqual(after.drafts, []);
        assert.equal(
          after.messages.filter(({ author }) => author === "bot").length,
          expected === "success" ? 1 : 0,
        );
        assert(after.messages.some(({ id, text }) => id === run.inputMessageId && text === input));
        return terminal;
      }
      assert.fail("missing terminal SSE frame");
    }

    const partialRun = await submit({ text: input }, "model_output_truncated", partial);
    content = undefined;
    reasoning = cap;
    const reasoningRun = await submit({ text: input }, "model_output_truncated");
    assert.deepEqual(calls, [cap, cap], "length is terminal, not an automatic retry");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      for (const { id } of [partialRun, reasoningRun]) {
        assert.equal(
          db.prepare("SELECT failure_code FROM runs WHERE id = ?").get(id).failure_code,
          "model_output_truncated",
        );
      }
    } finally {
      db.close();
    }

    finishReason = `unknown ${apiKey} ****${apiKey.slice(-4)} ${"x".repeat(300)}`;
    const providerError = await submit({ text: input }, "model_error");
    finishReason = "stop";
    content = "完整回复";
    reasoning = 0;
    const retry = await submit({ retryRunId: reasoningRun.id }, "success", content);
    assert.equal(
      retry.inputMessageId,
      reasoningRun.inputMessageId,
      "explicit retry reuses the input",
    );
    assert.deepEqual(calls, [cap, cap, cap, cap]);

    await stopChild(running.child);
    const log = running.stdout();
    for (const secret of [apiKey, apiKey.slice(-4), thinking, partial, "材料-canary", content]) {
      assert(
        !log.includes(secret) && !running.stderr().includes(secret),
        "diagnostic must not reveal canaries",
      );
    }
    const turns = log
      .split(/\r?\n/)
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === "bot_turn");
    assert.equal(turns.length, 4);
    for (const [run, replyLength, tokens] of [
      [partialRun, partial.length, cap - 8],
      [reasoningRun, 0, cap],
    ]) {
      const turn = turns.find(({ runId }) => runId === run.id);
      assert.equal(turn.result, "model_output_truncated");
      assert.equal(turn.stopReason, "length");
      assert.equal(turn.rawStopReason, "length");
      assert.equal(turn.replyLength, replyLength);
      assert.equal(turn.requestedMaxTokens, cap);
      assert.equal(turn.usage.completion, cap);
      assert.equal(turn.usage.reasoning, tokens);
    }
    const bad = turns.find(({ runId }) => runId === providerError.id);
    assert.match(bad.rawStopReason, /^unknown \[REDACTED\] \[REDACTED\]/);
    assert.equal(bad.rawStopReason.length, 240);
    const good = turns.find(({ runId }) => runId === retry.id);
    assert.equal(good.result, "success");
    assert.equal(good.stopReason, "stop");
    assert.equal(good.rawStopReason, "stop");
    assert.equal(good.requestedMaxTokens, cap);
    assert.equal(good.usage.reasoning, 0);
    console.log(
      "output-truncation: partial and reasoning-only length, draft/SQLite/SSE cleanup, manual retry and redacted payload diagnostics",
    );
  } finally {
    releasePartial?.();
    try {
      if (running) await stopChild(running.child);
      await closeServer(upstream);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
