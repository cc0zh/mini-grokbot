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

const model = "fixture-context-model";
const key = "metadata-key-canary";

export default async function verifyModelContextDiscovery() {
  let payload;
  let status = 200;
  const requests = [];
  const upstream = createServer((req, res) => {
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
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
    const dbPath = join(dir, "context.sqlite");

    payload = {
      object: "list",
      data: [
        { id: "another-model", context_window: 128_000 },
        { id: model, context_window: 128, max_output_tokens: 16 },
      ],
    };
    for (const override of [{}, { OPENAI_CONTEXT_WINDOW: "999999" }]) {
      running = await startChild(dbPath, token, { ...env, ...override });
      await assertOverflow(running.origin, token);
      assertDiscoveryOnly(requests);
      await stopChild(running.child);
      running = undefined;
    }

    const missing = { data: [{ id: "another-model", context_window: 128_000 }, { id: model }] };
    for (const metadata of [
      missing,
      { data: [{ id: model, context_window: "broken-context-canary" }] },
      {
        data: [
          { id: model, context_window: 128 },
          { id: model, context_window: 128_000 },
        ],
      },
    ]) {
      payload = metadata;
      await assertMissingWindow(startChild(dbPath, token, env));
      assertDiscoveryOnly(requests);
    }

    status = 404;
    payload = { error: "upstream-body-canary" };
    await assertMissingWindow(startChild(dbPath, token, env));
    assertDiscoveryOnly(requests);

    running = await startChild(dbPath, token, { ...env, OPENAI_CONTEXT_WINDOW: " 00128 " });
    await assertOverflow(running.origin, token);
    assertDiscoveryOnly(requests);
    console.log("model-context-discovery: metadata wins; missing or invalid metadata fails closed");
  } finally {
    try {
      if (running) await stopChild(running.child);
      await closeServer(upstream);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function assertDiscoveryOnly(requests) {
  assert.deepEqual(requests.splice(0), [
    { method: "GET", path: "/proxy/v1/models", authorization: `Bearer ${key}` },
  ]);
}

async function assertMissingWindow(started) {
  await assert.rejects(
    started.then(async ({ child }) => {
      await stopChild(child);
    }),
    (error) => {
      assert(Number.isInteger(error.code) && error.code !== 0, "must fail before ready");
      assert.match(error.stderr, /OPENAI_CONTEXT_WINDOW/);
      assert(!error.stderr.includes("-canary"), "must not expose credentials or upstream body");
      return true;
    },
    "live without a usable context window must not listen",
  );
}

async function assertOverflow(origin, token) {
  const request = (path, init) =>
    fetch(`${origin}${path}`, {
      signal: AbortSignal.timeout(8_000),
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
      body: JSON.stringify({ submissionId: randomUUID(), text: "@统筹 常规请求。" }),
    }),
    202,
  );
  const feed = await request(`${thread}/events`, {
    headers: { "Last-Event-ID": String(before.eventCursor) },
  });
  assert.equal(feed.status, 200);
  for await (const { event, data } of readEvents(feed.body)) {
    if (event !== "run.failed" && event !== "run.completed") continue;
    assert.equal(event, "run.failed");
    const terminal = JSON.parse(data);
    assert.equal(terminal.id, run.id);
    assert.equal(terminal.reason, "context_overflow", "use the configured model's actual window");
    return;
  }
  assert.fail("missing terminal event");
}
