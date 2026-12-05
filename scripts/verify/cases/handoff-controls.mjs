import assert from "node:assert/strict";
import { MAX_HANDOFF_HOPS } from "../../../dist/contracts/index.js";
import { resolveBotOrder } from "../../../dist/contracts/mentions.js";
import { expectT2Json, finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";

const chief = "chief-of-staff";
const analyst = "briefing-analyst";
const json = (method, body) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export default async function verifyHandoffControls() {
  await withT2Service(async (api) => {
    const blocked = Promise.withResolvers();
    const downstream = Promise.withResolvers();
    let outsideId;
    let originalInput;
    let ringBots = [analyst, chief];
    const results = [];
    await api.startRelay({
      resolveBotOrder,
      async execute({ run, messages, page, startBot, signal, threadId }) {
        const bot = run.botIds[0];
        const turn = startBot(bot);
        if (threadId !== "default") {
          turn.appendText("另一线程完成");
          turn.commitMessage();
          return;
        }
        const request = messages.find(({ id }) => id === run.inputMessageId);
        const peer = ringBots[(ringBots.indexOf(bot) + 1) % ringBots.length];
        if (request.text.includes("跳数上限")) {
          if (run.hop === 0) {
            results.push(turn.handoffToBot(bot), turn.handoffToBot(outsideId));
          }
          results.push(turn.handoffToBot(peer));
          if (run.hop === 0) {
            results.push(turn.handoffToBot(peer));
            results.push(turn.writePage({ operation: "create", blocks: ["不能在交棒后写入"] }));
          }
        } else if (bot === analyst) {
          assert.equal(
            turn.writePage({ operation: "create", blocks: ["保留上一跳"] }).accepted,
            true,
          );
          assert.equal(turn.handoffToBot(chief).accepted, true);
        } else {
          assert.equal(page.blocks[0].text, "保留上一跳");
          if (run.hop === 1) {
            originalInput = request;
            turn.appendText("这一跳的草稿");
            downstream.resolve();
            await waitForT2Fixture(blocked.promise, signal);
          } else {
            assert.deepEqual(request, originalInput);
          }
        }
        turn.appendText(`已收尾 ${run.hop}`);
        turn.commitMessage();
      },
    });
    const outside = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "他组", color: "teal", instructions: "" }),
      ),
      201,
    );
    outsideId = outside.id;
    const other = await expectT2Json(
      await api.request("/api/v1/groups", json("POST", { name: "其他群", botIds: [outsideId] })),
      201,
    );
    const extra1 = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "复核", color: "green", instructions: "" }),
      ),
      201,
    );
    const extra2 = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "终审", color: "orange", instructions: "" }),
      ),
      201,
    );
    ringBots = [analyst, chief, extra1.id, extra2.id];
    await expectT2Json(
      await api.request("/api/v1/groups/default", json("PATCH", { botIds: ringBots })),
      200,
    );
    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    let first;
    try {
      ({ run: first } = await expectT2Json(
        await api.submit({ submissionId: "limit", text: "@简报整理 跳数上限" }),
        202,
      ));
      const expectedRuns = MAX_HANDOFF_HOPS + 1;
      const completed = [];
      while (completed.length < expectedRuns) {
        const { event, data } = await stream.next();
        assert.notEqual(event, "run.failed");
        if (event === "run.completed") completed.push(data);
      }
      assert.deepEqual(
        completed.map(({ run }) => run.hop),
        Array.from({ length: expectedRuns }, (_, hop) => hop),
      );
      assert(completed.every(({ run }) => run.handoffChainId === first.id));
      assert.equal(completed.at(-1).nextRun, null);
      assert.deepEqual(
        results.map((result) => result.code ?? "accepted"),
        [
          "self_handoff",
          "bot_not_in_thread",
          "accepted",
          "handoff_already_staged",
          "handoff_staged",
          ...Array(MAX_HANDOFF_HOPS - 1).fill("accepted"),
          "hop_limit_reached",
        ],
      );
    } finally {
      await stream.close();
    }
    const limitDone = await api.snapshot();
    assert.equal(limitDone.page, null);
    const firstConnection = await api.openEvents(limitDone.eventCursor);
    const { run: root } = await expectT2Json(
      await api.submit({ submissionId: "stop-chain", text: "@简报整理 停止跨跳" }),
      202,
    );
    let cursor;
    try {
      for (;;) {
        const frame = await firstConnection.next();
        if (frame.event === "run.completed") {
          assert.equal(frame.data.run.id, root.id);
          assert.equal(frame.data.nextRun.hop, 1);
          cursor = frame.id;
          break;
        }
      }
    } finally {
      await firstConnection.close();
    }
    const resumed = await api.openEvents(cursor);
    try {
      const firstFrame = await resumed.next();
      assert.equal(
        firstFrame.event,
        "run.bot_started",
        "handoff reconnect skips the committed hop",
      );
      assert.equal(firstFrame.data.botId, chief);
      assert.equal((await resumed.next()).data.text, "这一跳的草稿");
    } finally {
      await resumed.close();
    }
    await waitForT2Fixture(downstream.promise, AbortSignal.timeout(8_000));
    const handoff = await api.snapshot();
    assert.equal(handoff.latestRun.hop, 1);
    assert.equal(handoff.page.updatedByRunId, root.id);
    await expectT2Json(await api.cancel(first.id), 409, "run_not_running");
    await expectT2Json(await api.cancel(handoff.latestRun.id), 409, "run_not_running");
    await expectT2Json(
      await api.request(
        `/api/v1/threads/${other.id}/runs`,
        json("POST", { submissionId: "parallel", text: "@他组 单独运行" }),
      ),
      202,
    );
    const stopped = await expectT2Json(await api.cancel(root.id), 200);
    assert.equal(stopped.id, handoff.latestRun.id);
    assert.equal(stopped.reason, "interrupted");
    const after = await api.snapshot();
    assert.deepEqual(after.page, handoff.page);
    assert.deepEqual(after.messages, handoff.messages);
    assert.deepEqual(after.drafts, []);
    for (const id of [
      `${after.eventEpoch}:1`,
      `${after.eventEpoch}:${after.eventCursor + 1}`,
      `older-epoch:${after.eventCursor}`,
      String(after.eventCursor),
    ]) {
      await expectT2Json(
        await api.request("/api/v1/threads/default/events", { headers: { "Last-Event-ID": id } }),
        409,
        "event_cursor_reset",
      );
    }
    const retry = await expectT2Json(
      await api.submit({ submissionId: "retry-stopped-hop", retryRunId: stopped.id }),
      202,
    );
    assert.deepEqual(retry.run.botIds, [chief]);
    assert.equal(retry.run.handoffChainId, retry.run.id);
    assert.notEqual(retry.run.handoffChainId, root.id);
    assert.equal(retry.run.hop, 0);
    assert.deepEqual(retry.input, originalInput);
    await finishT2Run(api, after.eventCursor, retry.run.id);
    console.log(
      `handoff-controls: ${MAX_HANDOFF_HOPS + 1} runs (hop 0..${MAX_HANDOFF_HOPS}); invalid tools; chain-root stop; failed-hop retry; four cursor resets`,
    );
  });
}
