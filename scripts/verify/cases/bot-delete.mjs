import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { serve } from "@hono/node-server";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createService } from "../../../dist/transport/service.js";
import { expectT2Json, waitForT2Fixture } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

export default async function verifyBotDelete() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-bot-delete-"));
  const dbPath = join(dir, "db.sqlite");
  const token = "bot-delete-fixture";
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const stream = new AbortController();
  let service;
  let server;
  let db;
  try {
    const firstId = "chief-of-staff";
    let activeBotId = firstId;
    service = createService({
      dbPath,
      accessToken: token,
      relay: await createRelay({
        mockScript: (id) => [
          async () => {
            if (id === activeBotId) {
              entered.resolve();
              await gate.promise;
            }
            return fauxAssistantMessage(`已回复 ${id}`);
          },
        ],
      }),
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

    const {
      groups: [preset],
    } = await expectT2Json(await request("/workspace"), 200);
    const bot = await expectT2Json(
      await request("/bots", {
        method: "POST",
        body: { name: "发言者", color: "orange", instructions: "回复一条" },
      }),
      201,
    );
    activeBotId = bot.id;
    await expectT2Json(
      await request(`/groups/${preset.id}`, {
        method: "PATCH",
        body: { botIds: [...preset.botIds, bot.id] },
      }),
      200,
    );
    const group = await expectT2Json(
      await request("/groups", {
        method: "POST",
        body: { name: "有历史的群组", botIds: [firstId, bot.id] },
      }),
      201,
    );

    const thread = `/threads/${group.id}`;
    const { run } = await expectT2Json(
      await request(`${thread}/runs`, {
        method: "POST",
        body: { submissionId: "history", text: "@发言者 你好" },
      }),
      202,
    );
    await waitForT2Fixture(entered.promise, AbortSignal.timeout(8_000));
    const running = await expectT2Json(await request(thread), 200);
    assert.equal(running.latestRun.status, "running");
    assert.equal(
      running.latestRun.activeBotId,
      activeBotId,
      "the target Bot is active while the chain candidate roster remains frozen",
    );
    const remove = () => request(`/bots/${bot.id}`, { method: "DELETE" });
    await expectT2Json(await remove(), 409, "bot_busy");
    gate.resolve();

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
    assert.equal(terminal?.event, "run.completed", "blocked deletion did not interrupt the Run");
    assert.equal(terminal.data.run.id, run.id);
    const before = await expectT2Json(await request(thread), 200);
    assert.equal(before.messages.filter(({ botId }) => botId === bot.id).length, 1);
    assert.deepEqual(await expectT2Json(await remove(), 200), { id: bot.id });
    const after = await expectT2Json(await request(thread), 200);
    assert.deepEqual(
      after.bots.find(({ id }) => id === bot.id),
      { ...bot, removed: true },
    );
    assert.deepEqual(after.messages, before.messages);
    assert.deepEqual(after.latestRun, before.latestRun);
    const workspace = await expectT2Json(await request("/workspace"), 200);
    assert(!workspace.bots.some(({ id }) => id === bot.id));
    assert(workspace.groups.every(({ botIds }) => !botIds.includes(bot.id)));
    await expectT2Json(
      await request("/groups", {
        method: "POST",
        body: { name: "不能包含已删除的 Bot", botIds: [bot.id] },
      }),
      409,
      "bot_unavailable",
    );

    db = new DatabaseSync(dbPath, { readOnly: true });
    assert(db.prepare("SELECT deleted_at FROM bots WHERE id = ?").get(bot.id).deleted_at);
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM thread_bots WHERE bot_id = ?").get(bot.id).count,
      0,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM run_bots WHERE bot_id = ?").get(bot.id).count,
      1,
    );
  } finally {
    gate.resolve();
    stream.abort();
    db?.close();
    service?.close();
    await closeServer(server);
    await rm(dir, { recursive: true, force: true });
  }
}
