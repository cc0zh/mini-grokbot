import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { changedPageBlocks, deletedPageBlockCount } from "../../../dist/web/page-changes.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

function lastToolResult(messages) {
  const entry = messages.at(-1);
  assert.equal(entry?.role, "toolResult");
  const text =
    typeof entry.content === "string"
      ? entry.content
      : (entry.content?.map((part) => part.text ?? "").join("") ?? "");
  return { isError: entry.isError, payload: JSON.parse(text) };
}

export default async function verifyPageBlockOps() {
  await withT2Service(async (api) => {
    let nextChange;
    let lastResult;
    let shouldFail = false;

    await api.startRelay(
      await createRelay({
        mockScript: () => [
          fauxAssistantMessage(fauxToolCall("write_page", { change: nextChange })),
          ({ messages }) => {
            lastResult = lastToolResult(messages);
            if (shouldFail) throw new Error("forced failure after staging");
            return fauxAssistantMessage("Page 操作完成。");
          },
        ],
      }),
    );

    async function runPageOp(submissionId, change, expectedEvent = "run.completed") {
      nextChange = change;
      lastResult = undefined;
      const before = await api.snapshot();
      const { run } = await expectT2Json(
        await api.submit({ submissionId, text: `@简报整理 ${submissionId}` }),
        202,
      );
      const { terminal } = await finishT2Run(api, before.eventCursor, run.id, expectedEvent);
      return { before: before.page, terminal, toolResult: lastResult };
    }

    // 1) Create initial 2-block page
    const created = await runPageOp("op-create", {
      operation: "create",
      blocks: ["区块 A", "区块 C"],
    });
    assert.deepEqual(created.toolResult, { isError: false, payload: { accepted: true } });
    const v1 = created.terminal.page;
    assert.equal(v1.version, 1);
    assert.deepEqual(
      v1.blocks.map((b) => b.text),
      ["区块 A", "区块 C"],
    );

    // 2) Insert at beginning (afterBlockId: null)
    const prepended = await runPageOp("op-prepend", {
      operation: "insert_block",
      expectedVersion: v1.version,
      afterBlockId: null,
      text: "置顶区块",
    });
    assert.deepEqual(prepended.toolResult, { isError: false, payload: { accepted: true } });
    const v2 = prepended.terminal.page;
    assert.equal(v2.version, 2);
    assert.deepEqual(
      v2.blocks.map((b) => b.text),
      ["置顶区块", "区块 A", "区块 C"],
    );
    assert.equal(v2.blocks[1].id, v1.blocks[0].id);
    assert.equal(v2.blocks[2].id, v1.blocks[1].id);
    assert.deepEqual(changedPageBlocks(v1, v2), [v2.blocks[0].id]);

    // 3) Insert after middle block (afterBlockId: v1.blocks[0].id)
    const insertedMid = await runPageOp("op-insert-mid", {
      operation: "insert_block",
      expectedVersion: v2.version,
      afterBlockId: v1.blocks[0].id,
      text: "区块 B",
    });
    const v3 = insertedMid.terminal.page;
    assert.equal(v3.version, 3);
    assert.deepEqual(
      v3.blocks.map((b) => b.text),
      ["置顶区块", "区块 A", "区块 B", "区块 C"],
    );

    // 4) Delete first and third blocks sequentially
    const deleted1 = await runPageOp("op-delete-1", {
      operation: "delete_block",
      expectedVersion: v3.version,
      blockId: v3.blocks[0].id,
    });
    const v4 = deleted1.terminal.page;
    assert.equal(v4.version, 4);
    assert.deepEqual(
      v4.blocks.map((b) => b.text),
      ["区块 A", "区块 B", "区块 C"],
    );
    assert.deepEqual(changedPageBlocks(v3, v4), [], "delete does not highlight remaining blocks");
    assert.equal(deletedPageBlockCount(v3, v4), 1, "delete_block reports 1 deleted block");
    assert.equal(deletedPageBlockCount(v1, v2), 0, "insert_block reports 0 deleted blocks");

    // 5) Reject stale version and unknown block
    const stale = await runPageOp("op-stale", {
      operation: "insert_block",
      expectedVersion: 1,
      afterBlockId: null,
      text: "过期",
    });
    assert.equal(stale.toolResult.isError, true);
    assert.equal(stale.toolResult.payload.code, "stale_version");
    assert.equal(stale.terminal.page, null);

    const unknown = await runPageOp("op-unknown", {
      operation: "delete_block",
      expectedVersion: v4.version,
      blockId: "non-existent-block",
    });
    assert.equal(unknown.toolResult.isError, true);
    assert.equal(unknown.toolResult.payload.code, "unknown_block");

    // 6) Failed Run discards staged insert_block
    shouldFail = true;
    await runPageOp(
      "op-fail-discard",
      {
        operation: "insert_block",
        expectedVersion: v4.version,
        afterBlockId: null,
        text: "失败应丢弃",
      },
      "run.failed",
    );
    shouldFail = false;
    assert.deepEqual((await api.snapshot()).page, v4, "failed run must not mutate Page");

    // 7) Delete down to 1 block, then verify cannot_delete_last_block
    const d2 = await runPageOp("op-delete-2", {
      operation: "delete_block",
      expectedVersion: v4.version,
      blockId: v4.blocks[0].id,
    });
    const d3 = await runPageOp("op-delete-3", {
      operation: "delete_block",
      expectedVersion: d2.terminal.page.version,
      blockId: d2.terminal.page.blocks[0].id,
    });
    const v6 = d3.terminal.page;
    assert.equal(v6.blocks.length, 1);

    const lastBlockDeny = await runPageOp("op-delete-last", {
      operation: "delete_block",
      expectedVersion: v6.version,
      blockId: v6.blocks[0].id,
    });
    assert.equal(lastBlockDeny.toolResult.isError, true);
    assert.equal(lastBlockDeny.toolResult.payload.code, "cannot_delete_last_block");
    assert.deepEqual((await api.snapshot()).page, v6);
  });
}
