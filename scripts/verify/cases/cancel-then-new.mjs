import assert from "node:assert/strict";
import { expectT2Json, finishT2Run, takeT2Events, withT2Service } from "../service.mjs";

export default async function verifyCancelThenNew() {
  await withT2Service(async (api) => {
    const oldHold = Promise.withResolvers();
    const oldReturned = Promise.withResolvers();
    const nextHold = Promise.withResolvers();
    let calls = 0;
    await api.start(async ({ startBot }) => {
      const first = ++calls === 1;
      const turn = startBot("briefing-analyst");
      // Intentionally ignore abort so the old executor can finish after the new one starts.
      await (first ? oldHold.promise : nextHold.promise);
      turn.appendText(first ? "旧 Run 的迟到回调" : "新 Run 的回复");
      turn.commitMessage();
      if (first) oldReturned.resolve();
    });

    const { eventCursor } = await api.snapshot();
    const { run: first } = await expectT2Json(
      await api.submit({ submissionId: "first", text: "@简报整理 先发" }),
      202,
    );
    const stream = await api.openEvents(eventCursor);
    try {
      await takeT2Events(stream, ({ event }) => event === "run.bot_started");
      const draft = { submissionId: "second", text: "@简报整理\n\t准备好的下一条" };
      await expectT2Json(await api.submit(draft), 409, "thread_busy");
      await expectT2Json(await api.cancel(first.id), 200);
      const { run: next } = await expectT2Json(await api.submit(draft), 202);
      assert.notEqual(next.id, first.id);
      const frames = await takeT2Events(
        stream,
        ({ event, data }) => event === "run.failed" && data.id === first.id,
      );
      assert.equal(frames.at(-1).data.reason, "interrupted");
      const cursor = frames.at(-1).id;
      const started = await takeT2Events(stream, ({ event }) => event === "run.bot_started");
      assert.equal(started.at(-1).data.runId, next.id);
      oldHold.resolve();
      await oldReturned.promise;
      assert.equal((await api.snapshot()).latestRun.id, next.id);
      nextHold.resolve();
      await finishT2Run(api, cursor, next.id);
      const snapshot = await api.snapshot();
      assert.equal(snapshot.latestRun.status, "completed");
      assert.deepEqual(
        snapshot.messages.filter(({ author }) => author === "bot").map(({ text }) => text),
        ["新 Run 的回复"],
      );
      assert.equal(snapshot.messages.filter(({ author }) => author === "user").length, 2);
      console.log(
        "cancel-then-new: busy before stop; 202 immediately after stop; stale callbacks ignored",
      );
    } finally {
      oldHold.resolve();
      nextHold.resolve();
      await stream.close();
    }
  });
}
