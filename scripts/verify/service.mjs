import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { eventEpoch } from "../../dist/orchestration/events.js";
import { closeServer, readEvents } from "./shared.mjs";

export async function withT2Service(verify, { freshConnections = false } = {}) {
  assert.equal(process.env.AI_MODE, "mock", "T2 must use the offline relay fixture");
  const { createService } = await import("../../dist/transport/service.js");
  const { sseEvents } = await import("../../dist/contracts/index.js");
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-t2-"));
  const dbPath = join(dir, "t2.sqlite");
  const token = "local-T2-fixture-credential";
  let service;
  let server;
  let base;
  let thread;

  async function request(path, options = {}, credential = token) {
    const headers = new Headers(options.headers);
    // A paused test clock must not stall undici waiting to reuse an idle HTTP connection.
    if (freshConnections) headers.set("Connection", "close");
    if (credential !== null) headers.set("Authorization", `Bearer ${credential}`);
    return fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(8_000),
      ...options,
      headers,
    });
  }

  function start(execute, botIds = ["briefing-analyst"]) {
    return startRelay({ resolveBotOrder: () => botIds, execute });
  }

  async function startRelay(relay) {
    assert.equal(service, undefined, "close the previous service before starting another");
    service = createService({
      dbPath,
      accessToken: token,
      relay,
    });
    server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    base = `http://127.0.0.1:${server.address().port}`;
    const { groups } = await expectT2Json(await request("/api/v1/workspace"), 200);
    const nextThread = `/api/v1/threads/${encodeURIComponent(groups[0].id)}`;
    if (thread) assert.equal(thread, nextThread, "stable default thread");
    thread = nextThread;
  }

  async function stop() {
    try {
      await closeServer(server);
    } finally {
      service?.close();
      service = undefined;
    }
  }

  async function openEvents(cursor, observeLine) {
    const controller = new AbortController();
    const response = await request(`${thread}/events`, {
      headers: { accept: "text/event-stream", "Last-Event-ID": `${eventEpoch}:${cursor}` },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
    });
    assert.equal(response.status, 200, "SSE HTTP status");
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream(?:;|$)/);
    assert.equal(response.headers.get("cache-control"), "no-store", "private SSE is not cacheable");
    // Drain the SSE body eagerly so undici/Hono never stalls or drops an unread stream
    // while concurrent HTTP requests and multi-hop Runs emit frames before next() is called.
    const queue = [];
    const waiters = [];
    let ended = false;
    let streamError;
    let markConnected;
    const connected = new Promise((resolve) => {
      markConnected = resolve;
    });
    const notify = () => {
      while (waiters.length > 0 && (queue.length > 0 || ended || streamError)) {
        const waiter = waiters.shift();
        if (queue.length > 0) waiter.resolve({ value: queue.shift(), done: false });
        else if (streamError) waiter.reject(streamError);
        else waiter.resolve({ value: undefined, done: true });
      }
    };
    const pump = (async () => {
      try {
        for await (const frame of readEvents(response.body, (line) => {
          if (line === ": connected") markConnected();
          observeLine?.(line);
        })) {
          queue.push(frame);
          notify();
        }
        ended = true;
      } catch (error) {
        if (controller.signal.aborted && error === controller.signal.reason) ended = true;
        else streamError = error;
      } finally {
        markConnected();
        notify();
      }
    })();
    await connected;
    return {
      async next() {
        const { value, done } = await new Promise((resolve, reject) => {
          if (queue.length > 0) resolve({ value: queue.shift(), done: false });
          else if (streamError) reject(streamError);
          else if (ended) resolve({ value: undefined, done: true });
          else waiters.push({ resolve, reject });
        });
        assert(!done, "SSE ended before the expected frame");
        const [epoch, sequence] = value.id.split(":");
        assert.equal(epoch, eventEpoch, "SSE event epoch");
        assert.match(sequence, /^[1-9]\d*$/, "positive decimal event sequence");
        const id = Number(sequence);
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
        await pump;
      },
    };
  }

  try {
    await verify({
      dbPath,
      start,
      startRelay,
      stop,
      openEvents,
      request,
      read: (credential = token) => request(thread, {}, credential),
      cancel: (runId, path = thread, credential = token) =>
        request(`${path}/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }, credential),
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

export async function expectT2Json(response, status, code) {
  const body = await response.json();
  assert.equal(response.status, status, `HTTP ${JSON.stringify(body)}`);
  if (code) assert.deepEqual(body, { error: { code } });
  return body;
}

export async function takeT2Events(stream, predicate) {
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

export async function finishT2Run(api, cursor, runId, terminal = "run.completed") {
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

export function waitForT2Fixture(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
