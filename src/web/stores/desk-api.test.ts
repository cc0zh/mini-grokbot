import { afterEach, expect, it, vi } from "vitest";
import { createDeskApi } from "./desk-api.js";
import type { DeskSseCursor } from "./web-projection-kernel.js";

afterEach(() => {
  vi.useRealTimers();
});

const delta = (id: number, text: string) =>
  `id: e:${id}\r\nevent: desk.text_delta\r\ndata: ${JSON.stringify({
    threadId: "secretary",
    role: "secretary",
    runId: "r",
    delta: text,
  })}\r\n\r\n`;

function connect(wire: string, handle?: (text: string, stop: () => void) => void) {
  vi.useFakeTimers();
  let cursor: DeskSseCursor | null = { eventEpoch: "e", eventCursor: 0 };
  const applied: string[] = [];
  const headers: Array<string | null> = [];
  let cancelled = 0;
  let resets = 0;
  const api = createDeskApi(async (_, init) => {
    headers.push(new Headers(init?.headers).get("last-event-id"));
    if (headers.length > 1) return new Response(null, { status: 401 });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = new TextEncoder().encode(wire);
          const split = bytes.findIndex((byte) => byte > 127) + 1;
          if (split > 0) controller.enqueue(bytes.slice(0, split));
          controller.enqueue(bytes.slice(split));
        },
        cancel() {
          cancelled++;
        },
      }),
    );
  }, "test");
  const stop = api.subscribeEvents({
    getCursor: () => cursor,
    setCursor: (next) => {
      cursor = next;
    },
    onEvent(frame) {
      if (frame.event !== "desk.text_delta") throw new Error("unexpected frame");
      const text = frame.data.delta;
      handle?.(text, stop);
      applied.push(text);
    },
    onResyncRequired: () => {
      resets++;
      cursor = { eventEpoch: "new", eventCursor: 7 };
    },
  });
  return {
    stop,
    applied,
    headers,
    cursor: () => cursor,
    cancelled: () => cancelled,
    resets: () => resets,
  };
}

it("decodes split UTF-8, deduplicates frames, and releases even a pending read on unsubscribe", async () => {
  const c = connect(delta(1, "甲") + delta(1, "甲") + delta(2, "乙"));
  await vi.advanceTimersByTimeAsync(0);
  expect(c.applied).toEqual(["甲", "乙"]);
  expect(c.cursor()).toEqual({ eventEpoch: "e", eventCursor: 2 });
  c.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(c.cancelled()).toBe(1);
});

it("honors cancellation inside a frame even when more data is already buffered", async () => {
  const c = connect(delta(1, "1") + delta(2, "2"), (_, stop) => stop());
  await vi.advanceTimersByTimeAsync(0);
  expect(c.applied).toEqual(["1"]);
  expect(c.cancelled()).toBe(1);
});

it("does not acknowledge a failed consumer or leak the reconnect timer", async () => {
  const c = connect(delta(1, "ok") + delta(2, "retry"), (text) => {
    if (text === "retry") throw new Error("consumer failed");
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(c.applied).toEqual(["ok"]);
  expect(c.cursor()?.eventCursor).toBe(1);
  c.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["data: nope\n\n", "data: {}\n\n", ": event_cursor_reset\n\n"])(
  "discards the remaining stream and reconnects from a fresh snapshot on %s",
  async (tail) => {
    const c = connect(`id: e:1\nevent: desk.text_delta\n${tail}${delta(2, "stale")}`);
    await vi.advanceTimersByTimeAsync(0);
    c.stop();
    expect(c.applied).toEqual([]);
    expect(c.resets()).toBe(1);
    expect(c.cancelled()).toBe(1);
    expect(c.headers).toEqual(["e:0", "new:7"]);
  },
);
