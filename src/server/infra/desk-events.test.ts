import { describe, expect, it } from "vitest";
import type { DeskSseEvent } from "../../shared/session-protocol.js";
import { DeskEventBus, EventCursorResetError } from "./desk-events.js";

describe("desk-events", () => {
  it("publishes monotonic SSE frames, validates eventEpoch/cursor acceptance, and streams follow updates", async () => {
    const bus = new DeskEventBus();
    expect(bus.cursor()).toBe(0);
    expect(bus.floorCursor()).toBe(0);

    expect(() =>
      bus.publish("desk.text_delta", {
        threadId: "secretary",
        role: "secretary",
        runId: "r",
        delta: "",
      }),
    ).toThrow();
    expect(bus.cursor()).toBe(0);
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

  it("retains exact 4096-frame ring window over 5000 published frames, rejects evicted/wrong-epoch cursors, and replays trailing follow(4990) frames", async () => {
    const bus = new DeskEventBus();
    const totalRuns = 250;
    const deltasPerRun = 20;
    const maxBuffer = 4_096;

    for (let i = 1; i <= totalRuns; i += 1) {
      const runId = `run-${i}`;
      for (let d = 1; d <= deltasPerRun; d += 1) {
        bus.publish("desk.text_delta", {
          threadId: "worker-retention",
          runId,
          role: "coworker",
          delta: `chunk-${i}-${d}`,
        });
      }
    }

    const totalPublished = totalRuns * deltasPerRun;
    expect(totalPublished).toBe(5_000);
    expect(bus.cursor()).toBe(5_000);
    expect(bus.floorCursor()).toBe(totalPublished - maxBuffer);
    expect(bus.accepts(bus.eventEpoch, 1)).toBe(false);
    expect(bus.accepts(bus.eventEpoch, totalPublished - maxBuffer)).toBe(true);
    expect(bus.accepts("wrong-epoch", totalPublished)).toBe(false);

    const acStrict = new AbortController();
    const strictIter = bus.follow(1, acStrict.signal, { strictCursor: true });
    await expect(strictIter.next()).rejects.toBeInstanceOf(EventCursorResetError);
    acStrict.abort();

    const ac = new AbortController();
    const replayed: DeskSseEvent[] = [];
    const resumeFrom = 4_990;
    for await (const frame of bus.follow(resumeFrom, ac.signal)) {
      if (frame) replayed.push(frame);
      if (replayed.length === 10) {
        ac.abort();
        break;
      }
    }
    expect(replayed).toHaveLength(10);
    expect(replayed[0]?.id).toBe(4_991);
    expect(replayed.at(-1)?.id).toBe(5_000);
  });
});
