import assert from "node:assert/strict";
import { once } from "node:events";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { serve } from "@hono/node-server";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createService } from "../../../dist/transport/service.js";
import { applyEvent, createClient, readEvents } from "../../../dist/web/client.js";
import { closeServer } from "../shared.mjs";

export default async function verifyPageRevisionView() {
  const blocks = ["已确认：接口联通。", "联调日期：周四", "待确认：负责人尚未指定。"];
  let change = { operation: "create", blocks };
  const accessToken = "page-revision-view-fixture";
  const service = createService({
    dbPath: ":memory:",
    accessToken,
    relay: await createRelay({
      // Script only the model's decision; Pi executes the actual write_page tool.
      mockScript: () => [
        fauxAssistantMessage(fauxToolCall("write_page", { change })),
        fauxAssistantMessage("简报已更新。"),
      ],
    }),
  });
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const base = `http://127.0.0.1:${server.address().port}`;
    const client = createClient((path, init) => fetch(new URL(path, base), init), accessToken);
    const { groups } = await client.workspace();
    const thread = groups[0].id;

    async function complete(before, submissionId, text) {
      const { run } = await client.submit(thread, { submissionId, text });
      const signal = AbortSignal.timeout(8_000);
      const feed = await client.events(thread, before.eventCursor, before.eventEpoch, signal);
      let view = before;
      let completed;
      await readEvents(
        feed,
        (frame) => {
          assert.notEqual(frame.event, "run.failed", `Run ${submissionId} failed`);
          view = applyEvent(view, frame);
          if (frame.event !== "run.completed") return true;
          assert.equal(frame.data.run.id, run.id);
          completed = frame.data.page;
          return false;
        },
        () => {},
      );
      assert.ok(completed, `${submissionId}: run.completed must carry the Page`);
      assert.deepEqual(view.page, completed, "web event projection matches completion");
      const reload = await client.snapshot(thread);
      assert.deepEqual(reload.page, completed, "fresh thread GET matches completion");
      return reload;
    }

    const empty = await client.snapshot(thread);
    assert.equal(empty.page, null);
    const first = await complete(empty, "create", "@简报整理 生成简报");
    assert.deepEqual(
      first.page.blocks.map((block) => block.text),
      blocks,
    );
    const date = first.page.blocks[1];
    const revised = "联调日期：周五";
    change = {
      operation: "replace_block",
      expectedVersion: first.page.version,
      blockId: date.id,
      text: revised,
    };
    const second = await complete(first, "revise", "@简报整理 只把联调日期改为周五");
    assert.equal(second.page.id, first.page.id);
    assert.equal(second.page.version, first.page.version + 1);
    assert.deepEqual(
      second.page.blocks,
      [first.page.blocks[0], { ...date, text: revised }, first.page.blocks[2]],
      "only the requested date changes; all IDs, order and other text survive",
    );

    const { changedPageBlocks } = await import("../../../dist/web/page-changes.js");
    assert.deepEqual(changedPageBlocks(null, first.page), [], "initial load has no edit");
    assert.deepEqual(
      changedPageBlocks(first.page, second.page),
      [date.id],
      "highlight only the revised date",
    );
    assert.deepEqual(
      changedPageBlocks(second.page, (await client.snapshot(thread)).page),
      [],
      "reloading the same version is not another edit",
    );
  } finally {
    service.close();
    await closeServer(server);
  }
}
