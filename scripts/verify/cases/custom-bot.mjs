import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createService } from "../../../dist/transport/service.js";
import { expectT2Json } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

export default async function verifyCustomBot() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-custom-bot-"));
  const token = "custom-bot-fixture";
  let service;
  let server;
  const stream = new AbortController();
  try {
    service = createService({
      dbPath: join(dir, "db.sqlite"),
      accessToken: token,
      relay: await createRelay(),
    });
    server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const request = (path, { method = "GET", body, signal = AbortSignal.timeout(8_000) } = {}) =>
      fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });

    const { groups } = await expectT2Json(await request("/workspace"), 200);
    const preset = groups.find(({ name }) => name === "简报团队");
    assert(preset, "expected seeded 简报团队");
    const botInput = { name: "面试官", color: "purple", instructions: "先问一个问题。" };
    const bot = await expectT2Json(await request("/bots", { method: "POST", body: botInput }), 201);
    assert(bot.id);
    assert.deepEqual(bot, {
      id: bot.id,
      roleSummary: "",
      allowedTools: ["write_page", "write_memory", "handoff_to_bot"],
      ...botInput,
    });

    const botIds = [...preset.botIds, bot.id];
    const group = await expectT2Json(
      await request(`/groups/${preset.id}`, { method: "PATCH", body: { botIds } }),
      200,
    );
    assert.deepEqual(group, { ...preset, botIds });
    const workspace = await expectT2Json(await request("/workspace"), 200);
    assert.deepEqual(
      workspace.bots.find(({ id }) => id === bot.id),
      bot,
    );
    assert.deepEqual(
      workspace.groups.find(({ id }) => id === preset.id),
      group,
      "the patched member list is persisted in the workspace",
    );

    const thread = `/threads/${preset.id}`;
    const { run } = await expectT2Json(
      await request(`${thread}/runs`, {
        method: "POST",
        body: { submissionId: "interview", text: "@面试官 你好" },
      }),
      202,
    );
    const feed = await request(`${thread}/events`, {
      signal: AbortSignal.any([stream.signal, AbortSignal.timeout(8_000)]),
    });
    assert.equal(feed.status, 200);
    let terminal;
    for await (const { event, data } of readEvents(feed.body)) {
      if (event === "run.completed" || event === "run.failed") {
        terminal = { event, data: JSON.parse(data) };
        break;
      }
    }
    assert.equal(terminal?.event, "run.completed");
    assert.equal(terminal.data.run.id, run.id);

    const snapshot = await expectT2Json(await request(thread), 200);
    assert.deepEqual(snapshot.memberIds, botIds);
    assert.deepEqual(
      snapshot.bots.find(({ id }) => id === bot.id),
      bot,
    );
    assert.deepEqual(
      snapshot.messages
        .filter(({ author }) => author === "bot")
        .map(({ botId, runId }) => [botId, runId]),
      [[bot.id, run.id]],
      "面试官 replied exactly once; neither other member replied",
    );
  } finally {
    stream.abort();
    service?.close();
    await closeServer(server);
    await rm(dir, { recursive: true, force: true });
  }
}
