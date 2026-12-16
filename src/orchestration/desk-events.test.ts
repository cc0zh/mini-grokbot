import { describe, expect, it } from "vitest";
import { DeskEventBus, EventCursorResetError } from "./desk-events.js";

describe("desk-events", () => {
  it("publishes monotonic SSE frames, validates eventEpoch/cursor acceptance, and streams follow updates", async () => {
    const bus = new DeskEventBus();
    expect(bus.cursor()).toBe(0);
    expect(bus.floorCursor()).toBe(0);

    const f1 = bus.publish("desk.updated", {
      reason: "topic_created",
      topicId: "top_1",
      threadId: null,
      workerSessionId: null,
      attentionItemId: null,
    });
    expect(f1.id).toBe(1);
    expect(bus.accepts(bus.eventEpoch, 1)).toBe(true);
    expect(bus.accepts("wrong-epoch", 1)).toBe(false);
    expect(bus.accepts(bus.eventEpoch, 2)).toBe(false);

    const ac = new AbortController();
    const iter = bus.follow(0, ac.signal);
    const first = await iter.next();
    expect(first.value?.id).toBe(1);

    const secondPromise = iter.next();
    bus.publish("desk.updated", {
      reason: "worker_updated",
      topicId: "top_1",
      threadId: "ws_1",
      workerSessionId: "ws_1",
      attentionItemId: null,
    });
    const second = await secondPromise;
    expect(second.value?.id).toBe(2);
    ac.abort();
  });

  it("evicts frames beyond ring buffer capacity and throws EventCursorResetError under strictCursor", async () => {
    const bus = new DeskEventBus();
    for (let i = 0; i < 4_105; i += 1) {
      bus.publish("desk.updated", {
        reason: "topic_updated",
        topicId: "top_1",
        threadId: null,
        workerSessionId: null,
        attentionItemId: null,
      });
    }
    expect(bus.floorCursor()).toBeGreaterThan(0);
    expect(bus.accepts(bus.eventEpoch, 0)).toBe(false);

    const ac = new AbortController();
    const strictIter = bus.follow(0, ac.signal, { strictCursor: true });
    await expect(strictIter.next()).rejects.toBeInstanceOf(EventCursorResetError);
    ac.abort();
  });
});
