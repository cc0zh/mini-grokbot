import { afterEach, expect, it, vi } from "vitest";
import { createDeskStores } from "./desk-stores.js";

afterEach(() => {
  vi.useRealTimers();
});

function pendingRequests() {
  const requests: Array<(response: Response) => void> = [];
  const stores = createDeskStores(
    () => new Promise<Response>((resolve) => requests.push(resolve)),
    "test",
  );
  return { requests, stores };
}

it("rejects stale worker 404s from an earlier visit to the same thread", async () => {
  const { requests, stores } = pendingRequests();
  stores.selectThread("w");
  const stale = stores.refreshSessionOnly();
  stores.selectThread("secretary");
  stores.selectThread("w");
  requests[0]?.(new Response(null, { status: 404 }));
  await stale;
  expect(stores.sessionCell.get().activeThreadId).toBe("w");
  const current = stores.refreshSessionOnly();
  requests[1]?.(new Response(null, { status: 404 }));
  await current;
  expect(stores.sessionCell.get().activeThreadId).toBe("secretary");
});

it("commits navigation once and exposes stable read-only snapshots", () => {
  const { stores } = pendingRequests();
  let commits = 0;
  const unsubscribe = stores.sessionCell.subscribe(() => commits++);
  stores.enterCoworkerFromSecretary("w");
  expect(commits).toBe(1);
  stores.selectThread("w");
  expect(commits).toBe(2);
  expect(stores.sessionCell.get().returnToSecretary).toBe(false);
  unsubscribe();
  for (const cell of [
    stores.sessionCell,
    stores.liveStreams,
    stores.ui,
    stores.inspector.cell,
    stores.feedback.cell,
    stores.memory.cell,
  ]) {
    expect(cell.get()).toBe(cell.get());
    expect(cell).not.toHaveProperty("set");
  }
});

it("ignores stale snapshot diff failures, including retries against the same file", async () => {
  const { requests, stores } = pendingRequests();
  const preview = { topicId: "p", snapshotId: "s", path: "a", branchLabel: "b" };
  const old = stores.inspector.inspectSnapshotDiff(preview);
  const latest = stores.inspector.inspectSnapshotDiff({ ...preview, against: "live" });
  requests[0]?.(new Response(null, { status: 500 }));
  await old;
  expect(stores.inspector.cell.get().branchDiff?.loading).toBe(true);
  requests[1]?.(new Response(null, { status: 500 }));
  await latest;
  expect(stores.inspector.cell.get().branchDiff?.loading).toBe(false);
});

it("does not publish boot responses after a stop", async () => {
  vi.useFakeTimers();
  const { requests, stores } = pendingRequests();
  const stop = stores.start();
  const memory = stores.memory.cell.get();
  stop();
  requests[0]?.(new Response(null, { status: 500 }));
  requests[1]?.(Response.json({ items: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(stores.feedback.cell.get().bannerError).toBe("");
  expect(stores.memory.cell.get()).toBe(memory);
});

it("resynchronizes memory through the real store in every ordering of three responses", async () => {
  vi.useFakeTimers();
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]) {
    const { requests, stores } = pendingRequests();
    stores.memory.setSearchQuery("A");
    stores.memory.setSearchQuery("B");
    stores.memory.setSearchQuery("A");
    let latestSeen = false;
    for (const i of order) {
      requests[i]?.(
        Response.json({
          items: [
            {
              id: String(i),
              scope: "topic",
              topicId: "t",
              kind: "rule",
              source: "owner",
              summary: "Rule",
              detail: "Detail",
              originMessageId: null,
              status: "active",
              supersededBy: null,
              createdAt: "2026-12-15T00:00:00.000Z",
              updatedAt: "2026-12-15T00:00:00.000Z",
            },
          ],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      latestSeen ||= i === 2;
      expect(
        stores.memory.cell.get().items.map((item) => item.id),
        order.join(),
      ).toEqual(latestSeen ? ["2"] : []);
    }
  }
});

function connectDesk(reset: boolean) {
  const secretary = {
    id: "secretary",
    sessionKind: "secretary",
    name: "秘书",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  const cursors: Array<string | null> = [];
  const calls: string[] = [];
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const stores = createDeskStores(async (input, init) => {
    const path = String(input).split("?")[0];
    const eventEpoch = reset && cursors.length ? "new" : "e";
    const cursor = { eventEpoch, eventCursor: 0 };
    calls.push(String(path));
    switch (path) {
      case "/api/v1/desk":
        return Response.json({
          ...cursor,
          secretary,
          topics: [],
          attentionItems: [],
          runtime: { aiMode: "live", modelId: null },
          supportsVision: false,
        });
      case "/api/v1/desk/sessions/secretary":
        return Response.json({
          ...cursor,
          session: secretary,
          topic: null,
          messages: [],
          attentionItems: [],
          latestRun: null,
        });
      case "/api/v1/desk/memory":
        return Response.json({ items: [] });
      case "/api/v1/desk/events": {
        cursors.push(new Headers(init?.headers).get("last-event-id"));
        if (reset && cursors.length === 1) return new Response(null, { status: 409 });
        return new Response(
          new ReadableStream({
            start(controller) {
              controllers.push(controller);
            },
          }),
        );
      }
      default:
        throw new Error("unexpected request");
    }
  }, "test");
  let id = 0;
  const send = async (event: string, data: object) => {
    const wire = `id: e:${++id}\nevent: desk.${event}\ndata: ${JSON.stringify({ threadId: "secretary", role: "secretary", runId: "current", ...data })}\n\n`;
    controllers.at(-1)?.enqueue(new TextEncoder().encode(wire));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { stores, cursors, calls, send };
}

it("409 refreshes real memory, desk and session slices before resubscribing", async () => {
  vi.useFakeTimers();
  const { stores, cursors, calls } = connectDesk(true);
  const stop = stores.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(cursors).toEqual(["e:0", "new:0"]);
    expect(calls.filter((p) => p.endsWith("/memory"))).toHaveLength(2);
    expect(stores.memory.cell.get().items).toEqual([]);
    expect(stores.sessionCell.get().desk?.eventEpoch).toBe("new");
    expect(stores.sessionCell.get().session?.eventEpoch).toBe("new");
  } finally {
    stop();
  }
});

it("publishes 20 changes only to the live slice and ignores a late finish from another run", async () => {
  vi.useFakeTimers();
  const { stores, calls, send } = connectDesk(false);
  const stop = stores.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await send("run_started", { topicId: null });
    let unrelated = 0;
    let live = 0;
    for (const cell of [
      stores.sessionCell,
      stores.feedback.cell,
      stores.memory.cell,
      stores.inspector.cell,
      stores.ui,
    ])
      cell.subscribe(() => unrelated++);
    stores.liveStreams.subscribe(() => live++);
    const count = calls.length;
    for (let i = 0; i < 20; i++) await send("text_delta", { delta: "x" });
    expect(live).toBe(20);
    expect(unrelated).toBe(0);
    await send("run_finished", {
      runId: "old",
      topicId: null,
      status: "completed",
      blockedToolAttempts: [{ toolName: "old", code: "bad" }],
    });
    expect(stores.liveStreams.get().secretary?.text).toBe("x".repeat(20));
    expect(unrelated).toBe(0);
    expect(calls).toHaveLength(count);
    expect(stores.getAppliedCursor()?.eventCursor).toBe(22);
  } finally {
    stop();
  }
});
