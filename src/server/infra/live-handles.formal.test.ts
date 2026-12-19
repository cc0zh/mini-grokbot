import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { LiveHandleRegistry } from "./live-handles.js";
import { makeRng } from "./pbt-test-fixture.js";
import { createDeterministicVirtualClock } from "./virtual-clock.js";

// One thread, monotonically numbered runs. An abort listener may synchronously
// publish one more run. Old finally blocks and watchdog ticks can arrive late.
const events = ["start", "startWithRestart", "stop", "finish", "lateFinish", "tick"] as const;
type Event = (typeof events)[number];

function replay(trace: Event[]) {
  const handles = new LiveHandleRegistry();
  const clock = createDeterministicVirtualClock();
  const restartOnAbort = new Set<number>();
  const aborted: number[] = [];
  let serial = 0;
  function launch(restart: boolean) {
    const id = ++serial;
    if (restart) restartOnAbort.add(id);
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => {
      aborted.push(id);
      if (restart) launch(false);
    });
    const watchdog = clock.timer(() => handles.abort("t"), 2);
    handles.register({
      threadId: "t",
      runId: String(id),
      epoch: id,
      controller,
      steerFn: (text) => text === String(id),
      disposeTimer: watchdog.clear,
    });
  }
  function step(event: Event) {
    const previous = handles.get("t");
    const old = previous?.epoch;
    const last = serial;
    const starting = event === "start" || event === "startWithRestart";
    const finishing = event === "finish" || event === "lateFinish";
    const released = event === "finish" ? old : last - 1;
    const due = event === "tick" && clock.nextDelayMs() === 1;
    if (starting) launch(event === "startWithRestart");
    else if (event === "stop") handles.abort("t");
    else if (finishing) handles.release("t", String(released));
    else clock.advanceByMs(1);

    const current = handles.get("t");
    const cancelled = old !== undefined && (starting || event === "stop" || due);
    const restarted = cancelled && restartOnAbort.has(old);
    // A synchronous restart cancels the just-published run. It too may restart once.
    const extra = restarted ? (event === "startWithRestart" ? 2 : 1) : 0;
    assert.equal(serial - last, Number(starting) + extra);
    const expectedAborts = cancelled ? [old] : [];
    if (starting && restarted) expectedAborts.push(last + 1);
    if (extra === 2) expectedAborts.push(last + 2);
    assert.deepEqual(aborted.splice(0), expectedAborts);
    if (previous) assert.equal(previous.signal.aborted, cancelled);
    if (starting || restarted) assert.equal(current?.epoch, serial);
    else if (cancelled || (finishing && old === released)) assert.equal(current, undefined);
    else assert.equal(current?.epoch, old);

    const active = String(current?.epoch);
    assert.equal(handles.trySteer("t", String(serial - 1), active), false);
    assert.equal(handles.trySteer("t", active, active), Boolean(current));
    assert.deepEqual(clock.pendingDelays(), current ? [2] : []);
  }
  try {
    for (const event of trace) step(event);
    return clock.pendingDelays().length;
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
