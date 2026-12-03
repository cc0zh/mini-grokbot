import assert from "node:assert/strict";
import { expectT2Json, finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";

export default async function verifyT2SubmitOnce() {
  await withT2Service(async (api) => {
    const release = Promise.withResolvers();
    let executing = 0;
    let peak = 0;
    await api.start(async ({ startBot, signal }) => {
      executing += 1;
      peak = Math.max(peak, executing);
      try {
        const turn = startBot("briefing-analyst");
        await waitForT2Fixture(release.promise, signal);
        turn.appendText("accepted");
        turn.commitMessage();
      } finally {
        executing -= 1;
      }
    });
    const { eventCursor } = await api.snapshot();
    const submissions = Array.from({ length: 10 }, (_, n) => ({
      submissionId: `concurrent-${n}`,
      text: `@简报整理 进展 ${n}`,
    }));
    const responses = await Promise.all(submissions.map((submission) => api.submit(submission)));
    const admitted = responses.flatMap(({ status }, i) => (status === 202 ? [i] : []));
    assert.equal(admitted.length, 1, "202 accepted out of 10 concurrent requests");
    const [winner] = admitted;
    const receipt = await expectT2Json(responses[winner], 202);
    const rejected = responses.filter((_, i) => i !== winner);
    await Promise.all(rejected.map((response) => expectT2Json(response, 409, "thread_busy")));
    const pending = await api.snapshot();
    assert.equal(pending.latestRun.status, "running");
    assert.equal(pending.messages.filter(({ author }) => author === "user").length, 1);

    const repeated = await Promise.all(
      Array.from({ length: 10 }, () => api.submit(submissions[winner])),
    );
    const receipts = await Promise.all(repeated.map((response) => expectT2Json(response, 200)));
    const uniqueIds = new Set([receipt, ...receipts].map(({ run }) => run.id));
    assert.equal(uniqueIds.size, 1, "same submission yields one distinct Run");
    const ended = finishT2Run(api, eventCursor, receipt.run.id);
    release.resolve();
    await ended;
    const before = await api.snapshot();
    await expectT2Json(
      await api.submit({ ...submissions[winner], text: "不同正文" }),
      409,
      "submission_conflict",
    );
    const after = await api.snapshot();
    assert.deepEqual(after, before, "conflicting text must not admit a new Run or user message");
    assert.equal(peak, 1, "active Run peak");
    console.log(
      `A1-3 expected/got: peak 1/${peak}; busy 9/${rejected.length}; distinct Run IDs after 10 retries 1/${uniqueIds.size}; conflict new Runs 0/${after.eventCursor - before.eventCursor}`,
    );
  });
}
