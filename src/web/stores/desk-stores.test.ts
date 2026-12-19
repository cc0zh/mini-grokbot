import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DomHarness, mountDom } from "../dom-test-fixture.js";
import { createDeskApi } from "./desk-api.js";
import type { DeskSseCursor } from "./desk-projection.js";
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

const delta = (id: number, text: string) =>
  `id: e:${id}\r\nevent: desk.text_delta\r\ndata: ${JSON.stringify({
    threadId: "secretary",
    role: "secretary",
    runId: "r",
    delta: text,
  })}\r\n\r\n`;

function connectSse(wire: string, handle?: (text: string, stop: () => void) => void) {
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

function connectDesk(reset: boolean) {
  const iso = "2026-12-15T00:00:00.000Z";
  const secretary = {
    id: "secretary",
    sessionKind: "secretary",
    name: "秘书",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    createdAt: iso,
    updatedAt: iso,
  };
  const worker = {
    id: "w-1",
    sessionKind: "coworker",
    name: "后端同事",
    agentType: "worker",
    topicId: "t-1",
    parentThreadId: null,
    workflowRunId: null,
    dismissedAt: null,
    workerState: "done",
    lastReceipt: null,
    handoffSummary: null,
    taskMeta: null,
    createdAt: iso,
    updatedAt: iso,
  };
  const topic = {
    id: "t-1",
    title: "Topic 1",
    memoryDoc: "",
    capabilityPackIds: ["project_fs"],
    autoDispatch: true,
    workspacePath: null,
    archivedAt: null,
    createdAt: iso,
    updatedAt: iso,
  };
  const attentionItems = [
    {
      id: "att-unread-w1",
      type: "READY_FOR_REVIEW",
      status: "open",
      topicId: "t-1",
      workerSessionId: "w-1",
      createdAt: iso,
      updatedAt: iso,
      resolvedAt: null,
      payload: { summary: "已完成第一轮修改" },
    },
    {
      id: "att-gate-wf",
      type: "NEED_DECISION",
      status: "open",
      topicId: "t-1",
      workerSessionId: null,
      createdAt: iso,
      updatedAt: iso,
      resolvedAt: null,
      payload: { workflowRunId: "wf-1", summary: "请裁决分支" },
    },
  ];
  const cursors: Array<string | null> = [];
  const calls: string[] = [];
  const actions: Array<Record<string, unknown>> = [];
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
          topics: [
            {
              ...topic,
              workers: [
                {
                  ...worker,
                  activeRunId: null,
                },
              ],
              workflowRuns: [],
            },
          ],
          attentionItems,
          runtime: { aiMode: "live", modelId: null },
          supportsVision: false,
        });
      case "/api/v1/desk/sessions/secretary":
        return Response.json({
          ...cursor,
          session: secretary,
          topic: null,
          messages: [],
          attentionItems,
          latestRun: null,
        });
      case "/api/v1/desk/sessions/w-1":
        return Response.json({
          ...cursor,
          session: worker,
          topic,
          messages: [],
          attentionItems,
          latestRun: null,
        });
      case "/api/v1/desk/projects/t-1": {
        const view = new URL(String(input), "http://localhost").searchParams.get("view");
        if (view === "checkpoints") return Response.json({ checkpoints: [] });
        if (view === "workflows") return Response.json({ workflowRuns: [] });
        return Response.json({ entries: [], truncated: false, workspacePath: null });
      }
      case "/api/v1/desk/actions": {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        actions.push(parsed);
        if (parsed.action === "resolve_attention") {
          const target = attentionItems.find((a) => a.id === parsed.attentionId);
          if (target) target.status = "resolved";
          return Response.json({
            attentionItem: target ?? {
              ...attentionItems[0],
              status: "resolved",
            },
          });
        }
        return Response.json({ ok: true });
      }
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
        throw new Error(`unexpected request: ${String(path)}`);
    }
  }, "test");
  let id = 0;
  const send = async (event: string, data: Record<string, unknown>) => {
    const wire = `id: e:${++id}\nevent: desk.${event}\ndata: ${JSON.stringify({
      threadId: "secretary",
      role: "secretary",
      runId: "current",
      ...data,
    })}\n\n`;
    controllers.at(-1)?.enqueue(new TextEncoder().encode(wire));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { stores, cursors, calls, actions, send };
}

describe("src/web/stores/desk-stores & desk-api SSE/StoreCell/isolation invariants", () => {
  it("decodes split UTF-8, deduplicates SSE frames, honors in-frame cancellation, and resyncs on cursor reset", async () => {
    const c1 = connectSse(delta(1, "甲") + delta(1, "甲") + delta(2, "乙"));
    await vi.advanceTimersByTimeAsync(0);
    expect(c1.applied).toEqual(["甲", "乙"]);
    expect(c1.cursor()).toEqual({ eventEpoch: "e", eventCursor: 2 });
    c1.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(c1.cancelled()).toBe(1);

    const c2 = connectSse(delta(1, "1") + delta(2, "2"), (_, stop) => stop());
    await vi.advanceTimersByTimeAsync(0);
    expect(c2.applied).toEqual(["1"]);
    expect(c2.cursor()?.eventCursor).toBe(0);
    expect(c2.cancelled()).toBe(1);

    const c3 = connectSse(delta(1, "ok") + delta(2, "retry"), (text) => {
      if (text === "retry") throw new Error("consumer failed");
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(c3.applied).toEqual(["ok"]);
    expect(c3.cursor()?.eventCursor).toBe(1);
    c3.stop();
    expect(vi.getTimerCount()).toBe(0);

    for (const tail of ["data: nope\n\n", "data: {}\n\n", ": event_cursor_reset\n\n"]) {
      const c4 = connectSse(`id: e:1\nevent: desk.text_delta\n${tail}${delta(2, "stale")}`);
      await vi.advanceTimersByTimeAsync(0);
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
    await vi.advanceTimersByTimeAsync(0);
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
    const api = createDeskApi(async (_, init) => {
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
    }, "test");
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
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toEqual(["中文🧭", "fail"]);
      expect(acknowledged).toEqual([1]);
      release();
      await vi.advanceTimersByTimeAsync(5000);
      expect(headers).toEqual(["e:0", "e:1", "e:2"]);
      expect(received).toEqual(["中文🧭", "fail", "replay"]);
      expect(acknowledged).toEqual([1, 2]);
      expect(vi.getTimerCount()).toBe(0);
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

    vi.useFakeTimers();
    const bootSetup = pendingRequests();
    const stopBoot = bootSetup.stores.start();
    const initialMem = bootSetup.stores.memory.cell.get();
    stopBoot();
    bootSetup.requests[0]?.(new Response(null, { status: 500 }));
    bootSetup.requests[1]?.(Response.json({ items: [] }));
    await vi.advanceTimersByTimeAsync(0);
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
        await vi.advanceTimersByTimeAsync(0);
        latestSeen ||= i === 2;
        expect(
          memSetup.stores.memory.cell.get().items.map((item) => item.id),
          order.join(),
        ).toEqual(latestSeen ? ["2"] : []);
      }
    }
  });

  it("resyncs on 409, isolates per-thread liveStreams strictly between coworker and secretary, and auto-clears plain READY_FOR_REVIEW upon entering worker", async () => {
    vi.useFakeTimers();
    const resyncDesk = connectDesk(true);
    const stopResync = resyncDesk.stores.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(resyncDesk.cursors).toEqual(["e:0", "new:0"]);
      expect(resyncDesk.calls.filter((p) => p.endsWith("/memory"))).toHaveLength(2);
      expect(resyncDesk.stores.sessionCell.get().desk?.eventEpoch).toBe("new");
      expect(resyncDesk.stores.sessionCell.get().session?.eventEpoch).toBe("new");
    } finally {
      stopResync();
    }

    const { stores, actions, send } = connectDesk(false);
    const stop = stores.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Plain READY_FOR_REVIEW is NOT auto-cleared while viewing secretary
      expect(actions).toHaveLength(0);

      // Concurrent streams on secretary and w-1 stay strictly isolated
      await send("run_started", {
        threadId: "secretary",
        role: "secretary",
        runId: "r-sec",
        topicId: null,
      });
      await send("run_started", {
        threadId: "w-1",
        role: "coworker",
        runId: "r-w1",
        topicId: "t-1",
      });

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

      await send("text_delta", {
        threadId: "w-1",
        role: "coworker",
        runId: "r-w1",
        delta: "worker-chunk",
      });
      await send("thinking_delta", {
        threadId: "w-1",
        role: "coworker",
        runId: "r-w1",
        delta: "plan...",
      });
      await send("tool_activity", {
        threadId: "w-1",
        role: "coworker",
        runId: "r-w1",
        topicId: "t-1",
        phase: "started",
        toolName: "read_project_file",
        phrase: "正在读取文件",
        detail: "src/app.ts",
      });
      await send("text_delta", {
        threadId: "secretary",
        role: "secretary",
        runId: "r-sec",
        delta: "sec-chunk",
      });

      expect(live).toBe(4);
      expect(unrelated).toBe(0);
      expect(stores.liveStreams.get()["w-1"]?.text).toBe("worker-chunk");
      expect(stores.liveStreams.get()["w-1"]?.thinking).toBe("plan...");
      expect(stores.liveStreams.get()["w-1"]?.activities).toHaveLength(1);
      expect(stores.liveStreams.get().secretary?.text).toBe("sec-chunk");
      expect(stores.liveStreams.get().secretary?.thinking).toBe("");
      expect(stores.liveStreams.get().secretary?.activities).toEqual([]);

      // Entering w-1 auto-clears ONLY plain READY_FOR_REVIEW (att-unread-w1), leaving workflow NEED_DECISION intact
      stores.enterCoworkerFromSecretary("w-1", "t-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(actions).toEqual([
        {
          action: "resolve_attention",
          attentionId: "att-unread-w1",
          decision: "resolve",
        },
      ]);
    } finally {
      stop();
    }
  });

  it("cycles themeMode light -> dark -> system -> light and synchronizes documentElement[data-theme] and localStorage", async () => {
    let dom: DomHarness | null = null;
    try {
      dom = await mountDom(createElement("div"), { prefersDark: true });
      const { stores } = connectDesk(false);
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
