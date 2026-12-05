import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createService } from "../../../dist/transport/service.js";
import { expectT2Json } from "../service.mjs";
import { closeServer, readEvents } from "../shared.mjs";

export default async function verifyMentionOnly() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-mention-only-"));
  const dbPath = join(dir, "db.sqlite");
  const token = "mention-only-fixture";
  let service;
  let server;
  let db;
  const stream = new AbortController();
  try {
    service = createService({ dbPath, accessToken: token, relay: await createRelay() });
    server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const request = (path, { method = "GET", body, signal = AbortSignal.timeout(8_000) } = {}) =>
      fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    const makeBot = async (name) =>
      expectT2Json(
        await request("/bots", {
          method: "POST",
          body: { name, color: "green", instructions: "" },
        }),
        201,
      );

    const selected = await makeBot("记录员");
    const outsider = await makeBot("非成员");
    const { groups } = await expectT2Json(await request("/workspace"), 200);
    const [preset] = groups;
    const botIds = [preset.botIds[1], selected.id, preset.botIds[0]];
    const name = "讨论组 📌";
    const create = (ids) => request("/groups", { method: "POST", body: { name, botIds: ids } });
    for (const invalid of [
      [],
      [selected.id, selected.id],
      Array.from({ length: 11 }, (_, i) => `bot-${i}`),
    ]) {
      await expectT2Json(await create(invalid), 400, "invalid_request");
    }
    await expectT2Json(await create([selected.id, "missing-bot-id"]), 409, "bot_unavailable");
    for (const invalidName of ["\0不可读", "\ud800不可读"])
      await expectT2Json(
        await request("/groups", { method: "POST", body: { name: invalidName, botIds } }),
        400,
        "invalid_request",
      );
    assert.deepEqual((await expectT2Json(await request("/workspace"), 200)).groups, groups);

    const group = await expectT2Json(await create(botIds), 201);
    assert.notEqual(group.id, preset.id);
    assert.deepEqual(group, { id: group.id, name, botIds });
    await expectT2Json(
      await request("/groups/missing-group-id", { method: "PATCH", body: { name } }),
      404,
      "group_not_found",
    );
    const patch = (body) => request(`/groups/${group.id}`, { method: "PATCH", body });
    for (const invalidName of ["\0不可读", "\ud800不可读"])
      await expectT2Json(await patch({ name: invalidName }), 400, "invalid_request");
    await expectT2Json(
      await patch({ name: "不应写入", botIds: ["missing-bot-id"] }),
      409,
      "bot_unavailable",
    );
    assert.deepEqual((await expectT2Json(await request("/workspace"), 200)).groups, [
      ...groups,
      group,
    ]);
    const renamed = await expectT2Json(await patch({ name: "新讨论组" }), 200);
    assert.deepEqual(renamed, { ...group, name: "新讨论组" });

    const thread = `/threads/${group.id}`;
    const before = await expectT2Json(await request(thread), 200);
    assert.equal(before.thread.id, group.id);
    assert.equal(before.name, renamed.name);
    assert.deepEqual(before.memberIds, botIds);
    assert.deepEqual(before.messages, []);
    assert.equal(before.page, null);
    const submit = (submissionId, text) =>
      request(`${thread}/runs`, { method: "POST", body: { submissionId, text } });
    const { run } = await expectT2Json(await submit("selected", "@记录员 开始"), 202);
    assert.deepEqual(run.botIds, [selected.id], "Run roster contains only the mentioned Bot");
    const feed = await request(`${thread}/events`, {
      signal: AbortSignal.any([stream.signal, AbortSignal.timeout(8_000)]),
    });
    assert.equal(feed.status, 200);
    let terminal;
    for await (const frame of readEvents(feed.body)) {
      if (frame.event === "run.completed" || frame.event === "run.failed") {
        terminal = frame.event;
        break;
      }
    }
    assert.equal(terminal, "run.completed");
    const after = await expectT2Json(await request(thread), 200);
    assert.deepEqual(
      after.messages
        .filter(({ author }) => author === "bot")
        .map(({ botId, runId }) => [botId, runId]),
      [[selected.id, run.id]],
      "only the directly mentioned member contributed a message",
    );

    db = new DatabaseSync(dbPath, { readOnly: true });
    const countRuns = () => db.prepare("SELECT count(*) AS count FROM runs").get().count;
    assert.equal(countRuns(), 1);
    assert.deepEqual(
      db
        .prepare("SELECT bot_id FROM run_bots WHERE thread_id = ? AND run_id = ? ORDER BY position")
        .all(group.id, run.id)
        .map(({ bot_id }) => bot_id),
      [selected.id],
    );
    for (const [submissionId, text] of [
      ["unknown", "@不存在"],
      ["nonmember", `@${outsider.name}`],
    ]) {
      await expectT2Json(await submit(submissionId, text), 422, "unknown_mention");
      assert.equal(countRuns(), 1, `${text} must not create a Run`);
      assert.deepEqual(await expectT2Json(await request(thread), 200), after);
    }

    const fullOrder = [...botIds];
    for (let i = 0; i < 7; i++) fullOrder.push((await makeBot(`成员${i}`)).id);
    const full = await expectT2Json(await create(fullOrder), 201);
    assert.deepEqual(full.botIds, fullOrder, "a group accepts all 10 members in order");
    const fullThread = `/threads/${full.id}`;
    assert.deepEqual((await expectT2Json(await request(fullThread), 200)).memberIds, fullOrder);

    const reordered = [...fullOrder.slice(1), fullOrder[0]];
    await expectT2Json(
      await request(`/groups/${full.id}`, { method: "PATCH", body: { botIds: reordered } }),
      200,
    );
    for (let read = 0; read < 2; read++) {
      assert.deepEqual(
        (await expectT2Json(await request(fullThread), 200)).memberIds,
        reordered,
        "thread reads preserve the explicitly saved member order",
      );
    }
  } finally {
    stream.abort();
    db?.close();
    service?.close();
    await closeServer(server);
    await rm(dir, { recursive: true, force: true });
  }
}
