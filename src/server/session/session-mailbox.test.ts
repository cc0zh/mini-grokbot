import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { createControlledTurnDriver, makeCompletedTurnResult } from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { steerWorkerOp } from "./session-mailbox.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";

it("does not steer an obsolete in-memory handle when SQLite owns a different run", () => {
  const fx = createNarrowRuntimeContextFixture();
  try {
    const topic = fx.ctx.createTopic({
      title: "steer",
      autoDispatch: false,
      capabilityPackIds: [],
    });
    const worker = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "w",
      parentThreadId: "secretary",
      workerState: "running",
    });
    const { runId } = fx.store.startRun({
      threadId: worker.id,
      ownerKind: "system",
      submissionId: "start",
      userText: "original",
    });
    const received: string[] = [];
    function attach(id: string) {
      fx.liveHandles.register({
        threadId: worker.id,
        runId: id,
        epoch: 0,
        controller: new AbortController(),
        steerFn: (text) => {
          received.push(text);
          return true;
        },
      });
    }
    attach("previous");
    expect(steerWorkerOp(fx.ctx, worker.id, "stale")).toMatchObject({
      accepted: false,
      code: "worker_not_running",
    });
    expect(received).toEqual([]);
    attach(runId);
    expect(steerWorkerOp(fx.ctx, worker.id, "valid")).toMatchObject({ accepted: true });
    expect(received).toEqual(["valid"]);
    expect(fx.store.listMessages(worker.id).map((m) => m.text)).toEqual(["original", "valid"]);
  } finally {
    fx.close();
  }
});

it("fences a deferred foreground launch when superseded before the first driver call", async () => {
  const { driver, ordered } = createControlledTurnDriver();
  const fx = createNarrowRuntimeContextFixture({ driver });
  const engine = createSessionTurnEngine(fx.ctx);
  try {
    for (const text of ["first", "second"]) {
      const result = await engine.sendMessage("secretary", { submissionId: text, text });
      expect(result.status).toBe(200);
    }
    await setImmediate();
    expect(ordered.map((turn) => turn.request.runId)).toEqual([
      fx.store.getActiveRunId("secretary"),
    ]);
  } finally {
    for (const turn of ordered) turn.resolve(makeCompletedTurnResult());
    await fx.flushBackground();
    fx.close();
  }
});
