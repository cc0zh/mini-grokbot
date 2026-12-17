import assert from "node:assert/strict";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "event-retention-test-token";

export default async function verifyEventRetention() {
  const service = createService({
    dbPath: ":memory:",
    accessToken: TOKEN,
    env: {
      ...TEST_LIVE_ENV,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    const bus = service.desk.events;
    for (let i = 1; i <= 4_100; i += 1) {
      bus.publish("desk.text_delta", {
        threadId: "worker-retention",
        runId: "run-1",
        role: "coworker",
        delta: `c-${i}`,
      });
    }
    const evictedHttp = await service.app.request("/api/v1/desk/events", {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Last-Event-ID": `${bus.eventEpoch}:1`,
      },
    });
    assert.equal(evictedHttp.status, 409);
    assert.equal((await evictedHttp.json()).error.code, "event_cursor_reset");
  } finally {
    service.close();
  }
}
