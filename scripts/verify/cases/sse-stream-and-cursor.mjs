import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { createParser } from "eventsource-parser";
import { createService } from "../../../dist/server/http/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

export default async function verifySseStreamAndCursor() {
  const token = `sse-${randomUUID()}`;
  const service = createService({
    dbPath: ":memory:",
    accessToken: token,
    env: {
      ...TEST_LIVE_ENV,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    },
  });
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;

    const sseRes = await fetch(`${origin}/api/v1/desk/events`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /^text\/event-stream\b/);

    const bus = service.desk.events;
    let published;
    let received;
    const parser = createParser({
      onComment(comment) {
        if (comment !== "connected" || published) return;
        published = bus.publish("desk.text_delta", {
          threadId: "sse-smoke-worker",
          runId: "run-smoke-1",
          role: "coworker",
          delta: "SSE_PUSH_FRAME_OK",
        });
      },
      onEvent(frame) {
        if (frame.event === "desk.text_delta") received = frame;
      },
    });
    for await (const chunk of sseRes.body.pipeThrough(new TextDecoderStream())) {
      parser.feed(chunk);
      if (received) break;
    }
    assert(published, "SSE stream closed before handshake");
    assert(received, "SSE stream closed before frame delivery");
    assert.equal(received.id, `${bus.eventEpoch}:${published.id}`);
    assert.deepEqual(JSON.parse(received.data), published.data);

    for (let i = 1; i <= 4_100; i += 1) {
      bus.publish("desk.text_delta", {
        threadId: "worker-retention",
        runId: "run-1",
        role: "coworker",
        delta: `c-${i}`,
      });
    }
    const evictedRes = await fetch(`${origin}/api/v1/desk/events`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Last-Event-ID": received.id,
      },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(evictedRes.status, 409);
    assert.equal((await evictedRes.json()).error.code, "event_cursor_reset");
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    service.close();
  }
}
