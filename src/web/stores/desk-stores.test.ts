import { setImmediate as nextTurn } from "node:timers/promises";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { createDeskFixture } from "../../server/http/desk-service-fixture.js";
import { type DomHarness, mountDom } from "../dom-test-fixture.js";
import { createDeskApi } from "./desk-api.js";
import type { DeskSseCursor } from "./desk-projection.js";
import { createDeskStores } from "./desk-stores.js";

function pendingRequests() {
  const requests: Array<(response: Response) => void> = [];
  const stores = createDeskStores(
    () => new Promise<Response>((resolve) => requests.push(resolve)),
    "test",
  );
  return { requests, stores };
}

const delta = (id: number, text: string) =>
  `id: e:${id}\r\nevent: desk.text_delta\r\ndata: ${JSON.stringify({
    threadId: "secretary",
    role: "secretary",
    runId: "r",
    delta: text,
  })}\r\n\r\n`;

function connectSse(wire: string, handle?: (text: string, stop: () => void) => void) {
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

describe("src/web/stores/desk-stores & desk-api SSE/StoreCell/isolation invariants", () => {
  it("decodes split UTF-8, deduplicates SSE frames, honors in-frame cancellation, and resyncs on cursor reset", async () => {
    const c1 = connectSse(delta(1, "甲") + delta(1, "甲") + delta(2, "乙"));
    await nextTurn();
    expect(c1.applied).toEqual(["甲", "乙"]);
    expect(c1.cursor()).toEqual({ eventEpoch: "e", eventCursor: 2 });
    c1.stop();
    await nextTurn();
    expect(c1.cancelled()).toBe(1);

    const c2 = connectSse(delta(1, "1") + delta(2, "2"), (_, stop) => stop());
    await nextTurn();
    expect(c2.applied).toEqual(["1"]);
    expect(c2.cursor()?.eventCursor).toBe(0);
    expect(c2.cancelled()).toBe(1);

    const c3 = connectSse(delta(1, "ok") + delta(2, "retry"), (text) => {
      if (text === "retry") throw new Error("consumer failed");
    });
    await nextTurn();
    expect(c3.applied).toEqual(["ok"]);
    expect(c3.cursor()?.eventCursor).toBe(1);
    c3.stop();
    await nextTurn();
    expect(c3.headers).toEqual(["e:0"]);

    for (const tail of ["data: nope\n\n", "data: {}\n\n", ": event_cursor_reset\n\n"]) {
      const c4 = connectSse(`id: e:1\nevent: desk.text_delta\n${tail}${delta(2, "stale")}`);
      await nextTurn();
      c4.stop();
      expect(c4.applied).toEqual([]);
      expect(c4.resets()).toBe(1);
      expect(c4.headers).toEqual(["e:0", "new:7"]);
    }
  });

  it("orders reset comments with data and resumes only after an async consumer acknowledges a valid frame", async () => {
    const reset = connectSse(
      `${delta(1, "before")}: event_cursor_reset\r\n\r\n${delta(2, "after")}`,
    );
    await nextTurn();
    expect(reset.applied).toEqual(["before"]);
    expect(reset.headers).toEqual(["e:0", "new:7"]);
    expect(reset.resets()).toBe(1);
    reset.stop();

    let cursor: DeskSseCursor | null = { eventEpoch: "e", eventCursor: 0 };
    const headers: Array<string | null> = [];
    const received: string[] = [];
    const acknowledged: number[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const multiline = delta(1, "中文🧭").replace(',"role"', ',\r\ndata: "role"');
    const wires = [
      `\uFEFF: connected\r\n\r\n${multiline}${delta(2, "fail")}${delta(3, "stale")}`,
      delta(1, "duplicate") +
        "id: e:99\nevent: unknown\ndata: {}\n\n" +
        delta(2, "replay").replaceAll("\r\n", "\r") +
        delta(3, "partial").trimEnd(),
    ];
    const api = createDeskApi(
      async (_, init) => {
        headers.push(new Headers(init?.headers).get("last-event-id"));
        const wire = wires.shift();
        if (!wire) return new Response(null, { status: 401 });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const byte of new TextEncoder().encode(wire))
                controller.enqueue(Uint8Array.of(byte));
              controller.close();
            },
          }),
        );
      },
      "test",
      async () => {},
    );
    const stop = api.subscribeEvents({
      getCursor: () => cursor,
      setCursor(next) {
        cursor = next;
        if (next) acknowledged.push(next.eventCursor);
      },
      async onEvent(frame) {
        if (frame.event !== "desk.text_delta") throw new Error("unexpected frame");
        received.push(frame.data.delta);
        if (frame.data.delta === "fail") {
          await gate;
          throw new Error("async consumer failed");
        }
      },
      onResyncRequired() {
        throw new Error("unexpected resync");
      },
    });
    try {
      await nextTurn();
      expect(received).toEqual(["中文🧭", "fail"]);
      expect(acknowledged).toEqual([1]);
      release();
      await nextTurn();
      expect(headers).toEqual(["e:0", "e:1", "e:2"]);
      expect(received).toEqual(["中文🧭", "fail", "replay"]);
      expect(acknowledged).toEqual([1, 2]);
      expect(wires).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it("rejects stale worker 404s, enforces read-only StoreCell encapsulation, fences stale diffs/boot, and converges out-of-order memory searches", async () => {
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

    const diffSetup = pendingRequests();
    const preview = { topicId: "p", snapshotId: "s", path: "a", branchLabel: "b" };
    const oldDiff = diffSetup.stores.inspector.inspectSnapshotDiff(preview);
    const latestDiff = diffSetup.stores.inspector.inspectSnapshotDiff({
      ...preview,
      against: "live",
    });
    diffSetup.requests[0]?.(new Response(null, { status: 500 }));
    await oldDiff;
    expect(diffSetup.stores.inspector.cell.get().branchDiff?.loading).toBe(true);
    diffSetup.requests[1]?.(new Response(null, { status: 500 }));
    await latestDiff;
    expect(diffSetup.stores.inspector.cell.get().branchDiff?.loading).toBe(false);

    const bootSetup = pendingRequests();
    const stopBoot = bootSetup.stores.start();
    const initialMem = bootSetup.stores.memory.cell.get();
    stopBoot();
    bootSetup.requests[0]?.(new Response(null, { status: 500 }));
    bootSetup.requests[1]?.(Response.json({ items: [] }));
    await nextTurn();
    expect(bootSetup.stores.feedback.cell.get().bannerError).toBe("");
    expect(bootSetup.stores.memory.cell.get()).toBe(initialMem);

    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      const memSetup = pendingRequests();
      memSetup.stores.memory.setSearchQuery("A");
      memSetup.stores.memory.setSearchQuery("B");
      memSetup.stores.memory.setSearchQuery("A");
      let latestSeen = false;
      for (const i of order) {
        memSetup.requests[i]?.(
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
        await nextTurn();
        latestSeen ||= i === 2;
        expect(
          memSetup.stores.memory.cell.get().items.map((item) => item.id),
          order.join(),
        ).toEqual(latestSeen ? ["2"] : []);
      }
    }
  });

  it("resyncs from real snapshots after the service restarts with a new SSE epoch", async () => {
    const original = createDeskFixture();
    const replacement = createDeskFixture();
    const cursors: Array<string | null> = [];
    const stores = createDeskStores(async (input, init) => {
      if (String(input).endsWith("/events"))
        cursors.push(new Headers(init?.headers).get("last-event-id"));
      return (cursors.length ? replacement : original).request(input, init);
    }, original.token);
    const stop = stores.start();
    try {
      await expect.poll(() => cursors.length).toBe(2);
      expect(cursors).toEqual([
        `${original.events.eventEpoch}:0`,
        `${replacement.events.eventEpoch}:0`,
      ]);
      expect(
        replacement.requests.filter((r) => r.url.pathname.endsWith("/events")).map((r) => r.status),
      ).toEqual([409, 200]);
      expect(stores.sessionCell.get().desk?.eventEpoch).toBe(replacement.events.eventEpoch);
      expect(stores.sessionCell.get().session?.eventEpoch).toBe(replacement.events.eventEpoch);
    } finally {
      stop();
    }
  });

  it("isolates concurrent worker streams and clears only the worker's plain review card", async () => {
    const fx = createDeskFixture();
    const topic = fx.store.createTopic({ title: "Topic 1" });
    const worker = fx.store.createWorkerSession({
      topicId: topic.id,
      id: "w-1",
      name: "后端同事",
      workerState: "done",
    });
    const review = fx.store.createAttentionItem({
      topicId: topic.id,
      workerSessionId: worker.id,
      type: "READY_FOR_REVIEW",
      payload: { summary: "已完成第一轮修改" },
    });
    const decision = fx.store.createAttentionItem({
      topicId: topic.id,
      type: "NEED_DECISION",
      payload: { workflowRunId: "wf-1", summary: "请裁决分支" },
    });
    const stores = createDeskStores(fx.request, fx.token);
    const stop = stores.start();
    try {
      await expect
        .poll(() => fx.requests.some((r) => r.url.pathname.endsWith("/events")))
        .toBe(true);
      expect(fx.actions).toHaveLength(0);
      const sec = { threadId: "secretary", role: "secretary", runId: "r-sec" } as const;
      const coworker = { threadId: worker.id, role: "coworker", runId: "r-w1" } as const;
      fx.events.publish("desk.run_started", { ...sec, topicId: null });
      fx.events.publish("desk.run_started", { ...coworker, topicId: topic.id });
      await nextTurn();

      let unrelated = 0;
      let live = 0;
      for (const cell of [
        stores.sessionCell,
        stores.feedback.cell,
        stores.memory.cell,
        stores.inspector.cell,
        stores.ui,
      ]) {
        cell.subscribe(() => unrelated++);
      }
      stores.liveStreams.subscribe(() => live++);

      fx.events.publish("desk.text_delta", { ...coworker, delta: "worker-chunk" });
      fx.events.publish("desk.thinking_delta", { ...coworker, delta: "plan..." });
      fx.events.publish("desk.tool_activity", {
        ...coworker,
        topicId: topic.id,
        phase: "started",
        toolName: "read_project_file",
        phrase: "正在读取文件",
        detail: "src/app.ts",
      });
      fx.events.publish("desk.text_delta", { ...sec, delta: "sec-chunk" });
      await nextTurn();
      expect(live).toBe(4);
      expect(unrelated).toBe(0);
      expect(stores.liveStreams.get()["w-1"]?.text).toBe("worker-chunk");
      expect(stores.liveStreams.get()["w-1"]?.thinking).toBe("plan...");
      expect(stores.liveStreams.get()["w-1"]?.activities).toHaveLength(1);
      expect(stores.liveStreams.get().secretary?.text).toBe("sec-chunk");
      expect(stores.liveStreams.get().secretary?.thinking).toBe("");
      expect(stores.liveStreams.get().secretary?.activities).toEqual([]);

      stores.enterCoworkerFromSecretary(worker.id, topic.id);
      await expect
        .poll(() => fx.actions)
        .toEqual([{ action: "resolve_attention", attentionId: review.id, decision: "resolve" }]);
      expect(fx.store.getAttentionItem(review.id)?.status).toBe("resolved");
      expect(fx.store.getAttentionItem(decision.id)?.status).toBe("open");
    } finally {
      stop();
    }
  });

  it("cycles themeMode light -> dark -> system -> light and synchronizes documentElement[data-theme] and localStorage", async () => {
    let dom: DomHarness | null = null;
    try {
      dom = await mountDom(createElement("div"), { prefersDark: true });
      const fx = createDeskFixture();
      const stores = createDeskStores(fx.request, fx.token);
      const stop = stores.start();
      try {
        await dom.flush(2);
        // Default themeMode is "light"
        expect(stores.ui.get().themeMode).toBe("light");
        expect(dom.doc.documentElement.dataset.theme).toBe("light");
        expect(dom.win.localStorage.getItem("desk.theme.mode.v1")).toBe("light");

        // Cycle 1: light -> dark
        stores.cycleTheme();
        expect(stores.ui.get().themeMode).toBe("dark");
        expect(dom.doc.documentElement.dataset.theme).toBe("dark");
        expect(dom.doc.documentElement.classList.contains("dark")).toBe(true);
        expect(dom.win.localStorage.getItem("desk.theme.mode.v1")).toBe("dark");

        // Cycle 2: dark -> system (prefersDark: true => resolved "dark")
        stores.cycleTheme();
        expect(stores.ui.get().themeMode).toBe("system");
        expect(dom.doc.documentElement.dataset.theme).toBe("dark");
        expect(dom.win.localStorage.getItem("desk.theme.mode.v1")).toBe("system");

        // Cycle 3: system -> light
        stores.cycleTheme();
        expect(stores.ui.get().themeMode).toBe("light");
        expect(dom.doc.documentElement.dataset.theme).toBe("light");
        expect(dom.doc.documentElement.classList.contains("dark")).toBe(false);
      } finally {
        stop();
      }
    } finally {
      if (dom) await dom.cleanup();
    }
  });
});
