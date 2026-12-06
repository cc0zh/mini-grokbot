import assert from "node:assert/strict";
import { DeskEventBus } from "../../../dist/orchestration/desk-events.js";

export default async function verifyEventRetention() {
  const bus = new DeskEventBus();
  const totalRuns = 250;
  const deltasPerRun = 20;
  const maxBuffer = 4_096;

  for (let i = 1; i <= totalRuns; i++) {
    const runId = `run-${i}`;
    for (let d = 1; d <= deltasPerRun; d++) {
      bus.publish("desk.text_delta", {
        threadId: "worker-retention",
        runId,
        role: "worker",
        delta: `chunk-${i}-${d}`,
      });
    }
  }

  const totalPublished = totalRuns * deltasPerRun;
  assert.equal(bus.cursor(), totalPublished, "monotonic SSE cursor tracks total events");
  assert.equal(
    bus.accepts(bus.eventEpoch, 1),
    false,
    "expired cursor outside retention window must be rejected",
  );
  assert.equal(
    bus.accepts(bus.eventEpoch, totalPublished - maxBuffer),
    true,
    "cursor at buffer floor remains accepted",
  );
  assert.equal(
    bus.accepts("wrong-epoch", totalPublished),
    false,
    "mismatched epoch must be rejected",
  );

  const ac = new AbortController();
  const replayed = [];
  const resumeFrom = totalPublished - 10;
  for await (const frame of bus.follow(resumeFrom, ac.signal)) {
    if (frame) replayed.push(frame);
    if (replayed.length === 10) {
      ac.abort();
      break;
    }
  }
  assert.equal(replayed.length, 10, "active window cursor replays exact trailing events");
  assert.equal(replayed[0].id, resumeFrom + 1);
  assert.equal(replayed.at(-1).id, totalPublished);

  console.log(
    `DeskEventBus retention after ${totalRuns} Runs (${totalPublished} events): capped buffer=${maxBuffer}, expired cursor rejected`,
  );
}
