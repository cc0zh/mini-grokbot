import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { LiveHandleRegistry } from "./live-handles.js";
import { makeRng } from "./pbt-test-fixture.js";

// One thread, monotonically numbered runs. An abort listener may synchronously
// publish one more run. Old finally blocks and watchdog ticks can arrive late.
const events = ["start", "startWithRestart", "stop", "finish", "lateFinish", "tick"] as const;
type Event = (typeof events)[number];

function replay(trace: Event[]) {
  const handles = new LiveHandleRegistry();
  const timers = new Map<number, number>();
  const restarted = new Set<number>();
  const aborted: number[] = [];
  const cancellations: number[] = [];
  let now = 0;
  let serial = 0;
  let expected = 0;
  let deadline = 0;
  function launch(restart: boolean) {
    const id = ++serial;
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => {
      aborted.push(id);
      if (restart) launch(false);
    });
    timers.set(id, now + 2);
    handles.register({
      threadId: "t",
      runId: String(id),
      epoch: id,
      controller,
      steerFn: (text) => text === String(id),
      disposeTimer: () => {
        timers.delete(id);
      },
    });
  }
  let nextId = 0;
  function transition(start: boolean, restart = false) {
    const old = expected;
    expected = start ? ++nextId : 0;
    if (restart) restarted.add(expected);
    if (old) {
      cancellations.push(old);
      if (restarted.has(old)) transition(true);
    }
    deadline = now + 2;
  }
  function step(event: Event) {
    if (event === "start" || event === "startWithRestart") {
      transition(true, event === "startWithRestart");
      launch(event === "startWithRestart");
    } else if (event === "stop") {
      transition(false);
      handles.abort("t");
    } else if (event === "tick") {
      now++;
      if (expected && now === deadline) transition(false);
      for (const [id, due] of [...timers]) {
        if (now === due && handles.get("t")?.epoch === id) handles.abort("t");
      }
    } else {
      const id = event === "finish" ? expected : nextId - 1;
      if (id === expected) expected = 0;
      handles.release("t", String(id));
    }
    assert.equal(handles.get("t")?.epoch ?? 0, expected);
    const active = String(expected);
    assert.equal(handles.trySteer("t", String(expected - 1), active), false);
    assert.equal(handles.trySteer("t", active, active), Boolean(expected));
    assert.deepEqual([...timers.keys()], expected ? [expected] : []);
    assert.deepEqual(aborted, cancellations);
  }
  try {
    for (const event of trace) step(event);
    return timers.size;
  } catch (cause) {
    throw new Error(trace.join(" → "), { cause });
  }
}

describe("live handles under synchronous abort and delayed cleanup", () => {
  it("explores all bounded schedules in increasing length", () => {
    function visit(prefix: Event[], remaining: number) {
      if (remaining === 0) {
        replay(prefix);
        return;
      }
      for (const e of events) visit([...prefix, e], remaining - 1);
    }
    const bound = process.env.FORMAL_FULL === "1" ? 6 : 4;
    for (let length = 1; length <= bound; length++) visit([], length);
  });

  it("drains every watchdog under fair ticks (seed 0x17c0)", () => {
    const rng = makeRng(0x17c0);
    for (let i = 0; i < 64; i++) {
      const random = Array.from(
        { length: 32 },
        () => events[Math.floor(rng() * events.length)] ?? "tick",
      );
      assert.equal(replay([...random, "tick", "tick", "tick", "tick"]), 0);
    }
  });
});
