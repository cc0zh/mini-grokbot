import assert from "node:assert/strict";
import {
  expectT2Json,
  finishT2Run,
  takeT2Events,
  waitForT2Fixture,
  withT2Service,
} from "../service.mjs";

export default async function verifyRunCancel() {
  await withT2Service(async (api) => {
    const chief = "chief-of-staff";
    const analyst = "briefing-analyst";
    const hold = Promise.withResolvers();
    let calls = 0;
    let aborted = false;
    await api.start(
      async ({ signal, startBot }) => {
        const attempt = ++calls;
        const first = startBot(chief);
        first.appendText("已提交的统筹回复");
        first.commitMessage();
        const second = startBot(analyst);
        assert.deepEqual(second.writePage({ operation: "create", blocks: [`简报 ${attempt}`] }), {
          accepted: true,
        });
        second.appendText("简报整理回复");
        if (attempt === 1) {
          try {
            await waitForT2Fixture(hold.promise, signal);
          } catch {
            aborted = signal.aborted;
          }
        }
        second.commitMessage();
      },
      [chief, analyst],
    );

    const other = await expectT2Json(
      await api.request("/api/v1/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "另一组", botIds: [analyst] }),
      }),
      201,
    );
    const { eventCursor } = await api.snapshot();
    const original = { submissionId: "original", text: "@统筹 @简报整理  保留原文\n🚀" };
    const { run, input } = await expectT2Json(await api.submit(original), 202);
    const stream = await api.openEvents(eventCursor);
    let cancelled;
    try {
      await takeT2Events(
        stream,
        ({ event, data }) => event === "run.text_delta" && data.botId === analyst,
      );
      await expectT2Json(await api.cancel(run.id, undefined, "bad-token"), 401, "unauthorized");
      await expectT2Json(
        await api.cancel(run.id, `/api/v1/threads/${other.id}`),
        404,
        "run_not_found",
      );
      await expectT2Json(
        await api.cancel(run.id, "/api/v1/threads/missing"),
        404,
        "thread_not_found",
      );
      cancelled = await expectT2Json(await api.cancel(run.id), 200);
      assert.equal(cancelled.id, run.id);
      assert.equal(cancelled.status, "failed");
      assert.equal(cancelled.reason, "interrupted");
      const failed = await stream.next();
      assert.equal(failed.event, "run.failed");
      assert.deepEqual(failed.data, cancelled, "SSE and cancel response agree");
    } finally {
      await stream.close();
      hold.resolve();
    }

    const snapshot = await api.snapshot();
    assert(aborted, "the model executor received an abort before cancel acknowledged");
    assert.deepEqual(snapshot.latestRun, cancelled);
    assert.deepEqual(
      snapshot.messages.filter(({ author }) => author === "user"),
      [input],
    );
    assert.deepEqual(
      snapshot.messages.filter(({ author }) => author === "bot").map(({ text }) => text),
      ["已提交的统筹回复"],
    );
    assert.deepEqual(snapshot.drafts, []);
    assert.equal(snapshot.page, null, "a staged Page change must not survive cancellation");
    const replay = await expectT2Json(await api.submit(original), 200);
    assert.deepEqual(replay, { run: cancelled, input }, "idempotent replay does not restart");
    assert.equal(calls, 1);

    const { run: retried, input: reused } = await expectT2Json(
      await api.submit({ submissionId: "deliberate-retry", retryRunId: run.id }),
      202,
    );
    assert.notEqual(retried.id, run.id);
    assert.deepEqual(reused, input);
    await finishT2Run(api, snapshot.eventCursor, retried.id);
    const after = await api.snapshot();
    assert.deepEqual(
      after.messages.filter(({ author }) => author === "user"),
      [input],
    );
    assert.equal(after.page.blocks[0].text, "简报 2");
    await expectT2Json(await api.cancel(retried.id), 409, "run_not_running");
    await expectT2Json(await api.cancel(run.id), 409, "run_not_running");
    await expectT2Json(await api.cancel("unknown id/🚫"), 404, "run_not_found");
    console.log(
      "run-cancel: interrupted via SSE; committed input/reply retained; retry reuses input",
    );
  });
}
