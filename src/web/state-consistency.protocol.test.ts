import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DecisionCard,
  Message,
  Run,
  Schedule,
  SseEvent,
  Thread,
  Topic,
} from "../shared/protocol.js";
import type { BootstrapState } from "./api.js";
import {
  INITIAL_STATE,
  reconcileBootstrapState,
  reconcileThreadMessages,
  reduceSseEvent,
  type WorkbenchState,
} from "./store.js";
import { useWorkbench } from "./useWorkbench.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const TEST_TOKEN = "web-protocol8-token";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

// ---------------------------------------------------------------------------
// Pure in-memory fixtures & controllable fake EventSource + fetch
// ---------------------------------------------------------------------------

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTopic(id: string, title: string, now = 1_000): Topic {
  return {
    id,
    title,
    workspacePath: `/workspace/${id}`,
    createdAt: now,
    updatedAt: now,
  };
}

function makeThread(
  id: string,
  topicId: string,
  title: string,
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    topicId,
    parentThreadId: null,
    title,
    defaultPolicy: {},
    model: null,
    worktreePath: null,
    baseRef: null,
    headRef: null,
    compactedSummary: null,
    compactedBeforeId: null,
    todos: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeMessage(
  id: number,
  threadId: string,
  role: Message["role"],
  text: string,
  overrides: Partial<Message> = {},
): Message {
  return {
    id,
    threadId,
    runId: null,
    role,
    content: { text },
    checkpointRef: null,
    rewoundAt: null,
    createdAt: 1_000,
    ...overrides,
  };
}

function makeRun(
  id: string,
  threadId: string,
  status: Run["status"],
  overrides: Partial<Run> = {},
): Run {
  return {
    id,
    threadId,
    status,
    policy: {},
    decision: null,
    usage: null,
    error: null,
    startedAt: 1_000,
    finishedAt: status === "running" || status === "waiting_decision" ? null : 1_100,
    ...overrides,
  };
}

function makeSchedule(id: string, topicId: string, title: string): Schedule {
  return {
    id,
    topicId,
    threadId: null,
    title,
    prompt: "ping",
    policy: {},
    kind: "interval",
    intervalMs: 60_000,
    cronExpr: null,
    timeZone: null,
    nextRunAt: 61_000,
    lastWorkspaceDigest: null,
    lastRunAt: null,
    enabled: true,
    onlyOnWorkspaceChange: false,
    probeType: null,
    probeConfig: null,
    createdAt: 1_000,
  };
}

function sortById<T extends { id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.id.localeCompare(b.id));
}

function computePendingCountByThread(state: WorkbenchState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const run of Object.values(state.runsById)) {
    if (run.status === "waiting_decision") {
      counts[run.threadId] = (counts[run.threadId] ?? 0) + 1;
    }
  }
  return counts;
}

interface FakeServerSnapshot {
  topics: Topic[];
  threads: Thread[];
  schedules: Schedule[];
  messagesByThread: Record<string, Message[]>;
  runsByThread: Record<string, Run[]>;
}

function toBootstrap(server: FakeServerSnapshot): BootstrapState {
  const activeRuns = Object.values(server.runsByThread)
    .flat()
    .filter((r) => r.status === "running" || r.status === "waiting_decision");
  return {
    topics: [...server.topics],
    threads: [...server.threads],
    activeRuns,
    schedules: [...server.schedules],
    globalMemory: {
      globalRules: "",
      workspaceRules: "",
      globalMemory: "",
      workspaceMemory: "",
      fingerprint: "fp_test",
    },
  };
}

function assertConvergedWithModel(
  clientState: WorkbenchState,
  server: FakeServerSnapshot,
  threadId: string,
): void {
  expect(sortById(clientState.topics)).toEqual(sortById(server.topics));
  expect(sortById(clientState.threads)).toEqual(sortById(server.threads));
  expect(sortById(clientState.schedules)).toEqual(sortById(server.schedules));
  expect(clientState.messagesByThread[threadId] ?? []).toEqual(
    server.messagesByThread[threadId] ?? [],
  );

  const clientThreadRuns = Object.values(clientState.runsById)
    .filter((r) => r.threadId === threadId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const serverThreadRuns = [...(server.runsByThread[threadId] ?? [])].sort(
    (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );
  expect(clientThreadRuns).toEqual(serverThreadRuns);

  const expectedPending: Record<string, number> = {};
  for (const run of Object.values(server.runsByThread).flat()) {
    if (run.status === "waiting_decision") {
      expectedPending[run.threadId] = (expectedPending[run.threadId] ?? 0) + 1;
    }
  }
  expect(computePendingCountByThread(clientState)).toEqual(expectedPending);

  const hasRunning = Object.values(server.runsByThread)
    .flat()
    .some((r) => r.status === "running");
  if (!hasRunning) {
    expect(clientState.streamingTextByRun).toEqual({});
    expect(clientState.activeToolsByRun).toEqual({});
  }
}

function installFakeEventSource() {
  type Listener = (ev: MessageEvent<string>) => void;
  const instances: FakeEventSource[] = [];

  class FakeEventSource {
    onopen: (() => void) | null = null;
    private readonly listeners = new Map<string, Set<Listener>>();
    connected = true;

    constructor(_url: string) {
      instances.push(this);
      queueMicrotask(() => {
        if (this.connected) this.onopen?.();
      });
    }

    addEventListener(type: string, cb: Listener) {
      const set = this.listeners.get(type) ?? new Set<Listener>();
      set.add(cb);
      this.listeners.set(type, set);
    }

    emit(event: SseEvent) {
      if (!this.connected) return;
      const handlers = this.listeners.get(event.type);
      if (!handlers) return;
      const payload = JSON.stringify(event);
      for (const handler of handlers) {
        handler({ data: payload } as MessageEvent<string>);
      }
    }

    disconnect() {
      this.connected = false;
    }

    reconnect() {
      this.connected = true;
      this.onopen?.();
    }

    close() {
      this.connected = false;
    }
  }

  const orig = (globalThis as Record<string, unknown>).EventSource;
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  cleanups.push(() => {
    for (const es of instances) es.close();
    (globalThis as Record<string, unknown>).EventSource = orig;
  });

  return {
    getLatest: () => instances[instances.length - 1],
  };
}

function createFakeApiFetch(
  server: FakeServerSnapshot,
  opts?: {
    onRewind?: (threadId: string, messageId: number) => void;
    interceptor?: (
      url: string,
      init: RequestInit | undefined,
      next: () => Promise<Response>,
    ) => Promise<Response>;
  },
): typeof fetch {
  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    const runNext = async (): Promise<Response> => {
      const parsed = new URL(rawUrl, "http://localhost");
      if (parsed.pathname === "/api/state") {
        return jsonRes(toBootstrap(server));
      }
      if (parsed.pathname === "/api/inbox") {
        return jsonRes({ decisions: [] });
      }
      const messagesMatch = parsed.pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (messagesMatch && (!init?.method || init.method === "GET")) {
        const threadId = decodeURIComponent(messagesMatch[1] ?? "");
        return jsonRes({
          messages: server.messagesByThread[threadId] ?? [],
          runs: server.runsByThread[threadId] ?? [],
        });
      }
      const rewindMatch = parsed.pathname.match(/^\/api\/threads\/([^/]+)\/rewind$/);
      if (rewindMatch && init?.method === "POST") {
        const threadId = decodeURIComponent(rewindMatch[1] ?? "");
        const body = JSON.parse(String(init.body ?? "{}")) as { messageId: number };
        opts?.onRewind?.(threadId, body.messageId);
        return jsonRes({ ok: true });
      }
      return jsonRes({ error: `Unhandled route: ${parsed.pathname}` }, 404);
    };

    if (opts?.interceptor) {
      return opts.interceptor(rawUrl, init, runNext);
    }
    return runNext();
  }) as typeof fetch;
}

async function flushReact(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 0));
    });
  }
}

function createSeededRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Pure Web Store & useWorkbench Protocol #8 Tests
// ---------------------------------------------------------------------------

describe("Core Protocol #8: Web Store & useWorkbench State Consistency", () => {
  it("1. reduces streaming deltas, parallel run.tool events, and thread todos cleanly to completion", () => {
    const topic = makeTopic("top_1", "Convergence Topic");
    const thread = makeThread("th_1", topic.id, "Main");
    const runRunning = makeRun("run_1", thread.id, "running");
    const runDone = makeRun("run_1", thread.id, "completed");
    const updatedThread = makeThread("th_1", topic.id, "Main", {
      todos: [{ id: "t1", text: "Check README", status: "done" }],
    });
    const assistantMsg = makeMessage(2, thread.id, "assistant", "Found README.md ok.");

    const events: SseEvent[] = [
      { type: "topic.upsert", topic },
      { type: "thread.upsert", thread },
      { type: "run.upsert", run: runRunning },
      {
        type: "run.tool",
        runId: runRunning.id,
        threadId: thread.id,
        toolCallId: "tc_1",
        toolName: "list_project_files",
        phase: "started",
      },
      {
        type: "run.tool",
        runId: runRunning.id,
        threadId: thread.id,
        toolCallId: "tc_2",
        toolName: "read_project_file",
        phase: "started",
      },
      {
        type: "run.tool",
        runId: runRunning.id,
        threadId: thread.id,
        toolCallId: "tc_1",
        toolName: "list_project_files",
        phase: "finished",
      },
      {
        type: "run.tool",
        runId: runRunning.id,
        threadId: thread.id,
        toolCallId: "tc_2",
        toolName: "read_project_file",
        phase: "finished",
      },
      { type: "thread.upsert", thread: updatedThread },
      { type: "run.delta", runId: runRunning.id, threadId: thread.id, text: "Found " },
      { type: "run.delta", runId: runRunning.id, threadId: thread.id, text: "README.md " },
      { type: "run.delta", runId: runRunning.id, threadId: thread.id, text: "ok." },
      { type: "message.upsert", message: assistantMsg },
      { type: "run.upsert", run: runDone },
    ];

    let state = INITIAL_STATE;
    const streamingSnapshots: string[] = [];
    const activeToolCounts: number[] = [];

    for (const ev of events) {
      state = reduceSseEvent(state, ev);
      if (ev.type === "run.delta") {
        streamingSnapshots.push(state.streamingTextByRun[ev.runId] ?? "");
      }
      if (ev.type === "run.tool") {
        activeToolCounts.push((state.activeToolsByRun[ev.runId] ?? []).length);
      }
    }

    expect(streamingSnapshots).toEqual(["Found ", "Found README.md ", "Found README.md ok."]);
    expect(Math.max(...activeToolCounts)).toBe(2);
    expect(state.activeToolsByRun).toEqual({});
    expect(state.streamingTextByRun).toEqual({});
    expect(state.threads.find((t) => t.id === thread.id)?.todos).toEqual([
      { id: "t1", text: "Check README", status: "done" },
    ]);
    expect(state.messagesByThread[thread.id]).toEqual([assistantMsg]);
    expect(state.runsById[runDone.id]?.status).toBe("completed");
  });

  it("2. wipes stale partial deltas on run.delta.reset before retry deltas arrive", () => {
    const threadId = "th_retry";
    const runId = "run_retry";

    let state = INITIAL_STATE;
    state = reduceSseEvent(state, {
      type: "run.upsert",
      run: makeRun(runId, threadId, "running"),
    });
    state = reduceSseEvent(state, {
      type: "run.delta",
      runId,
      threadId,
      text: "STALE_CORRUPT_PREFIX_",
    });
    expect(state.streamingTextByRun[runId]).toBe("STALE_CORRUPT_PREFIX_");

    // Server emits run.delta.reset before retrying after mid-stream EOF
    state = reduceSseEvent(state, {
      type: "run.delta.reset",
      runId,
      threadId,
    });
    expect(state.streamingTextByRun[runId]).toBeUndefined();

    state = reduceSseEvent(state, {
      type: "run.delta",
      runId,
      threadId,
      text: "CLEAN_",
    });
    state = reduceSseEvent(state, {
      type: "run.delta",
      runId,
      threadId,
      text: "RECOVERED_ANSWER",
    });
    expect(state.streamingTextByRun[runId]).toBe("CLEAN_RECOVERED_ANSWER");
    expect(state.streamingTextByRun[runId]).not.toContain("STALE_CORRUPT_PREFIX_");

    state = reduceSseEvent(state, {
      type: "message.upsert",
      message: makeMessage(10, threadId, "assistant", "CLEAN_RECOVERED_ANSWER"),
    });
    state = reduceSseEvent(state, {
      type: "run.upsert",
      run: makeRun(runId, threadId, "completed"),
    });
    expect(state.streamingTextByRun).toEqual({});
    expect(state.messagesByThread[threadId]?.[0]?.content.text).toBe("CLEAN_RECOVERED_ANSWER");
  });

  it("3. tracks DecisionCard waiting_decision -> resolved transitions cleanly", () => {
    const threadId = "th_dec";
    const card: DecisionCard = {
      id: "dec_1",
      title: "Choose mode",
      blocks: [{ kind: "markdown", text: "Pick fast or safe" }],
      options: [
        { id: "fast", label: "Fast" },
        { id: "safe", label: "Safe" },
      ],
      status: "pending",
    };

    let state = INITIAL_STATE;
    state = reduceSseEvent(state, {
      type: "run.upsert",
      run: makeRun("run_ask", threadId, "waiting_decision", { decision: card }),
    });
    expect(computePendingCountByThread(state)[threadId]).toBe(1);

    state = reduceSseEvent(state, {
      type: "run.upsert",
      run: makeRun("run_ask", threadId, "completed", {
        decision: { ...card, status: "resolved" },
      }),
    });
    expect(computePendingCountByThread(state)).toEqual({});
  });

  it("4a. reconciles stale streaming & running state after disconnect + duplicate idempotent events (pure store)", () => {
    const topic = makeTopic("top_disc", "Disconnect Topic");
    const thread = makeThread("th_disc", topic.id, "Main");
    const userMsg = makeMessage(1, thread.id, "user", "Stream across disconnect");
    const assistantMsg = makeMessage(
      2,
      thread.id,
      "assistant",
      "PARTIAL_BEFORE_DROP_RESUMED_WHILE_OFFLINE",
    );
    const runRunning = makeRun("run_d1", thread.id, "running");
    const runCompleted = makeRun("run_d1", thread.id, "completed");

    let state = INITIAL_STATE;
    const preDropEvents: SseEvent[] = [
      { type: "topic.upsert", topic },
      { type: "thread.upsert", thread },
      { type: "message.upsert", message: userMsg },
      { type: "run.upsert", run: runRunning },
      {
        type: "run.delta",
        runId: runRunning.id,
        threadId: thread.id,
        text: "PARTIAL_BEFORE_DROP_",
      },
    ];
    for (const ev of preDropEvents) {
      state = reduceSseEvent(state, ev);
      if (ev.type !== "run.delta") {
        // Duplicate idempotent delivery
        state = reduceSseEvent(state, ev);
      }
    }

    expect(state.runsById[runRunning.id]?.status).toBe("running");
    expect(state.streamingTextByRun[runRunning.id]).toBe("PARTIAL_BEFORE_DROP_");

    // Reconnect resync from authoritative server snapshot after turn finished offline
    const server: FakeServerSnapshot = {
      topics: [topic],
      threads: [thread],
      schedules: [],
      messagesByThread: { [thread.id]: [userMsg, assistantMsg] },
      runsByThread: { [thread.id]: [runCompleted] },
    };

    state = reconcileBootstrapState(state, toBootstrap(server));
    expect(state.streamingTextByRun).toEqual({});
    expect(state.activeToolsByRun).toEqual({});
    expect(computePendingCountByThread(state)).toEqual({});

    state = reconcileThreadMessages(
      state,
      thread.id,
      server.messagesByThread[thread.id]!,
      server.runsByThread[thread.id]!,
    );
    assertConvergedWithModel(state, server, thread.id);
  });

  it("4b. live React useWorkbench hook converges after mid-run SSE disconnect + reconnect", async () => {
    const topic = makeTopic("top_hook", "Hook Topic");
    const thread = makeThread("th_hook", topic.id, "Main");
    const userMsg = makeMessage(1, thread.id, "user", "Run hook reconnect test");
    const assistantMsg = makeMessage(2, thread.id, "assistant", "HOOK_PARTIAL_HOOK_DONE");
    const runRunning = makeRun("run_h1", thread.id, "running");
    const runCompleted = makeRun("run_h1", thread.id, "completed");

    const server: FakeServerSnapshot = {
      topics: [topic],
      threads: [thread],
      schedules: [],
      messagesByThread: { [thread.id]: [] },
      runsByThread: { [thread.id]: [] },
    };

    const esCtl = installFakeEventSource();
    const fakeFetch = createFakeApiFetch(server);

    let latestHook!: ReturnType<typeof useWorkbench>;
    function Harness() {
      latestHook = useWorkbench(TEST_TOKEN, fakeFetch);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root | null = null;
    cleanups.push(() => {
      act(() => root?.unmount());
      container.remove();
    });

    act(() => {
      root = createRoot(container);
      root.render(createElement(Harness));
    });
    await flushReact();

    act(() => {
      latestHook.setState((prev) => ({ ...prev, activeThreadId: thread.id }));
    });
    await flushReact();

    const es = esCtl.getLatest();
    if (!es) throw new Error("Expected FakeEventSource instance");

    // Emit partial streaming state over SSE
    server.messagesByThread[thread.id] = [userMsg];
    server.runsByThread[thread.id] = [runRunning];
    act(() => {
      es.emit({ type: "message.upsert", message: userMsg });
      es.emit({ type: "run.upsert", run: runRunning });
      es.emit({
        type: "run.delta",
        runId: runRunning.id,
        threadId: thread.id,
        text: "HOOK_PARTIAL_",
      });
    });
    await flushReact();

    expect(latestHook.state.streamingTextByRun[runRunning.id]).toBe("HOOK_PARTIAL_");

    // Sever SSE while turn completes on server
    es.disconnect();
    server.messagesByThread[thread.id] = [userMsg, assistantMsg];
    server.runsByThread[thread.id] = [runCompleted];

    // Reconnect SSE -> triggers useWorkbench onReconnect -> loadBootstrap({ refetchMessages: true })
    act(() => {
      es.reconnect();
    });
    await flushReact(10);

    expect(latestHook.state.streamingTextByRun).toEqual({});
    expect(latestHook.state.activeToolsByRun).toEqual({});
    expect(latestHook.pendingCountByThread).toEqual({});
    expect(latestHook.activeMessages.some((m) => m.content.text === "HOOK_PARTIAL_HOOK_DONE")).toBe(
      true,
    );
    assertConvergedWithModel(latestHook.state, server, thread.id);
  });

  it("5. guards out-of-order async getMessages (reqGen) on thread switch and converges on messages.rewound", async () => {
    const topic = makeTopic("top_sw", "Switch & Rewind");
    const thA = makeThread("th_a", topic.id, "Thread A");
    const thB = makeThread("th_b", topic.id, "Thread B");
    const msgA1 = makeMessage(1, thA.id, "user", "MSG_ONLY_IN_A");
    const msgA2 = makeMessage(2, thA.id, "assistant", "REPLY_FROM_THREAD_A");
    const msgB1 = makeMessage(10, thB.id, "user", "MSG_B_1", { checkpointRef: "refs/cp/1" });
    const msgB2 = makeMessage(11, thB.id, "assistant", "REPLY_B_1");
    const msgB3 = makeMessage(12, thB.id, "user", "MSG_B_2", { checkpointRef: "refs/cp/2" });
    const msgB4 = makeMessage(13, thB.id, "assistant", "REPLY_B_2");

    const server: FakeServerSnapshot = {
      topics: [topic],
      threads: [thA, thB],
      schedules: [],
      messagesByThread: {
        [thA.id]: [msgA1, msgA2],
        [thB.id]: [msgB1, msgB2, msgB3, msgB4],
      },
      runsByThread: {
        [thA.id]: [makeRun("run_a1", thA.id, "completed")],
        [thB.id]: [makeRun("run_b1", thB.id, "completed"), makeRun("run_b2", thB.id, "completed")],
      },
    };

    const thAGate = createDeferred<void>();
    let delayThAOnce = true;

    const esCtl = installFakeEventSource();
    const fakeFetch = createFakeApiFetch(server, {
      onRewind(threadId, messageId) {
        const list = server.messagesByThread[threadId] ?? [];
        const idx = list.findIndex((m) => m.id === messageId);
        if (idx === -1) return;
        server.messagesByThread[threadId] = list.slice(0, idx);
        esCtl.getLatest()?.emit({
          type: "messages.rewound",
          threadId,
          fromMessageId: messageId,
          rewoundAt: 2_000,
        });
      },
      async interceptor(url, _init, next) {
        if (delayThAOnce && url.includes(`/api/threads/${thA.id}/messages`)) {
          delayThAOnce = false;
          const res = await next();
          await thAGate.promise;
          return res;
        }
        return next();
      },
    });

    let latestHook!: ReturnType<typeof useWorkbench>;
    function Harness() {
      latestHook = useWorkbench(TEST_TOKEN, fakeFetch);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root | null = null;
    cleanups.push(() => {
      act(() => root?.unmount());
      container.remove();
    });

    act(() => {
      root = createRoot(container);
      root.render(createElement(Harness));
    });
    await flushReact();

    // Switch to thA (slow getMessages starts), then immediately switch to thB (fast getMessages completes)
    act(() => {
      latestHook.setState((prev) => ({ ...prev, activeThreadId: thA.id }));
    });
    await flushReact(2);
    act(() => {
      latestHook.setState((prev) => ({ ...prev, activeThreadId: thB.id }));
    });
    await flushReact(6);

    // Release delayed stale thA response AFTER thB is active
    thAGate.resolve();
    await flushReact(6);

    expect(latestHook.state.activeThreadId).toBe(thB.id);
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_B_1")).toBe(true);
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_ONLY_IN_A")).toBe(false);
    expect(latestHook.state.messagesByThread[thA.id]).toBeUndefined();

    // Trigger rewind on thB -> fake server emits messages.rewound SSE
    await act(async () => {
      await latestHook.api?.rewindThread(thB.id, msgB3.id, "files_and_context");
    });
    await flushReact(6);

    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_B_2")).toBe(false);
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_B_1")).toBe(true);
    assertConvergedWithModel(latestHook.state, server, thB.id);
  });

  it("6. randomized seeded SSE fault-injection traces (drops, duplicates, reconnects) always converge to model truth", () => {
    const seeds =
      process.env.FORMAL_FULL === "1" ? [101, 202, 303, 404, 505, 606, 707, 808] : [101, 202, 303];

    for (const seed of seeds) {
      const rng = createSeededRng(seed);
      const topic = makeTopic(`top_${seed}`, `Seed ${seed}`);
      const thread = makeThread(`th_${seed}`, topic.id, "Main");
      const server: FakeServerSnapshot = {
        topics: [topic],
        threads: [thread],
        schedules: [],
        messagesByThread: { [thread.id]: [] },
        runsByThread: { [thread.id]: [] },
      };

      let clientState = reconcileBootstrapState(INITIAL_STATE, toBootstrap(server));
      let isDisconnected = false;
      const emit = (event: SseEvent) => {
        if (isDisconnected) return;
        clientState = reduceSseEvent(clientState, event);
        if (rng() < 0.3 && event.type !== "run.delta" && event.type !== "run.delta.reset") {
          clientState = reduceSseEvent(clientState, event);
        }
      };

      const steps = process.env.FORMAL_FULL === "1" ? 12 : 6;
      for (let step = 0; step < steps; step += 1) {
        const roll = rng();
        if (!isDisconnected && roll < 0.25) {
          isDisconnected = true;
        } else if (isDisconnected && roll < 0.6) {
          isDisconnected = false;
          clientState = reconcileBootstrapState(clientState, toBootstrap(server));
          clientState = reconcileThreadMessages(
            clientState,
            thread.id,
            server.messagesByThread[thread.id]!,
            server.runsByThread[thread.id]!,
          );
          assertConvergedWithModel(clientState, server, thread.id);
        }

        const op = rng();
        if (op < 0.45) {
          const baseId = step * 10 + 1;
          const uMsg = makeMessage(baseId, thread.id, "user", `turn-${seed}-${step}`);
          const aMsg = makeMessage(baseId + 1, thread.id, "assistant", `reply-${step}`);
          const runId = `run_${seed}_${step}`;
          const runActive = makeRun(runId, thread.id, "running", { startedAt: 1_000 + step });
          const runDone = makeRun(runId, thread.id, "completed", { startedAt: 1_000 + step });

          server.messagesByThread[thread.id]!.push(uMsg, aMsg);
          server.runsByThread[thread.id]!.push(runDone);
          emit({ type: "message.upsert", message: uMsg });
          emit({ type: "run.upsert", run: runActive });
          emit({ type: "run.delta", runId, threadId: thread.id, text: `reply-${step}` });
          emit({ type: "message.upsert", message: aMsg });
          emit({ type: "run.upsert", run: runDone });
        } else if (op < 0.75) {
          const sched = makeSchedule(`sch_${seed}_${step}`, topic.id, `Sched ${step}`);
          server.schedules.push(sched);
          emit({ type: "schedule.upsert", schedule: sched });
        } else if (server.schedules.length > 0) {
          const removed = server.schedules.pop()!;
          emit({ type: "schedule.deleted", scheduleId: removed.id });
        } else {
          const renamed = { ...server.topics[0]!, title: `Renamed ${seed}-${step}` };
          server.topics[0] = renamed;
          emit({ type: "topic.upsert", topic: renamed });
        }

        if (!isDisconnected) {
          assertConvergedWithModel(clientState, server, thread.id);
        }
      }

      if (isDisconnected) {
        clientState = reconcileBootstrapState(clientState, toBootstrap(server));
        clientState = reconcileThreadMessages(
          clientState,
          thread.id,
          server.messagesByThread[thread.id]!,
          server.runsByThread[thread.id]!,
        );
      }
      assertConvergedWithModel(clientState, server, thread.id);
    }
  });
});
