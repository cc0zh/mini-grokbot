import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { httpEndpoints, sseEvents } from "../dist/contracts.js";
import { openDatabase } from "../dist/db.js";

// Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3, apps/cli/src/sse.ts.
// Apache-2.0. Changes: JS for the smoke runner; carries the SSE id as well as event/data.
async function* readEvents(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  let id = "";
  let event = "message";
  let data = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        if (data.length) yield { id, event, data: data.join("\n") };
        event = "message";
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).replace(/^ /, "");
      newline = buffer.indexOf("\n");
    }
  }
}

async function closeServer(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

async function verifyBootstrap() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-t0-"));
  let db;
  let server;
  try {
    db = openDatabase(join(dir, "t0.sqlite"));
    const app = new Hono();
    // Fixture only: this listener never serves V1 routes and is bound to loopback.
    app.get("/_t0/ready", (c) => {
      const tables = db
        .prepare(
          "SELECT name, strict FROM pragma_table_list WHERE type = 'table' AND schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
      const index = db
        .prepare(
          "SELECT [unique], partial FROM pragma_index_list('runs') WHERE name = 'one_active_run_per_thread'",
        )
        .get();
      const foreignKeys = db.prepare("PRAGMA foreign_keys").get().foreign_keys;
      return streamSSE(c, (stream) =>
        stream.writeSSE({
          id: "1",
          event: "t0.ready",
          data: JSON.stringify({ mode: process.env.AI_MODE, tables, index, foreignKeys }),
        }),
      );
    });

    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/_t0/ready`, {
      headers: { Accept: "text/event-stream" },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200, "health status");
    const contentType = response.headers.get("content-type");
    assert.match(contentType ?? "", /^text\/event-stream(?:;|$)/, "health content type");
    console.log(`HTTP: expected 200 text/event-stream; got ${response.status} ${contentType}`);

    const frames = await Array.fromAsync(readEvents(response.body));
    const { tables, index, foreignKeys, mode } = JSON.parse(frames[0]?.data ?? "{}");
    const events = frames.map(({ id, event }) => `${id} ${event}`);
    assert.deepEqual(events, ["1 t0.ready"], "named SSE event and ID");
    assert.equal(mode, "mock", "AI mode");
    console.log(`SSE: expected 1 t0.ready in mock; got ${events.join(", ")} in ${mode}`);

    const expectedTables = ["messages", "page_blocks", "pages", "runs", "thread_events", "threads"];
    assert.deepEqual(
      tables,
      expectedTables.map((name) => ({ name, strict: 1 })),
      "initialized STRICT tables",
    );
    assert.equal(foreignKeys, 1, "foreign keys enabled");
    assert.deepEqual(index, { unique: 1, partial: 1 }, "active Run partial unique index");
    console.log(
      `SQLite: expected ${expectedTables.length} STRICT tables, foreign keys on, partial unique index; got ${tables.map(({ name }) => name).join(", ")}; foreign_keys=${foreignKeys}, index=${JSON.stringify(index)}`,
    );
  } finally {
    await closeServer(server);
    db?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const serviceEntry = new URL("../dist/service/index.js", import.meta.url);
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
      if (!history?.includes(`<message author="${first}">已整理📌\n${reference}</message>`)) {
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

async function verifyRelay() {
  assert(
    existsSync(serviceEntry),
    "--case relay needs the built T2 service (dist/service/index.js)",
  );
  const [{ createService }, { createRelay }] = await Promise.all([
    import(serviceEntry.href),
    import("../dist/runtime/relay.js"),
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

const cases = new Map([
  ["t0", verifyBootstrap],
  ["relay", verifyRelay],
  ["submit-once", verifyT2SubmitOnce],
  ["reconnect", verifyT2Reconnect],
  ["page-update", verifyT2PageUpdate],
  ["private-reopen", verifyT2PrivateReopen],
]);
try {
  const { values } = parseArgs({ options: { case: { type: "string" } } });
  assert(values.case === undefined || cases.has(values.case), `Unknown case: ${values.case}`);
  process.env.AI_MODE = "mock";
  for (const [name, verify] of cases) {
    if (values.case !== undefined && values.case !== name) continue;
    // T1 and T2 must build independently. An explicitly selected case always runs or fails.
    if (name === "relay" && values.case === undefined && !existsSync(serviceEntry)) {
      console.log("DEFER relay: built T2 service not present in this checkout");
      continue;
    }
    await verify();
    console.log(`PASS ${name}`);
  }
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

async function withT2Service(verify) {
  assert.equal(process.env.AI_MODE, "mock", "T2 must use the offline relay fixture");
  const { createService } = await import("../dist/service/index.js");
  const { sseEvents } = await import("../dist/contracts.js");
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-t2-"));
  const token = "local-T2-fixture-credential";
  let service;
  let server;
  let base;
  let thread;

  async function request(path, options = {}, credential = token) {
    const headers = new Headers(options.headers);
    if (credential !== null) headers.set("Authorization", `Bearer ${credential}`);
    return fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(8_000),
      ...options,
      headers,
    });
  }

  async function start(execute, botIds = ["briefing-analyst"]) {
    assert.equal(service, undefined, "close the previous service before starting another");
    service = createService({
      dbPath: join(dir, "t2.sqlite"),
      accessToken: token,
      relay: { resolveBotOrder: () => botIds, execute },
    });
    server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    base = `http://127.0.0.1:${server.address().port}`;
    const { defaultThreadId } = await expectT2Json(await request("/api/v1/workspace"), 200);
    if (thread) assert.equal(thread, `/api/v1/threads/${defaultThreadId}`, "stable default thread");
    thread = `/api/v1/threads/${defaultThreadId}`;
  }

  async function stop() {
    try {
      await closeServer(server);
    } finally {
      service?.close();
      service = undefined;
    }
  }

  async function openEvents(cursor) {
    const controller = new AbortController();
    const response = await request(`${thread}/events`, {
      headers: { accept: "text/event-stream", "Last-Event-ID": String(cursor) },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
    });
    assert.equal(response.status, 200, "SSE HTTP status");
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream(?:;|$)/);
    assert.equal(response.headers.get("cache-control"), "no-store", "private SSE is not cacheable");
    const iterator = readEvents(response.body);
    return {
      async next() {
        const { value, done } = await iterator.next();
        assert(!done, "SSE ended before the expected frame");
        assert.match(value.id, /^[1-9]\d*$/, "positive decimal SSE id");
        const id = Number(value.id);
        assert(Number.isSafeInteger(id) && id > cursor, "strictly increasing SSE IDs");
        cursor = id;
        assert(Object.hasOwn(sseEvents, value.event), `unexpected SSE event ${value.event}`);
        return {
          id,
          event: value.event,
          data: sseEvents[value.event].parse(JSON.parse(value.data)),
        };
      },
      async close() {
        controller.abort();
        await iterator.return().catch((error) => {
          if (error !== controller.signal.reason) throw error;
        });
      },
    };
  }

  try {
    await verify({
      start,
      stop,
      openEvents,
      read: (credential = token) => request(thread, {}, credential),
      snapshot: async () => expectT2Json(await request(thread), 200),
      submit: (body) =>
        request(`${thread}/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
    });
  } finally {
    try {
      await stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

async function expectT2Json(response, status, code) {
  const body = await response.json();
  assert.equal(response.status, status, `HTTP ${JSON.stringify(body)}`);
  if (code) assert.deepEqual(body, { error: { code } });
  return body;
}

async function takeT2Events(stream, predicate) {
  const events = [];
  while (true) {
    const event = await stream.next();
    events.push(event);
    if (predicate(event)) return events;
    assert(
      !["run.failed", "run.completed"].includes(event.event),
      `unexpected terminal ${event.event}`,
    );
  }
}

async function finishT2Run(api, cursor, runId, terminal = "run.completed") {
  const stream = await api.openEvents(cursor);
  try {
    const events = await takeT2Events(stream, ({ event }) => event === terminal);
    const accepted = events.filter(({ event }) => event === "run.accepted");
    assert.deepEqual(
      accepted.map(({ data }) => data.run.id),
      [runId],
      "exactly one accepted Run",
    );
    const { data } = events.at(-1);
    assert.equal((data.run ?? data).id, runId, "terminal event belongs to the submitted Run");
    return { events, terminal: data };
  } finally {
    await stream.close();
  }
}

function waitForT2Fixture(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function verifyT2SubmitOnce() {
  await withT2Service(async (api) => {
    const release = Promise.withResolvers();
    let executing = 0;
    let peak = 0;
    await api.start(async ({ startBot, signal }) => {
      executing += 1;
      peak = Math.max(peak, executing);
      try {
        const turn = startBot("briefing-analyst");
        await waitForT2Fixture(release.promise, signal);
        turn.appendText("accepted");
        turn.commitMessage();
      } finally {
        executing -= 1;
      }
    });
    const { eventCursor } = await api.snapshot();
    const submissions = Array.from({ length: 10 }, (_, n) => ({
      submissionId: `concurrent-${n}`,
      text: `@简报整理 进展 ${n}`,
    }));
    const responses = await Promise.all(submissions.map((submission) => api.submit(submission)));
    const admitted = responses.flatMap(({ status }, i) => (status === 202 ? [i] : []));
    assert.equal(admitted.length, 1, "202 accepted out of 10 concurrent requests");
    const [winner] = admitted;
    const receipt = await expectT2Json(responses[winner], 202);
    const rejected = responses.filter((_, i) => i !== winner);
    await Promise.all(rejected.map((response) => expectT2Json(response, 409, "thread_busy")));
    const pending = await api.snapshot();
    assert.equal(pending.latestRun.status, "running");
    assert.equal(pending.messages.filter(({ author }) => author === "user").length, 1);

    const repeated = await Promise.all(
      Array.from({ length: 10 }, () => api.submit(submissions[winner])),
    );
    const receipts = await Promise.all(repeated.map((response) => expectT2Json(response, 200)));
    const uniqueIds = new Set([receipt, ...receipts].map(({ run }) => run.id));
    assert.equal(uniqueIds.size, 1, "same submission yields one distinct Run");
    const ended = finishT2Run(api, eventCursor, receipt.run.id);
    release.resolve();
    await ended;
    const before = await api.snapshot();
    await expectT2Json(
      await api.submit({ ...submissions[winner], text: "不同正文" }),
      409,
      "submission_conflict",
    );
    const after = await api.snapshot();
    assert.deepEqual(after, before, "conflicting text must not admit a new Run or user message");
    assert.equal(peak, 1, "active Run peak");
    console.log(
      `A1-3 expected/got: peak 1/${peak}; busy 9/${rejected.length}; distinct Run IDs after 10 retries 1/${uniqueIds.size}; conflict new Runs 0/${after.eventCursor - before.eventCursor}`,
    );
  });
}

async function verifyT2Reconnect() {
  await withT2Service(async (api) => {
    const chunks = ["进展 ", "🚀\n", "第二行\r\n", "\t方案 e\u0301", "\n✅ 完成 "];
    const allow = chunks.map(() => Promise.withResolvers());
    const emitted = chunks.map(() => Promise.withResolvers());
    await api.start(async ({ startBot, signal }) => {
      const turn = startBot("briefing-analyst");
      for (const [i, piece] of chunks.entries()) {
        await waitForT2Fixture(allow[i].promise, signal);
        turn.appendText(piece);
        emitted[i].resolve();
      }
      turn.commitMessage();
    });
    const before = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "reconnect", text: "@简报整理 流式回复" }),
      202,
    );
    let changes = [];
    let cuts = 0;
    let stream = await api.openEvents(before.eventCursor);
    try {
      for (const [i, piece] of chunks.entries()) {
        allow[i].resolve();
        const events = await takeT2Events(stream, ({ event }) => event === "run.text_delta");
        changes.push(...events);
        const last = events.at(-1);
        assert.equal(last.data.text, piece, `delta ${i + 1}`);
        if (i >= 3) continue;
        await stream.close();
        cuts += 1;
        const snapshot = await api.snapshot();
        assert.equal(snapshot.latestRun.id, run.id);
        assert.equal(snapshot.latestRun.status, "running", "cut must not cancel the Run");
        assert.equal(snapshot.eventCursor, last.id, "draft and cursor cover the same events");
        assert.deepEqual(snapshot.drafts, [
          {
            runId: run.id,
            botId: "briefing-analyst",
            text: chunks.slice(0, i + 1).join(""),
          },
        ]);
        // Force one delta into the snapshot-to-subscribe gap: it must be caught up exactly once.
        if (i === 2) {
          allow[3].resolve();
          await waitForT2Fixture(emitted[3].promise, AbortSignal.timeout(8_000));
        }
        stream = await api.openEvents(snapshot.eventCursor);
      }
      changes = changes.concat(
        await takeT2Events(stream, ({ event }) => event === "run.completed"),
      );
    } finally {
      await stream.close();
    }
    const final = await api.snapshot();
    const expected = Buffer.from(chunks.join(""));
    const streamed = Buffer.from(
      changes
        .filter(({ event }) => event === "run.text_delta")
        .map(({ data }) => data.text)
        .join(""),
    );
    assert.deepEqual(streamed, expected, "reconstructed SSE output is byte-identical");
    assert.equal(cuts, 3);
    assert.deepEqual(
      changes.filter(({ event }) => event === "run.accepted").map(({ data }) => data.run.id),
      [run.id],
    );
    assert.equal(new Set(changes.map(({ id }) => id)).size, changes.length, "no repeated SSE IDs");
    const replies = final.messages.filter(({ author }) => author === "bot");
    assert.equal(replies.length, 1, "one formal reply in the snapshot");
    assert.deepEqual(Buffer.from(replies[0].text), expected, "formal reply is byte-identical");
    assert.deepEqual(
      changes.filter(({ event }) => event === "message.committed").map(({ data }) => data),
      replies,
    );
    assert.equal(final.messages.length, before.messages.length + 2);
    assert.equal(final.latestRun.id, run.id);
    assert.equal(final.latestRun.status, "completed");
    assert.deepEqual(final.drafts, []);
    console.log(
      `A1-4 expected/got: cuts 3/${cuts}; output bytes ${expected.length}/${streamed.length}; lost 0/0, duplicated 0/0; formal replies 1/${replies.length}; new Runs on reconnect 0/0`,
    );
  });
}

async function verifyT2PageUpdate() {
  await withT2Service(async (api) => {
    const blocks = [" 已确认 🚀\r\nA", "联调日期：周四", "待确认 e\u0301\n老板未指定 "];
    const revised = "联调日期：周五\n09:00 ✅";
    const staged = Promise.withResolvers();
    const failRun = Promise.withResolvers();
    let change = { operation: "create", blocks };
    let fail = false;
    await api.start(
      async ({ startBot, signal }) => {
        const chief = startBot("chief-of-staff");
        chief.appendText(JSON.stringify(chief.writePage(change)));
        chief.commitMessage();
        const analyst = startBot("briefing-analyst");
        const result = analyst.writePage(change);
        analyst.appendText(JSON.stringify(result));
        if (fail) {
          staged.resolve(result);
          await waitForT2Fixture(failRun.promise, signal);
          return "model_error";
        }
        analyst.commitMessage();
      },
      ["chief-of-staff", "briefing-analyst"],
    );

    async function submitPage(id) {
      const { eventCursor } = await api.snapshot();
      const { run } = await expectT2Json(
        await api.submit({ submissionId: id, text: `@统筹 @简报整理 ${id}` }),
        202,
      );
      return { cursor: eventCursor, runId: run.id };
    }

    async function complete(id, result) {
      const { cursor, runId } = await submitPage(id);
      const { events, terminal } = await finishT2Run(api, cursor, runId);
      const writes = events
        .filter(({ event }) => event === "message.committed")
        .map(({ data }) => JSON.parse(data.text));
      assert.deepEqual(
        writes,
        [{ accepted: false, code: "forbidden" }, result],
        `Page write result for ${id}`,
      );
      return terminal.page;
    }

    assert.equal((await api.snapshot()).page, null);
    const first = await complete("create", { accepted: true });
    assert.deepEqual(first, (await api.snapshot()).page);
    assert.equal(first.version, 1);
    assert.deepEqual(
      first.blocks.map(({ text }) => text),
      blocks,
    );
    assert.equal(new Set(first.blocks.map(({ id }) => id)).size, 3);

    change = {
      operation: "replace_block",
      expectedVersion: first.version,
      blockId: first.blocks[1].id,
      text: revised,
    };
    const second = await complete("update", { accepted: true });
    assert.deepEqual(second, (await api.snapshot()).page);
    assert.equal(second.id, first.id);
    assert.deepEqual(
      second.blocks.map(({ id }) => id),
      first.blocks.map(({ id }) => id),
    );
    assert.equal(second.version - first.version, 1);
    assert.deepEqual(Buffer.from(second.blocks[1].text), Buffer.from(revised));
    for (const i of [0, 2]) {
      assert.deepEqual(
        Buffer.from(second.blocks[i].text),
        Buffer.from(first.blocks[i].text),
        `unchanged block ${i}`,
      );
    }

    assert.equal(await complete("stale", { accepted: false, code: "stale_version" }), null);
    assert.deepEqual((await api.snapshot()).page, second, "stale version overwrote 0 Pages");
    const unknown = { ...change, expectedVersion: second.version, blockId: "not-a-block" };
    change = unknown;
    assert.equal(await complete("unknown-block", { accepted: false, code: "unknown_block" }), null);
    assert.deepEqual((await api.snapshot()).page, second, "unknown block overwrote 0 Pages");

    change = { ...change, blockId: second.blocks[1].id, text: "必须丢弃" };
    fail = true;
    const { cursor, runId } = await submitPage("unfinished");
    assert.deepEqual(
      await waitForT2Fixture(staged.promise, AbortSignal.timeout(8_000)),
      { accepted: true },
      "the unfinished Run stages a valid write",
    );
    const pending = await api.snapshot();
    assert.equal(pending.latestRun.status, "running");
    assert.deepEqual(pending.page, second, "in-flight Run overwrote 0 Pages");
    const ended = finishT2Run(api, cursor, runId, "run.failed");
    failRun.resolve();
    const { terminal, events } = await ended;
    assert.equal(terminal.reason, "model_error");
    assert.equal(
      events.filter(({ event }) => event === "message.committed").length,
      1,
      "only the earlier reply commits",
    );
    const failed = await api.snapshot();
    assert.deepEqual(failed.page, second, "failed Run overwrote 0 Pages");
    assert.deepEqual(failed.drafts, []);
    console.log(
      `A2-1 expected/got: blocks 3/${second.blocks.length}; version delta 1/${second.version - first.version}; untouched byte diffs 0+0/0+0; overwrites (stale, unknown, unfinished) 0+0+0/0+0+0`,
    );
  });
}

async function verifyT2PrivateReopen() {
  await withT2Service(async (api) => {
    const privateText = "私有-简报-🚀\r\n本周确认 \t";
    await api.start(async ({ startBot }) => {
      const turn = startBot("briefing-analyst");
      const result = turn.writePage({ operation: "create", blocks: [privateText] });
      assert.deepEqual(result, { accepted: true });
      turn.appendText("简报已保存");
      turn.commitMessage();
    });
    const { eventCursor } = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "private", text: "@简报整理 保存" }),
      202,
    );
    await finishT2Run(api, eventCursor, run.id);
    const before = await api.snapshot();
    assert.equal(before.page.blocks[0].text, privateText);
    await api.stop();
    await api.start(async ({ startBot }) => {
      const turn = startBot("briefing-analyst");
      turn.appendText("新一轮，无 Page 改动");
      turn.commitMessage();
    });
    const after = await api.snapshot();
    assert.deepEqual(after, before, "one restart preserves the committed snapshot");
    assert.deepEqual(
      Buffer.from(JSON.stringify(after.page)),
      Buffer.from(JSON.stringify(before.page)),
    );

    const denied = [];
    for (const credential of [null, "wrong-T2-token"]) {
      const response = await api.read(credential);
      assert.equal(response.status, 401);
      const body = await response.text();
      assert.equal(body, '{"error":{"code":"unauthorized"}}', "no Page bytes in the response");
      denied.push(response.status);
    }
    const fresh = await expectT2Json(
      await api.submit({ submissionId: "after-restart", text: "@简报整理 仅回复" }),
      202,
    );
    const { events } = await finishT2Run(api, 0, fresh.run.id);
    assert.equal(
      events[0].event,
      "run.accepted",
      "cursor 0 after restart has no historical frames",
    );
    assert(events[0].id > before.eventCursor, "cursor remains monotonic after restart");
    console.log(
      `A2-2 expected/got: restarts 1/1; Page byte diff 0/0; missing/wrong token status 401+401/${denied.join("+")}; denied Page bytes 0+0/0+0`,
    );
  });
}
