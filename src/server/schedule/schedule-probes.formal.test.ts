import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { runDueSchedulesOp, runScheduleWithContextOp } from "./schedule-runner.js";
import { getScheduleStore } from "./schedule-store.js";

function delayedProbe() {
  let resolve!: (value: Record<string, string>) => void;
  const promise = new Promise<Record<string, string>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Event = "A" | "B" | "pause" | "cancelA" | "manual";

function* orders(prefix: Event[], remaining: Event[], length: number): Generator<Event[]> {
  if (prefix.length === length) {
    if (prefix.includes("A") && prefix.includes("B")) yield prefix;
    return;
  }
  for (const e of remaining)
    yield* orders(
      [...prefix, e],
      remaining.filter((r) => r !== e),
      length,
    );
}

// Two polls have read the same due row. Deliver each probe exactly once in
// either order. The user can pause, cancel poll A, or explicitly run once.
async function replay(trace: Event[]) {
  const clock = createDeterministicVirtualClock();
  clock.install();
  const fx = createNarrowRuntimeContextFixture();
  try {
    const topic = fx.ctx.createTopic({ title: "poll", autoDispatch: false });
    const schedules = getScheduleStore(fx.store);
    const task = schedules.create({
      topicId: topic.id,
      taskPrompt: "inspect",
      kind: "recurring",
      cronExpr: "every:1h",
      nextRunAt: new Date(Date.now()).toISOString(),
    });
    const cancel = new AbortController();
    function poll(signal?: AbortSignal) {
      const response = delayedProbe();
      const done = runDueSchedulesOp(fx.ctx, {
        externalProbe: { probe: () => response.promise },
        ...(signal && { signal }),
      });
      return async (source: string) => {
        response.resolve({ source });
        await done;
      };
    }
    const finish = { A: poll(cancel.signal), B: poll() };
    let active = true,
      consumed = false,
      cancelledA = false,
      commits = 0;
    for (const event of trace) {
      clock.advanceByMs(5);
      if (event === "pause") {
        active = false;
        schedules.updateStatus(task.id, "paused");
      } else if (event === "cancelA") {
        cancelledA = true;
        cancel.abort();
      } else if (event === "manual") {
        if (active) {
          commits++;
          consumed = true;
        }
        await runScheduleWithContextOp(fx.ctx, task.id, { digestInput: "explicit run" });
      } else {
        if (active && !consumed && !(event === "A" && cancelledA)) {
          commits++;
          consumed = true;
        }
        await finish[event](event);
      }
      assert.equal(fx.store.listAttentionItems({ topicId: topic.id }).length, commits);
      const current = schedules.getById(task.id);
      assert.equal(current?.status, active ? "active" : "paused");
      assert.equal(current?.lastRunAt !== null, consumed);
    }
  } catch (cause) {
    throw new Error(`poll A + B → ${trace.join(" → ")}`, { cause });
  } finally {
    fx.close();
    clock.uninstall();
  }
}

describe("schedule probe ordering", () => {
  it("commits at most one poll per due slot, and keeps explicit runs independent", async () => {
    const alphabet: Event[] = ["A", "B", "pause", "cancelA", "manual"];
    const bound = process.env.FORMAL_FULL === "1" ? 5 : 3;
    for (let n = 2; n <= bound; n++)
      for (const trace of orders([], alphabet, n)) await replay(trace);
  });

  it("never touches a closed connection after awaiting an external probe", async () => {
    const fx = createNarrowRuntimeContextFixture();
    const topic = fx.ctx.createTopic({ title: "shutdown" });
    const schedules = getScheduleStore(fx.store);
    schedules.create({
      topicId: topic.id,
      taskPrompt: "late",
      kind: "once",
      runAt: "2020-01-01T00:00:00.000Z",
    });
    const response = delayedProbe();
    const poll = runDueSchedulesOp(fx.ctx, { externalProbe: { probe: () => response.promise } });
    fx.close();
    response.resolve({ source: "late" });
    await expect(poll).resolves.toBeUndefined();
    expect(fx.delegatedSpawns).toHaveLength(0);
  });
});
