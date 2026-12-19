import { expect, it } from "vitest";
import { createDeterministicVirtualClock } from "./virtual-clock.js";

it("keeps concurrent timelines independent and fires tied deadlines in order", () => {
  const a = createDeterministicVirtualClock(1000, 5000);
  const b = createDeterministicVirtualClock(2000, 8000);
  const events: string[] = [];
  a.timer(() => events.push("cancelled"), 100).clear();
  const interval = a.interval(() => events.push(`tick@${a.nowPerfMs()}`), 200);
  a.timer(() => {
    events.push(`once@${a.nowMs()}`);
    interval.clear();
  }, 400);
  b.timer(() => events.push(`b@${b.nowMs()}`), 50);
  a.advanceByMs(1000);
  expect(events).toEqual(["tick@1200", "tick@1400", "once@5400"]);
  expect(a.nextDelayMs()).toBe(Infinity);
  expect(b.nextDelayMs()).toBe(50);
  b.advanceByMs(50);
  expect(events.at(-1)).toBe("b@8050");
});

it("wakes only due sleeps and clears a cancelled deadline immediately", async () => {
  const clock = createDeterministicVirtualClock();
  const stop = new AbortController();
  const first = clock.sleep(10, stop.signal);
  const second = clock.sleep(20, stop.signal);
  clock.advanceByMs(10);
  await expect(first).resolves.toBe(true);
  expect(clock.nextDelayMs()).toBe(10);
  stop.abort();
  await expect(second).resolves.toBe(false);
  await expect(clock.sleep(0, stop.signal)).resolves.toBe(false);
  expect(clock.nextDelayMs()).toBe(Infinity);
});
