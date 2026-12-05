import assert from "node:assert/strict";
import { resolveBotOrder } from "../../../dist/contracts/mentions.js";
import { ThreadEvents } from "../../../dist/orchestration/events.js";
import { expectT2Json, waitForT2Fixture, withT2Service } from "../service.mjs";
import { withWatchdogClock } from "../watchdog-clock.mjs";

const json = (method, body) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function verifyBudget(expireAfterCommit) {
  await withT2Service(
    async (api) => {
      const hops = Array.from({ length: 6 }, () => ({
        started: Promise.withResolvers(),
        release: Promise.withResolvers(),
      }));
      const invokedHops = [];
      let ringBots = ["chief-of-staff", "briefing-analyst"];
      await api.startRelay({
        resolveBotOrder,
        async execute({ run, startBot, signal }) {
          invokedHops.push(run.hop);
          const bot = run.botIds[0];
          const turn = startBot(bot);
          hops[run.hop].started.resolve(turn);
          await waitForT2Fixture(hops[run.hop].release.promise, signal);
          const nextBot = ringBots[(ringBots.indexOf(bot) + 1) % ringBots.length];
          assert.deepEqual(turn.handoffToBot(nextBot), {
            accepted: true,
          });
          turn.appendText(`交接说明 ${run.hop}`);
          turn.commitMessage();
        },
      });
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
      ringBots = ["chief-of-staff", "briefing-analyst", extra1.id, extra2.id];
      await expectT2Json(
        await api.request("/api/v1/groups/default", json("PATCH", { botIds: ringBots })),
        200,
      );
      await withWatchdogClock(async (at) => {
        const { run } = await expectT2Json(
          await api.submit({ submissionId: "chain-budget", text: "先看一下：@统筹" }),
          202,
        );
        const awaitHop = (hop) =>
          waitForT2Fixture(hops[hop].started.promise, AbortSignal.timeout(8_000));
        for (const hop of [0, 1, 2, 3, 4]) {
          const turn = await awaitHop(hop);
          at(hop * 60_000 + 30_000);
          turn.noteThinking();
          at((hop + 1) * 60_000);
          hops[hop].release.resolve();
        }
        const last = await awaitHop(5);
        at(330_000);
        last.noteThinking();
        at(359_999);
        last.appendText("尚未提交");
        const before = await api.snapshot();
        assert.equal(before.latestRun.status, "running");
        assert.equal(before.latestRun.handoffChainId, run.id);
        assert.equal(before.latestRun.hop, 5);
        assert.equal(before.drafts[0].text, "尚未提交");
        if (expireAfterCommit) {
          const publish = ThreadEvents.prototype.publish;
          const timedOut = Promise.withResolvers();
          ThreadEvents.prototype.publish = function (threadId, frame) {
            publish.call(this, threadId, frame);
            if (frame.event === "run.completed" && frame.data.run.hop === 5) at(360_000, false);
            if (frame.event === "run.failed") timedOut.resolve(frame.data);
          };
          try {
            hops[5].release.resolve();
            const failed = await waitForT2Fixture(timedOut.promise, AbortSignal.timeout(8_000));
            assert.equal(failed.hop, 6);
            assert.equal(failed.reason, "timeout");
            assert.deepEqual(
              invokedHops,
              [0, 1, 2, 3, 4, 5],
              "no relay call for a newly committed expired hop",
            );
            const snapshot = await api.snapshot();
            assert.equal(snapshot.messages.length, before.messages.length + 1);
            assert.deepEqual(snapshot.latestRun, failed);
            console.log(
              "handoff-budget: hop 5 committed, hop 6 expired before the model was invoked",
            );
          } finally {
            ThreadEvents.prototype.publish = publish;
          }
          return;
        }
        at(360_000, false);
        assert.deepEqual(last.handoffToBot(ringBots[1]), { accepted: false, code: "inactive_run" });
        const after = await api.snapshot();
        assert.equal(after.latestRun.reason, "timeout");
        assert.equal(after.eventCursor, before.eventCursor + 1);
        assert.deepEqual(after.messages, before.messages);
        last.appendText("迟到的回复");
        assert.deepEqual(last.writePage({ operation: "create", blocks: ["迟到"] }), {
          accepted: false,
          code: "inactive_run",
        });
        last.commitMessage();
        assert.deepEqual(await api.snapshot(), after);
        console.log(
          "handoff-budget: hop 5 running at 359999ms, chain_hard at 360000ms, no late writes",
        );
      });
    },
    { freshConnections: true },
  );
}

export default async function verifyHandoffBudget() {
  await verifyBudget(false);
  await verifyBudget(true);
}
