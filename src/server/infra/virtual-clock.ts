import { createClock, type UnrefTimer } from "./timers.js";

interface Timer {
  callback: () => void;
  delay: number;
  due: number;
  repeat: boolean;
}

/** Each caller owns a timeline. Set iteration gives equal deadlines FIFO order. */
export function createDeterministicVirtualClock(
  initialPerfMs = 10_000,
  initialEpochMs = 1_765_800_000_000,
) {
  let now = initialPerfMs;
  const timers = new Set<Timer>();

  function schedule(callback: () => void, ms: number, repeat: boolean): UnrefTimer {
    const delay = Math.max(repeat ? 1 : 0, ms);
    const timer = { callback, delay, repeat, due: now + delay };
    timers.add(timer);
    return { clear: () => timers.delete(timer) };
  }

  function nextTimer() {
    let next: Timer | undefined;
    for (const timer of timers) {
      if (!next || timer.due < next.due) next = timer;
    }
    return next;
  }

  const clock = createClock({
    nowMs: () => Math.round(initialEpochMs + (now - initialPerfMs)),
    nowPerfMs: () => now,
    timer: (callback, delay) => schedule(callback, delay, false),
    interval: (callback, delay) => schedule(callback, delay, true),
  });

  return {
    ...clock,
    pendingDelays: () => Array.from(timers, (timer) => timer.delay),
    nextDelayMs: () => (nextTimer()?.due ?? Infinity) - now,
    advanceByMs(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError("Invalid time step");
      const target = now + ms;
      for (let i = 0; i < 100_000; i++) {
        const next = nextTimer();
        if (!next || next.due > target) {
          now = target;
          return;
        }
        now = next.due;
        if (next.repeat) next.due += next.delay;
        else timers.delete(next);
        next.callback();
      }
      throw new Error("Virtual timer queue failed to converge");
    },
  };
}
