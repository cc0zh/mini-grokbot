import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { serve } from "@hono/node-server";
import { httpEndpoints, sseEvents } from "../../../dist/contracts.js";
import { PRESETS } from "../../../dist/presets.js";
import { closeServer, readEvents } from "../shared.mjs";

const serviceEntry = new URL("../../../dist/service/index.js", import.meta.url);
const relayOrder = ["chief-of-staff", "briefing-analyst"];
const marker = (sample, botId) => `[relay:${sample}:${botId}]`;

function relayScript(botId) {
  return [
    ({ messages }) => {
      const prompt = messages.at(-1)?.content;
      const text = typeof prompt === "string" ? prompt : prompt?.map((part) => part.text).join("");
      const request = text?.match(/<request>([\s\S]+)<\/request>/)?.[1];
      const sample = /样本=(\d+)/.exec(request ?? "")?.[1];
      if (!sample) throw new Error("Relay fixture has no sample number");
      const [first] = Number(sample) % 2 ? relayOrder : [...relayOrder].reverse();
      if (botId === first) {
        return fauxAssistantMessage([fauxText("已整理📌\n"), fauxText(marker(sample, botId))]);
      }
      const reference = marker(sample, first);
      const history = text.match(/<history>\n([\s\S]*)\n<\/history>/)?.[1];
      const firstName = PRESETS[0].bots.find(({ id }) => id === first)?.name;
      if (!history?.includes(`<message author="${firstName}">已整理📌\n${reference}</message>`)) {
        throw new Error(`Relay fixture cannot find the current committed ${first} reply`);
      }
      return fauxAssistantMessage([fauxText("引用上条：\n"), fauxText(reference)]);
    },
  ];
}

async function collectRelay(response, startedAt) {
  const frames = [];
  let firstTextMs;
  for await (const { id, event, data } of readEvents(response.body)) {
    if (event === "run.text_delta") firstTextMs ??= performance.now() - startedAt;
    assert.match(id, /^[1-9]\d*$/, "SSE event ID");
    assert(Object.hasOwn(sseEvents, event), `unexpected SSE event: ${event}`);
    frames.push({ id: Number(id), event, data: sseEvents[event].parse(JSON.parse(data)) });
    if (event === "run.completed" || event === "run.failed") return { frames, firstTextMs };
  }
  assert.fail("SSE ended before Run completion");
}

function assertRelay(frames, runId, order, sample, cursor) {
  const [first, second] = order;
  const reference = marker(sample, first);
  const replies = [`已整理📌\n${reference}`, `引用上条：\n${reference}`];
  const sequence = frames.map(({ event, data }) => [event, data.botId ?? null]);
  assert.deepEqual(
    sequence,
    [
      ["run.accepted", null],
      ["run.bot_started", first],
      ["run.text_delta", first],
      ["run.text_delta", first],
      ["message.committed", first],
      ["run.bot_started", second],
      ["run.text_delta", second],
      ["run.text_delta", second],
      ["message.committed", second],
      ["run.completed", null],
    ],
    `sample ${sample}: exactly 2 serial Bot replies despite repeated @`,
  );
  for (const frame of frames) {
    assert(frame.id > cursor, `sample ${sample}: SSE IDs must advance`);
    assert.equal(
      frame.data.runId ?? frame.data.run.id,
      runId,
      "all frames refer to the accepted Run",
    );
    cursor = frame.id;
  }
  const delivered = frames
    .filter(({ event }) => event === "message.committed")
    .map(({ data }) => data);
  assert.deepEqual(
    delivered.map(({ text }) => text),
    replies,
    `sample ${sample}: second reply quotes the first marker`,
  );
  for (const botId of order) {
    const streamed = frames
      .filter(({ event, data }) => event === "run.text_delta" && data.botId === botId)
      .map(({ data }) => data.text)
      .join("");
    assert.equal(
      streamed,
      delivered.find((message) => message.botId === botId).text,
      "streamed text equals committed text",
    );
  }
  return delivered;
}

async function relayClient(origin, accessToken) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const request = (path, init = {}) =>
    fetch(`${origin}${path}`, {
      signal: AbortSignal.timeout(5_000),
      ...init,
      headers: { ...headers, ...init.headers },
    });
  const { workspace, thread, submitRun, events } = httpEndpoints;
  const response = await request(workspace.path);
  assert.equal(response.status, 200, "workspace status");
  const { defaultThreadId, bots } = workspace.json[200].parse(await response.json());
  const route = (path) => path.replace(":threadId", encodeURIComponent(defaultThreadId));
  return {
    bots: new Map(bots.map(({ id, mention }) => [id, mention])),
    async snapshot() {
      const response = await request(route(thread.path));
      assert.equal(response.status, 200, "thread status");
      return thread.json[200].parse(await response.json());
    },
    submit(text) {
      return request(route(submitRun.path), {
        method: submitRun.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submissionId: randomUUID(), text }),
      });
    },
    async events(cursor, signal) {
      const response = await request(route(events.path), {
        headers: { Accept: "text/event-stream", "Last-Event-ID": String(cursor) },
        signal,
      });
      assert.equal(response.status, 200, "events status");
      assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream(?:;|$)/);
      return response;
    },
  };
}

async function measureRelay(client, before, sample) {
  const order = sample % 2 ? relayOrder : [...relayOrder].reverse();
  const [first, second] = order.map((id) => client.bots.get(id));
  const input = `请${first}，${second}\n再次 ${first}\t${second}。联系张三@example.com。样本=${sample}`;
  const stream = new AbortController();
  try {
    const signal = AbortSignal.any([stream.signal, AbortSignal.timeout(5_000)]);
    const feed = await client.events(before.eventCursor, signal);
    const startedAt = performance.now();
    const [acceptance, { frames, firstTextMs }] = await Promise.all([
      (async () => {
        const response = await client.submit(input);
        assert.equal(response.status, 202, `sample ${sample}: acceptance status`);
        const { run } = httpEndpoints.submitRun.json[202].parse(await response.json());
        return { run, acceptMs: performance.now() - startedAt };
      })(),
      collectRelay(feed, startedAt),
    ]);
    assert.deepEqual(acceptance.run.botIds, order, `sample ${sample}: first-mention order`);
    assert(Number.isFinite(firstTextMs), `sample ${sample}: missing first text delta`);
    const committed = assertRelay(frames, acceptance.run.id, order, sample, before.eventCursor);
    const after = await client.snapshot();
    assert.deepEqual(
      after.messages.filter((message) => message.runId === acceptance.run.id),
      committed,
    );
    assert.equal(after.latestRun.id, acceptance.run.id);
    assert.equal(after.latestRun.status, "completed");
    return { after, acceptMs: acceptance.acceptMs, firstTextMs };
  } finally {
    stream.abort();
  }
}

async function expectNoRun(client, before, text, code) {
  const response = await client.submit(text);
  assert.equal(response.status, 422, `expected ${code}: ${text}`);
  assert.deepEqual(httpEndpoints.submitRun.json[422].parse(await response.json()), {
    error: { code },
  });
  assert.deepEqual(
    await client.snapshot(),
    before,
    `${code}: expected zero Runs and no new SSE event`,
  );
  console.log(`A1-2 ${code}: expected 0 Runs; got 0 (HTTP 422, unchanged snapshot and SSE cursor)`);
}

export default async function verifyRelay() {
  assert(
    existsSync(serviceEntry),
    "--case relay needs the built T2 service (dist/service/index.js)",
  );
  const [{ createService }, { createRelay }] = await Promise.all([
    import(serviceEntry.href),
    import("../../../dist/runtime/relay.js"),
  ]);
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-relay-"));
  let service;
  let server;
  try {
    const accessToken = randomUUID();
    service = createService({
      dbPath: join(dir, "relay.sqlite"),
      accessToken,
      relay: createRelay({ mockScript: relayScript }),
    });
    server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const client = await relayClient(`http://127.0.0.1:${server.address().port}`, accessToken);
    let before = await client.snapshot();
    assert.equal(before.latestRun, null, "isolated thread starts without Runs");
    await expectNoRun(client, before, "只整理这些记录，联系人张三@example.com", "missing_mention");
    await expectNoRun(client, before, "@不存在", "unknown_mention");
    const receipts = [];
    const firstDeltas = [];
    const count = 20;
    for (let sample = 1; sample <= count; sample++) {
      const { after, acceptMs, firstTextMs } = await measureRelay(client, before, sample);
      receipts.push(acceptMs);
      firstDeltas.push(firstTextMs);
      before = after;
    }
    await expectNoRun(client, before, "@统筹 @不存在 @简报整理", "unknown_mention");
    const p95 = (values) => values.toSorted((a, b) => a - b)[Math.ceil(count * 0.95) - 1];
    const receiptMs = p95(receipts);
    const deltaMs = p95(firstDeltas);
    console.log(
      `A1-2 expected ${count} Runs with exactly 2 serial replies and a cross-reply marker; got ${receipts.length}/${count}`,
    );
    console.log(
      `A1-2 p95 expected acceptance <=500 ms and first SSE delta <=2000 ms; got ${receiptMs.toFixed(1)} ms and ${deltaMs.toFixed(1)} ms`,
    );
    assert.equal(receipts.length, count);
    assert.equal(firstDeltas.length, count);
    assert(receiptMs <= 500, "A1-2 acceptance p95 exceeds 500 ms");
    assert(deltaMs <= 2_000, "A1-2 first SSE delta p95 exceeds 2,000 ms");
  } finally {
    service?.close();
    await closeServer(server);
    await rm(dir, { recursive: true, force: true });
  }
}
