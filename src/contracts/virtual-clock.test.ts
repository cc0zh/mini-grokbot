import { describe, expect, it } from "vitest";
import { startUnrefInterval, startUnrefTimer } from "./timers.js";
import { createDeterministicVirtualClock } from "./virtual-clock.js";

describe("createDeterministicVirtualClock & UnrefTimer", () => {
  it("drives startUnrefTimer and startUnrefInterval deterministically and restores globals", () => {
    const clock = createDeterministicVirtualClock(1_000);
    const events: string[] = [];
    clock.install();
    try {
      const onceTimer = startUnrefTimer(() => events.push(`once@${clock.nowPerfMs()}`), 250);
      const cancelled = startUnrefTimer(() => events.push("cancelled"), 100);
      const interval = startUnrefInterval(() => events.push(`tick@${clock.nowPerfMs()}`), 200);
      cancelled.clear();
      clock.advanceByMs(500);
      interval.clear();
      onceTimer.clear();
      clock.advanceByMs(500);
    } finally {
      clock.uninstall();
    }
    expect(events).toEqual(["tick@1200", "once@1250", "tick@1400"]);
  });
});
