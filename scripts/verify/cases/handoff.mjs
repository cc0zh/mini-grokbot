import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expectT2Json, withT2Service } from "../service.mjs";

function contentOf(message) {
  const content = message?.content;
  return typeof content === "string"
    ? content
    : (content?.map((part) => part.text ?? "").join("") ?? "");
}

function currentPage(messages) {
  const value = messages
    .map(contentOf)
    .map((source) => /<page>([\s\S]*?)<\/page>/.exec(source)?.[1])
    .find((candidate) => candidate !== undefined);
  return value ? JSON.parse(value) : null;
}

export default async function verifyHandoff() {
  await withT2Service(async (api) => {
    const ids = { a: "", b: "briefing-analyst" };
    const calls = new Map();
    let releaseHandoff;
    let handoffReady;
    const released = new Promise((resolve) => {
      releaseHandoff = resolve;
    });
    const waiting = new Promise((resolve) => {
      handoffReady = resolve;
    });
    const { createRelay: relayFactory } = await import("../../../dist/runtime/relay.js");
    const relay = await relayFactory({
      async beforeToolExecution(toolName) {
        if (toolName === "handoff_to_bot") {
          handoffReady();
          await released;
        }
      },
      mockScript(botId) {
        const turn = (calls.get(botId) ?? 0) + 1;
        calls.set(botId, turn);
        if (botId === ids.a && turn === 1) {
          return [
            fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["Page v1"] },
              }),
            ),
            fauxAssistantMessage(fauxToolCall("handoff_to_bot", { botId: ids.b })),
            fauxAssistantMessage("已将材料和 Page v1 交给简报整理。"),
          ];
        }
        if (botId === ids.b) {
          return [
            ({ messages }) => {
              const page = currentPage(messages);
              assert.equal(page?.version, 1, "B's prompt reads A's committed Page v1");
              assert.equal(page?.blocks[0]?.text, "Page v1");
              return fauxAssistantMessage(
                fauxToolCall("write_page", {
                  change: {
                    operation: "replace_block",
                    expectedVersion: 1,
                    blockId: page.blocks[0].id,
                    text: "Page v2",
                  },
                }),
              );
            },
            fauxAssistantMessage(fauxToolCall("handoff_to_bot", { botId: ids.a })),
            fauxAssistantMessage("Page 已更新为 v2，交回统筹核对。"),
          ];
        }
        assert.equal(botId, ids.a, "the third independent Run returns to A");
        return [
          ({ messages }) => {
            const page = currentPage(messages);
            assert.equal(page?.version, 2, "A's final prompt reads B's committed Page v2");
            assert.equal(page?.blocks[0]?.text, "Page v2");
            return fauxAssistantMessage("已核对 Page v2，接力完成。");
          },
        ];
      },
    });
    await api.startRelay(relay);
    const json = (method, body) => ({
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const a = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "文稿", color: "blue", instructions: "" }),
      ),
      201,
    );
    ids.a = a.id;
    await expectT2Json(
      await api.request("/api/v1/groups/default", json("PATCH", { botIds: [ids.a, ids.b] })),
      200,
    );

    const emptyBot = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "待删", color: "pink", instructions: "" }),
      ),
      201,
    );
    const emptyGroup = await expectT2Json(
      await api.request("/api/v1/groups", json("POST", { name: "空群", botIds: [emptyBot.id] })),
      201,
    );
    await expectT2Json(await api.request(`/api/v1/bots/${emptyBot.id}`, { method: "DELETE" }), 200);
    await expectT2Json(
      await api.request(
        `/api/v1/threads/${emptyGroup.id}/runs`,
        json("POST", { submissionId: "empty-group-missing", text: "无成员群组" }),
      ),
      422,
      "missing_mention",
    );

    const before = await api.snapshot();
    for (const [text, code] of [
      ["@unknown", "unknown_mention"],
      ["@统筹 不在当前群", "unknown_mention"],
      ["@文稿 @简报整理 同时处理", "multiple_mentions"],
    ]) {
      await expectT2Json(await api.submit({ submissionId: `invalid-${code}`, text }), 422, code);
      assert.deepEqual(await api.snapshot(), before, `${code} creates no message or Run`);
    }

    const wire = [];
    const stream = await api.openEvents(before.eventCursor, (line) => wire.push(line));
    const submission = { submissionId: "handoff-e2e", text: "请检查记录并交棒。@文稿" };
    const { run: root, input } = await expectT2Json(await api.submit(submission), 202);
    assert.equal(root.hop, 0);
    assert.equal(root.handoffChainId, root.id);
    assert.deepEqual(root.botIds, [ids.a]);
    await waiting;
    const staged = await api.snapshot();
    const busy = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        api.submit({ submissionId: `busy-${index}`, text: `@文稿 并发请求 ${index}` }),
      ),
    );
    assert(
      busy.every((response) => response.status === 409),
      "all 10 distinct busy IDs return 409",
    );
    for (const response of busy)
      assert.deepEqual(await response.json(), { error: { code: "thread_busy" } });
    assert.deepEqual(
      await api.snapshot(),
      staged,
      "busy submissions leave messages and event cursor untouched",
    );
    const replay = await expectT2Json(await api.submit(submission), 200);
    assert.equal(
      replay.run.id,
      root.id,
      "replaying the original payload returns its receipt while busy",
    );
    releaseHandoff();

    const frames = [];
    try {
      for (;;) {
        const frame = await stream.next();
        frames.push(frame);
        if (frame.event === "run.completed" && frame.data.nextRun === null) break;
      }
    } catch (error) {
      const latest = await api.snapshot().catch(() => null);
      throw new Error(
        `${error.message} (beforeCursor=${before.eventCursor}, latestCursor=${latest?.eventCursor}, received frames: ${JSON.stringify(frames.map(({ id, event }) => [id, event]))}, wireLines: ${wire.length}, tail: ${JSON.stringify(wire.slice(-8))})`,
        { cause: error },
      );
    } finally {
      await stream.close();
    }

    const completed = frames.filter((frame) => frame.event === "run.completed");
    assert.equal(completed.length, 3);
    assert.deepEqual(
      completed.map(({ data }) => data.run.hop),
      [0, 1, 2],
    );
    assert.deepEqual(
      completed.map(({ data }) => data.nextRun?.hop ?? null),
      [1, 2, null],
    );
    assert.equal(
      frames.filter(({ event }) => event === "run.accepted").length,
      1,
      "the root is accepted once; internal hops never emit accepted",
    );

    const after = await api.snapshot();
    assert.deepEqual(
      after.messages.filter((message) => message.author === "user"),
      [input],
    );
    const replies = after.messages.filter((message) => message.author === "bot");
    assert.deepEqual(
      replies.map(({ botId }) => botId),
      [ids.a, ids.b, ids.a],
    );
    assert.equal(replies.length, 3);
    assert.equal(after.page.version, 2);
    assert.equal(after.page.blocks[0].text, "Page v2");
    assert.equal(after.latestRun.status, "completed");
    assert.equal(after.latestRun.hop, 2);

    const db = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      const runs = db
        .prepare(`
        SELECT id, handoff_chain_id AS chain, hop, submission_id, input_message_id AS input
        FROM runs WHERE thread_id = ? ORDER BY rowid
      `)
        .all("default");
      assert.equal(runs.length, 3);
      assert(runs.every(({ chain }) => chain === root.id));
      assert.deepEqual(
        runs.map(({ hop }) => hop),
        [0, 1, 2],
      );
      assert.equal(runs.filter(({ submission_id }) => submission_id !== null).length, 1);
      assert(runs.every(({ input: id }) => id === input.id));
      assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
    } finally {
      db.close();
    }
    console.log(
      "handoff A→B→A: three independent Runs; one user input; Page v1→v2 visible at each hop",
    );
  });
}
