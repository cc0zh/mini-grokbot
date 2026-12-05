import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createService } from "../../../dist/transport/service.js";
import { expectT2Json } from "../service.mjs";
import { closeServer } from "../shared.mjs";

export default async function verifyBotName() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-bot-name-"));
  const token = "bot-name-fixture";
  let service;
  let server;
  try {
    service = createService({
      dbPath: join(dir, "db.sqlite"),
      accessToken: token,
      relay: await createRelay(),
    });
    server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const request = (path, method, body) =>
      fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
    const create = (name) => request("/bots", "POST", { name, color: "pink", instructions: "" });
    const patch = (id, body) => request(`/bots/${id}`, "PATCH", body);
    const remove = (id) => request(`/bots/${id}`, "DELETE");

    const ann = await expectT2Json(await create("Ann"), 201);
    await expectT2Json(await create("ann"), 409, "bot_name_taken");
    await expectT2Json(await create("Ａｎｎ"), 409, "bot_name_taken");
    const second = await expectT2Json(await create("Second"), 201);
    for (const name of ["a n", "a@n", "a.n", "", "字".repeat(21)]) {
      await expectT2Json(await create(name), 400, "invalid_request");
      await expectT2Json(await patch(second.id, { name }), 400, "invalid_request");
    }
    await expectT2Json(
      await patch(second.id, { name: "ＡＮＮ", color: "green" }),
      409,
      "bot_name_taken",
    );
    await expectT2Json(await patch("never-created", { name: "Fresh" }), 404, "bot_not_found");
    await expectT2Json(
      await request("/bots", "POST", { name: "Malformed", color: "blue", instructions: "\ud800" }),
      400,
      "invalid_request",
    );
    await expectT2Json(await patch(second.id, { instructions: "\ud800" }), 400, "invalid_request");
    for (const fields of [
      { color: "yellow" },
      { instructions: "\0不应保存" },
      { instructions: "🚀".repeat(2001) },
    ]) {
      await expectT2Json(await patch(second.id, fields), 400, "invalid_request");
    }
    const unchanged = (await expectT2Json(await request("/workspace", "GET"), 200)).bots;
    assert.deepEqual(
      unchanged.find(({ id }) => id === second.id),
      second,
    );
    const edited = await expectT2Json(
      await patch(ann.id, { name: "ANN", color: "teal", instructions: "修订后 📌" }),
      200,
    );
    assert.deepEqual(edited, {
      id: ann.id,
      name: "ANN",
      color: "teal",
      roleSummary: "",
      instructions: "修订后 📌",
      allowedTools: ["write_page", "write_memory", "handoff_to_bot"],
    });
    assert.deepEqual(
      (await expectT2Json(await request("/workspace", "GET"), 200)).bots.find(
        ({ id }) => id === ann.id,
      ),
      edited,
    );
    assert.deepEqual(await expectT2Json(await remove(ann.id), 200), { id: ann.id });
    const maxInstructions = "🚀".repeat(2000);
    const atLimit = await expectT2Json(
      await patch(second.id, { instructions: maxInstructions }),
      200,
    );
    assert.equal(
      atLimit.instructions,
      maxInstructions,
      "instruction length counts Unicode code points",
    );
    await expectT2Json(await patch(ann.id, { name: "Fresh" }), 404, "bot_not_found");
    await expectT2Json(await remove(ann.id), 404, "bot_not_found");
    const reused = await expectT2Json(await create("Ann"), 201);
    assert.notEqual(reused.id, ann.id, "name reuse creates a different stable author ID");
  } finally {
    service?.close();
    await closeServer(server);
    await rm(dir, { recursive: true, force: true });
  }
}
