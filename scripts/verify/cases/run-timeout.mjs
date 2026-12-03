import assert from "node:assert/strict";
import { mock } from "node:test";
import { expectT2Json, finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";

export default async function verifyRunTimeout() {
  await withT2Service(async (api) => {
    const chief = "chief-of-staff";
    const analyst = "briefing-analyst";
    const hold = Promise.withResolvers();
    let attempts = 0;
    let turnSignal;
    await api.start(
      async ({ signal, startBot }) => {
        turnSignal = signal;
        const attempt = ++attempts;
        const first = startBot(chief);
        first.appendText("已提交的回复");
        first.commitMessage();
        const second = startBot(analyst);
        second.appendText("未提交的草稿");
        assert.deepEqual(second.writePage({ operation: "create", blocks: ["暂存简报"] }), {
          accepted: true,
        });
        if (attempt === 1) await waitForT2Fixture(hold.promise, signal);
        second.commitMessage();
      },
      [chief, analyst],
    );

    const { eventCursor } = await api.snapshot();
    let receipt;
    // Advance the real service's timer without changing the production deadline.
    mock.timers.enable({ apis: ["setTimeout"] });
    const diagnostics = [];
    const originalLog = console.log;
    console.log = (...values) => {
      diagnostics.push(values.join(" "));
      originalLog(...values);
    };
    try {
      receipt = await expectT2Json(
        await api.submit({ submissionId: "deadline", text: "@统筹 @简报整理 等待\n🚀" }),
        202,
      );
      mock.timers.tick(89_999);
      assert.equal(
        (await api.snapshot()).latestRun.status,
        "running",
        "still running at 89,999 ms",
      );
      mock.timers.tick(1);
      assert.equal((await api.snapshot()).latestRun.reason, "timeout", "times out at 90,000 ms");
    } finally {
      console.log = originalLog;
      mock.timers.reset();
      hold.resolve();
    }

    const { run, input } = receipt;
    const { terminal } = await finishT2Run(api, eventCursor, run.id, "run.failed");
    const after = await api.snapshot();
    assert.equal(terminal.reason, "timeout");
    assert.deepEqual(after.latestRun, terminal);
    assert.equal(turnSignal.aborted, true, "the timed-out model turn is aborted");
    assert.deepEqual(
      after.messages.filter(({ author }) => author === "user"),
      [input],
    );
    assert.deepEqual(
      after.messages.filter(({ author }) => author === "bot").map(({ text }) => text),
      ["已提交的回复"],
    );
    assert.deepEqual(after.drafts, []);
    assert.equal(after.page, null, "a timed-out Run cannot publish a staged Page");
    assert.equal(attempts, 1, "timeout does not restart the Run");
    assert(
      diagnostics.some((line) => {
        try {
          const entry = JSON.parse(line);
          return (
            entry.type === "run_summary" && entry.runId === run.id && entry.result === "timeout"
          );
        } catch {
          return false;
        }
      }),
      "Run timeout emits its structured summary",
    );

    const retry = await expectT2Json(
      await api.submit({ submissionId: "retry-deadline", retryRunId: run.id }),
      202,
    );
    assert.notEqual(retry.run.id, run.id);
    assert.deepEqual(retry.input, input);
    await finishT2Run(api, after.eventCursor, retry.run.id);
    console.log("run-timeout: running at 89,999 ms; failed at 90,000 ms; explicit retry succeeded");
  });
}
