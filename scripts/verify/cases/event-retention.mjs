import assert from "node:assert/strict";
import { ThreadEvents } from "../../../dist/orchestration/events.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

export default async function verifyEventRetention() {
  const runCount = 200;
  const idleLimit = 9;
  const sizes = [];
  const publish = ThreadEvents.prototype.publish;
  // Observe retention after real publication. SSE replay alone cannot detect
  // a leak if a cursor filter hides frames that are still held in memory.
  ThreadEvents.prototype.publish = function (threadId, frame) {
    publish.call(this, threadId, frame);
    if (frame.event === "run.completed") sizes.push(this.feeds.get(threadId).events.length);
  };
  try {
    await withT2Service(async (api) => {
      await api.start(async ({ startBot }) => {
        const turn = startBot("briefing-analyst");
        turn.appendText("已确认 ✅");
        turn.commitMessage();
      });
      let { eventCursor } = await api.snapshot();
      for (let i = 1; i <= runCount; i++) {
        const { run } = await expectT2Json(
          await api.submit({ submissionId: `retention-${i}`, text: `@简报整理 第 ${i} 次` }),
          202,
        );
        const { events } = await finishT2Run(api, eventCursor, run.id);
        eventCursor = events.at(-1).id;
      }
    });
  } finally {
    ThreadEvents.prototype.publish = publish;
  }

  assert.equal(sizes.length, runCount, "measure the idle feed after each completed Run");
  const [first] = sizes;
  const last = sizes.at(-1);
  const peak = Math.max(...sizes);
  console.log(`Idle feed after ${runCount} Runs: first=${first}, last=${last}, peak=${peak}`);
  assert(
    first > 0 && peak <= first && peak <= idleLimit,
    "idle feed must stay at one Run's size (1–9 events) instead of growing with completed Runs",
  );
}
