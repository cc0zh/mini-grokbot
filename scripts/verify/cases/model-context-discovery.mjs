import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startChild, stopChild } from "../server-process.mjs";
import { expectT2Json } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

const unknownModel = "fixture-context-model";
const key = "metadata-key-canary";
const largeRequest = `@统筹 ${"中".repeat(230_000)}`;

export default async function verifyModelContextDiscovery() {
  let modelsStatus = 200;
  let modelsPayload;
  let model = unknownModel;
  const requests = [];
  const caps = [];
  const upstream = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/proxy/v1/models") {
      requests.push("GET /models");
      res.writeHead(modelsStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify(modelsPayload));
      return;
    }
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/proxy/v1/chat/completions");
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    assert.equal(body.model, model);
    caps.push(body.max_tokens ?? body.max_completion_tokens);
    requests.push("POST /chat/completions");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const frame = (delta, finish_reason = null) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-context",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
    res.end(
      `${frame({ role: "assistant" })}${frame({ content: "完成" })}${frame({}, "stop")}data: [DONE]\n\n`,
    );
  });
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-context-"));
  const token = randomUUID();
  let running;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const env = {
      AI_MODE: "live",
      OPENAI_MODEL: model,
      OPENAI_API_KEY: key,
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/proxy/v1/`,
    };
    // An explicit value is authoritative and can reject input without querying metadata.
    modelsPayload = { data: [{ id: model, context_window: 1_048_576 }] };
    running = await startChild(join(dir, "explicit.sqlite"), token, {
      ...env,
      OPENAI_CONTEXT_WINDOW: "128",
    });
    assert.deepEqual(requests, [], "startup does not fetch /models");
    await runExpecting(running.origin, token, "@统筹 普通请求", "context_overflow");
    assert.deepEqual(requests, [], "explicit context preflight blocks without any upstream call");
    await stopChild(running.child);
    running = undefined;

    // No explicit override: fetch lazily, cache the matching model, and use 1,048,576.
    modelsPayload = {
      object: "list",
      data: [
        { id: "another-model", context_window: 128 },
        { id: model, context_window: 1_048_576, max_output_tokens: 393_216 },
      ],
    };
    running = await startChild(join(dir, "discovered.sqlite"), token, env);
    assert.deepEqual(requests, [], "live startup does not block on model discovery");
    await runExpecting(running.origin, token, largeRequest, "completed");
    assert.deepEqual(requests, ["GET /models", "POST /chat/completions"]);
    await runExpecting(running.origin, token, "@统筹 cached follow-up", "completed");
    assert.deepEqual(
      requests,
      ["GET /models", "POST /chat/completions", "POST /chat/completions"],
      "the lazily fetched model window is cached for subsequent turns",
    );
    await stopChild(running.child);
    running = undefined;

    // Missing metadata falls back to 273,000: this fits 50K input tokens but not a 32,768 window.
    modelsStatus = 503;
    modelsPayload = { error: "upstream-body-canary" };
    requests.length = 0;
    running = await startChild(join(dir, "fallback.sqlite"), token, env);
    assert.deepEqual(requests, [], "fallback discovery also remains lazy");
    await runExpecting(running.origin, token, `@统筹 ${"中".repeat(40_000)}`, "completed");
    assert.deepEqual(requests, ["GET /models", "POST /chat/completions"]);
    assertDiscoveryErrorIsNotLeaked(running.stderr());
    await stopChild(running.child);
    running = undefined;

    // A successful catalog response that lacks this model's field also selects 273,000.
    modelsStatus = 200;
    modelsPayload = { data: [{ id: model, max_output_tokens: 393_216 }] };
    requests.length = 0;
    running = await startChild(join(dir, "missing-field.sqlite"), token, env);
    await runExpecting(running.origin, token, `@统筹 ${"中".repeat(40_000)}`, "completed");
    assert.deepEqual(requests, ["GET /models", "POST /chat/completions"]);
    await stopChild(running.child);
    running = undefined;

    // A valid catalog without OPENAI_MODEL is also a metadata miss, so it uses 273,000.
    modelsPayload = { data: [{ id: "another-model", context_window: 1_048_576 }] };
    requests.length = 0;
    running = await startChild(join(dir, "model-missing.sqlite"), token, env);
    await runExpecting(running.origin, token, `@统筹 ${"中".repeat(40_000)}`, "completed");
    assert.deepEqual(requests, ["GET /models", "POST /chat/completions"]);
    await stopChild(running.child);
    running = undefined;

    assert.deepEqual(
      caps,
      [32_768, 32_768, 4_096, 32_768, 4_096],
      "discovered max_output_tokens caps at 32,768 while missing metadata stays at 4,096",
    );
    model = "any-reasoning-model";
    const variants = [
      { label: "model-default", metadata: { context_window: 128_000 }, expected: 4_096 },
      {
        label: "model-explicit-max",
        metadata: { context_window: 128_000 },
        explicitMaxTokens: "32768",
        expected: 32_768,
      },
      { label: "model-capped", metadata: { max_output_tokens: 12_345 }, expected: 12_345 },
      {
        label: "model-malformed",
        metadata: { context_window: 128_000, max_output_tokens: 12.5 },
        expected: 4_096,
      },
      {
        label: "model-explicit",
        metadata: { context_window: 128, max_output_tokens: 2_500 },
        explicitWindow: "128000",
        expected: 2_500,
      },
      {
        label: "model-context-clamp",
        metadata: { context_window: 12_000, max_output_tokens: 393_216 },
        text: `@统筹 ${"中".repeat(1_000)}`,
        expected: (cap) => assert(cap > 1 && cap <= 10_750, `remaining-context cap: ${cap}`),
      },
      {
        label: "model-reserve",
        metadata: { context_window: 4_096, max_output_tokens: 1 },
        failure: "context_overflow",
      },
    ];
    for (const {
      label,
      metadata,
      explicitWindow,
      explicitMaxTokens,
      text,
      expected,
      failure,
    } of variants) {
      modelsPayload = {
        data: [
          { id: "not-the-model", max_output_tokens: 1 },
          { id: model, ...metadata },
        ],
      };
      requests.length = 0;
      caps.length = 0;
      running = await startChild(join(dir, `${label}.sqlite`), token, {
        ...env,
        OPENAI_MODEL: model,
        OPENAI_CONTEXT_WINDOW: explicitWindow,
        OPENAI_MAX_TOKENS: explicitMaxTokens,
      });
      await runExpecting(running.origin, token, text ?? "@统筹 你好", failure ?? "completed");
      assert.deepEqual(
        requests,
        failure ? ["GET /models"] : ["GET /models", "POST /chat/completions"],
        label,
      );
      if (typeof expected === "function") expected(caps[0]);
      else assert.deepEqual(caps, failure ? [] : [expected], label);
      await stopChild(running.child);
      running = undefined;
    }
    console.log(
      "model-context-discovery: explicit override and 4,096 reserve; lazy cached context and 273,000 fallback; unified 32,768 default, metadata and context clamps verified on the wire",
    );
  } finally {
    try {
      if (running) await stopChild(running.child);
      await closeServer(upstream);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function assertDiscoveryErrorIsNotLeaked(stderr) {
  assert(!stderr.includes("metadata-key-canary"));
  assert(!stderr.includes("upstream-body-canary"));
}

async function runExpecting(origin, token, text, expected) {
  const request = (path, init) =>
    fetch(`${origin}${path}`, {
      signal: AbortSignal.timeout(12_000),
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...init?.headers },
    });
  const { groups } = await expectT2Json(await request("/api/v1/workspace"), 200);
  const thread = `/api/v1/threads/${encodeURIComponent(groups[0].id)}`;
  const before = await expectT2Json(await request(thread), 200);
  const { run } = await expectT2Json(
    await request(`${thread}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ submissionId: randomUUID(), text }),
    }),
    202,
  );
  const feed = await request(`${thread}/events`, {
    headers: { "Last-Event-ID": `${before.eventEpoch}:${before.eventCursor}` },
  });
  assert.equal(feed.status, 200);
  for await (const { event, data } of readEvents(feed.body)) {
    if (event !== "run.failed" && event !== "run.completed") continue;
    if (expected === "completed") {
      assert.equal(
        event,
        "run.completed",
        `the chosen window must allow this input through preflight: ${data}`,
      );
      assert.equal(JSON.parse(data).run.id, run.id);
      return;
    }
    assert.equal(event, "run.failed");
    const terminal = JSON.parse(data);
    assert.equal(terminal.id, run.id);
    assert.equal(terminal.reason, expected);
    return;
  }
  assert.fail("missing terminal event");
}
