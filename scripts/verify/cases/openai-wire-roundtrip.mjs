import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { createService } from "../../../dist/server/http/service.js";
import { sseText, sseToolCalls, startOpenAiFixture } from "../openai-fixture.mjs";

export default async function verifyOpenAiWireRoundtrip() {
  const token = `compat-${randomUUID()}`;
  let discoveries = 0;
  let toolTurns = 0;

  const fixture = await startOpenAiFixture(async ({ req, res, body, model }) => {
    if (req.method === "GET" && req.url === "/models") {
      discoveries += 1;
    }
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const hasToolResult = msgs.at(-1)?.role === "tool";
    if (!hasToolResult) {
      toolTurns += 1;
      await sseToolCalls(res, [{ name: "list_topics", arguments: {} }], { model });
      return;
    }
    await sseText(res, "真 TCP 工具闭环冒烟通过 🚀。", { model });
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
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    const topicRes = await fetch(`${origin}/api/v1/desk/topics`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "TCP 往返冒烟项目", autoDispatch: false }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(topicRes.status, 201);

    const sendRes = await fetch(`${origin}/api/v1/desk/sessions/secretary/messages`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ submissionId: randomUUID(), text: "盘点当前项目" }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(sendRes.status, 200);

    let settled = false;
    for (let i = 0; i < 80; i += 1) {
      const snapRes = await fetch(`${origin}/api/v1/desk/sessions/secretary`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      });
      const snap = await snapRes.json();
      if (
        snap.messages?.some(
          (m) => m.author === "assistant" && m.text.includes("真 TCP 工具闭环冒烟通过 🚀。"),
        )
      ) {
        settled = true;
        break;
      }
      await delay(25);
    }
    assert.equal(settled, true);
    assert.equal(toolTurns, 1);
    assert.equal(discoveries, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    service.close();
    await fixture.close();
  }
}
