import assert from "node:assert/strict";
import { expectT2Json, finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";

export default async function verifyT2PageUpdate() {
  await withT2Service(async (api) => {
    const blocks = [" 已确认 🚀\r\nA", "联调日期：周四", "待确认 e\u0301\n老板未指定 "];
    const revised = "联调日期：周五\n09:00 ✅";
    const staged = Promise.withResolvers();
    const failRun = Promise.withResolvers();
    let change = { operation: "create", blocks };
    let fail = false;
    await api.start(
      async ({ startBot, signal }) => {
        const chief = startBot("chief-of-staff");
        const firstWrite = chief.writePage(change);
        chief.appendText(JSON.stringify(firstWrite));
        chief.commitMessage();
        const analyst = startBot("briefing-analyst");
        const result = analyst.writePage(change);
        analyst.appendText(JSON.stringify(result));
        if (fail) {
          staged.resolve(firstWrite);
          await waitForT2Fixture(failRun.promise, signal);
          return "model_error";
        }
        analyst.commitMessage();
      },
      ["chief-of-staff", "briefing-analyst"],
    );

    async function submitPage(id) {
      const { eventCursor } = await api.snapshot();
      const { run } = await expectT2Json(
        await api.submit({ submissionId: id, text: `@统筹 @简报整理 ${id}` }),
        202,
      );
      return { cursor: eventCursor, runId: run.id };
    }

    async function complete(id, result) {
      const { cursor, runId } = await submitPage(id);
      const { events, terminal } = await finishT2Run(api, cursor, runId);
      const writes = events
        .filter(({ event }) => event === "message.committed")
        .map(({ data }) => ({ botId: data.botId, result: JSON.parse(data.text) }));
      assert.deepEqual(
        writes,
        [
          { botId: "chief-of-staff", result },
          {
            botId: "briefing-analyst",
            result: result.accepted ? { accepted: false, code: "change_already_staged" } : result,
          },
        ],
        `Page write result for ${id}`,
      );
      return terminal.page;
    }

    assert.equal((await api.snapshot()).page, null);
    const first = await complete("create", { accepted: true });
    assert.deepEqual(first, (await api.snapshot()).page);
    assert.equal(first.version, 1);
    assert.deepEqual(
      first.blocks.map(({ text }) => text),
      blocks,
    );
    assert.equal(new Set(first.blocks.map(({ id }) => id)).size, 3);

    change = {
      operation: "replace_block",
      expectedVersion: first.version,
      blockId: first.blocks[1].id,
      text: revised,
    };
    const second = await complete("update", { accepted: true });
    assert.deepEqual(second, (await api.snapshot()).page, "chief-of-staff's update is persisted");
    assert.equal(second.id, first.id);
    assert.deepEqual(
      second.blocks.map(({ id }) => id),
      first.blocks.map(({ id }) => id),
    );
    assert.equal(second.version - first.version, 1);
    assert.deepEqual(Buffer.from(second.blocks[1].text), Buffer.from(revised));
    for (const i of [0, 2]) {
      assert.deepEqual(
        Buffer.from(second.blocks[i].text),
        Buffer.from(first.blocks[i].text),
        `unchanged block ${i}`,
      );
    }

    assert.equal(await complete("stale", { accepted: false, code: "stale_version" }), null);
    assert.deepEqual((await api.snapshot()).page, second, "stale version overwrote 0 Pages");
    const unknown = { ...change, expectedVersion: second.version, blockId: "not-a-block" };
    change = unknown;
    assert.equal(await complete("unknown-block", { accepted: false, code: "unknown_block" }), null);
    assert.deepEqual((await api.snapshot()).page, second, "unknown block overwrote 0 Pages");

    change = { ...change, blockId: second.blocks[1].id, text: "必须丢弃" };
    fail = true;
    const { cursor, runId } = await submitPage("unfinished");
    assert.deepEqual(
      await waitForT2Fixture(staged.promise, AbortSignal.timeout(8_000)),
      { accepted: true },
      "the unfinished Run stages a valid write",
    );
    const pending = await api.snapshot();
    assert.equal(pending.latestRun.status, "running");
    assert.deepEqual(pending.page, second, "in-flight Run overwrote 0 Pages");
    const ended = finishT2Run(api, cursor, runId, "run.failed");
    failRun.resolve();
    const { terminal, events } = await ended;
    assert.equal(terminal.reason, "model_error");
    assert.equal(
      events.filter(({ event }) => event === "message.committed").length,
      1,
      "only the earlier reply commits",
    );
    const failed = await api.snapshot();
    assert.deepEqual(failed.page, second, "failed Run overwrote 0 Pages");
    assert.deepEqual(failed.drafts, []);
    console.log(
      `A2-1 expected/got: blocks 3/${second.blocks.length}; version delta 1/${second.version - first.version}; untouched byte diffs 0+0/0+0; overwrites (stale, unknown, unfinished) 0+0+0/0+0+0`,
    );
  });
}
