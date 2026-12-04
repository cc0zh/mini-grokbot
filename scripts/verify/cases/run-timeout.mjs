import assert from "node:assert/strict";
import { expectT2Json, finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";
import { withWatchdogClock } from "../watchdog-clock.mjs";

export default async function verifyRunTimeout() {
  await withT2Service(
    async (api) => {
      const chief = "chief-of-staff";
      const analyst = "briefing-analyst";
      const hold = Promise.withResolvers();
      const staged = Promise.withResolvers();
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
          if (attempt === 1) {
            second.toolStarted("call", "write_page", "正在更新 Page");
            staged.resolve(second);
            await waitForT2Fixture(hold.promise, signal);
          }
          second.commitMessage();
        },
        [chief, analyst],
      );

      const { eventCursor } = await api.snapshot();
      let receipt;
      const diagnostics = [];
      const originalLog = console.log;
      console.log = (...values) => {
        diagnostics.push(values.join(" "));
        originalLog(...values);
      };
      try {
        await withWatchdogClock(async (at) => {
          receipt = await expectT2Json(
            await api.submit({ submissionId: "deadline", text: "@统筹 @简报整理 等待\n🚀" }),
            202,
          );
          const expiredTurn = await waitForT2Fixture(staged.promise, AbortSignal.timeout(8_000));
          const started = await api.snapshot();
          at(10_000);
          expiredTurn.toolStarted("call", "write_page", "正在更新 Page");
          expiredTurn.toolStarted("duplicate", "write_page", "正在更新 Page");
          expiredTurn.toolFinished("different", "write_page", 1, false);
          expiredTurn.toolFinished("call", "wrong_name", 1, true);
          expiredTurn.noteThinking();
          assert.equal(
            (await api.snapshot()).eventCursor,
            started.eventCursor,
            "no spurious tool progress",
          );
          at(14_999);
          assert.deepEqual(
            (await api.snapshot()).drafts.map(({ text }) => text),
            ["未提交的草稿"],
          );
          // A callback races the scheduled wakeup. Enforce the deadline before any side effect.
          at(15_000, false);
          expiredTurn.toolFinished("call", "write_page", 15_000, true);
          const timedOut = await api.snapshot();
          assert.equal(timedOut.latestRun.reason, "timeout");
          assert.equal(
            timedOut.eventCursor,
            started.eventCursor + 1,
            "one terminal, no tool end at T",
          );
          expiredTurn.noteThinking();
          expiredTurn.appendText("late");
          expiredTurn.toolStarted("late-call", "write_page", "正在更新 Page");
          expiredTurn.toolFinished("late-call", "write_page", 1, true);
          assert.deepEqual(expiredTurn.writePage({ operation: "create", blocks: ["late"] }), {
            accepted: false,
            code: "inactive_run",
          });
          expiredTurn.commitMessage();
          at(100_000);
          assert.deepEqual(
            await api.snapshot(),
            timedOut,
            "no late edits, events or second terminal",
          );
        });
      } finally {
        console.log = originalLog;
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
              entry.type === "run_summary" &&
              entry.runId === run.id &&
              entry.result === "timeout" &&
              entry.timeoutCause === "idle_tool"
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
      console.log(
        "run-timeout: kept prior reply; discarded draft, staged Page and late callbacks; explicit retry succeeded",
      );
    },
    { freshConnections: true },
  );
}
