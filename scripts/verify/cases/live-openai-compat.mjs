import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createService } from "../../../dist/transport/service.js";
import { sseText, startOpenAiFixture } from "../openai-fixture.mjs";

export default async function verifyLiveOpenAiCompat() {
  const token = `compat-${randomUUID()}`;
  let discoveries = 0;
  const fixture = await startOpenAiFixture(async ({ req, res }) => {
    if (req.method === "GET" && req.url === "/models") {
      discoveries += 1;
    }
    await sseText(res, "真 TCP 往返冒烟通过 🚀。");
  });
  const service = createService({
    dbPath: ":memory:",
    accessToken: token,
    env: {
      ...fixture.env,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    },
  });
  try {
    const sendRes = await service.app.request("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ submissionId: randomUUID(), text: "ping" }),
    });
    assert.equal(sendRes.status, 200);
    let settled = false;
    for (let i = 0; i < 60; i += 1) {
      const snapRes = await service.app.request("/api/v1/desk/sessions/secretary", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const snap = await snapRes.json();
      if (
        snap.messages?.some(
          (m) => m.author === "assistant" && m.text.includes("真 TCP 往返冒烟通过 🚀。"),
        )
      ) {
        settled = true;
        break;
      }
      await delay(25);
    }
    assert.equal(settled, true);
    assert.equal(discoveries, 0);
  } finally {
    service.close();
    await fixture.close();
  }
}
