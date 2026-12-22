import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createParser } from "eventsource-parser";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { createKernelApp, type KernelAppInstance } from "../server/app.js";
import {
  createCompletionEncoder,
  sseText,
  sseToolCall,
  sseTools,
  streamDeltas,
} from "../server/http/openai-stream-fixture.js";
import { onTestFinished } from "../server/infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../server/infra/virtual-clock.js";
import { rmSafeSync } from "../server/workspace.js";
import type {
  DecisionRecord,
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

const TEST_TOKEN = "protocol8-secret-token";
const AUTH_HEADERS = {
  Authorization: `Bearer ${TEST_TOKEN}`,
  "Content-Type": "application/json",
};

// ---------------------------------------------------------------------------
// Helpers: Real Server Bridge, Real SSE Wire Pipe, Convergence Oracle
// ---------------------------------------------------------------------------

function makeTempDir(prefix = "mgb-proto8-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestServer(opts: {
  clock?: ReturnType<typeof createDeterministicVirtualClock>;
  llmFetch: (input: string, init: RequestInit) => Promise<Response>;
}): { inst: KernelAppInstance; ws: string } {
  const tmp = makeTempDir();
  const ws = path.join(tmp, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(path.join(ws, "README.md"), "# Protocol 8 Repo\n", "utf8");

  const inst = createKernelApp({
    dbPath: path.join(tmp, "kernel.sqlite"),
    accessToken: TEST_TOKEN,
    defaultWorkspacePath: ws,
    disableScheduleRunner: true,
    ...(opts.clock ? { clock: opts.clock } : {}),
    llmFetch: opts.llmFetch,
  });
  onTestFinished(() => inst.close());
  return { inst, ws };
}

async function settleWithVirtualClock<T>(
  promise: Promise<T>,
  clock: ReturnType<typeof createDeterministicVirtualClock>,
  maxAdvanceDelayMs = 10_000,
): Promise<T> {
  let done = false;
  let value!: T;
  let err: unknown;
  let hasErr = false;

  void promise.then(
    (v) => {
      value = v;
      done = true;
    },
    (e: unknown) => {
      err = e;
      hasErr = true;
      done = true;
    },
  );

  while (!done) {
    const next = clock.nextDelayMs();
    if (Number.isFinite(next) && next <= maxAdvanceDelayMs) {
      clock.advanceByMs(next);
    }
    await new Promise<void>((r) => setImmediate(r));
  }

  if (hasErr) throw err;
  return value;
}

async function fetchJson<T>(
  inst: KernelAppInstance,
  urlPath: string,
  init?: RequestInit,
): Promise<T> {
  const res = await inst.app.fetch(
    new Request(`http://localhost${urlPath}`, {
      ...init,
      headers: { ...AUTH_HEADERS, ...(init?.headers ?? {}) },
    }),
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${urlPath}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

interface RealSsePipe {
  readonly received: SseEvent[];
  disconnect: () => Promise<void>;
  reconnect: () => Promise<void>;
  drain: () => Promise<void>;
}

/**
 * Connects directly to the server's real `GET /api/events` ReadableStream, parses wire frames
 * via `eventsource-parser`, and invokes `onEvent` for every received protocol event.
 * Supports explicit mid-flight `disconnect()` (dropping all subsequent server events) and `reconnect()`.
 */
async function connectRealSsePipe(
  inst: KernelAppInstance,
  onEvent: (event: SseEvent) => void,
): Promise<RealSsePipe> {
  const received: SseEvent[] = [];
  let abort: AbortController | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let pump: Promise<void> | null = null;
  let connected = false;

  const open = async () => {
    if (connected) return;
    connected = true;
    const ac = new AbortController();
    abort = ac;
    const res = await inst.app.fetch(
      new Request(`http://localhost/api/events?token=${encodeURIComponent(TEST_TOKEN)}`, {
        signal: ac.signal,
      }),
    );
    expect(res.status).toBe(200);
    const r = res.body?.getReader() ?? null;
    reader = r;
    const decoder = new TextDecoder();
    const parser = createParser({
      onEvent(ev) {
        const parsed = JSON.parse(ev.data) as SseEvent;
        received.push(parsed);
        onEvent(parsed);
      },
    });
    pump = (async () => {
      if (!r) return;
      try {
        while (connected) {
          const { done, value } = await r.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
        }
      } catch {
        // Expected on disconnect/abort
      } finally {
        try {
          r.releaseLock();
        } catch {
          // ignore
        }
      }
    })();
  };

  const disconnect = async () => {
    if (!connected) return;
    connected = false;
    abort?.abort();
    try {
      await reader?.cancel();
    } catch {
      // ignore
    }
    await pump;
    abort = null;
    reader = null;
    pump = null;
  };

  onTestFinished(disconnect);
  await open();

  const drain = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };

  return {
    received,
    disconnect,
    reconnect: open,
    drain,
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

function normalizeSchedule(s: Schedule) {
  return {
    ...s,
    cronExpr: s.cronExpr ?? null,
    timeZone: s.timeZone ?? null,
    onlyOnWorkspaceChange: s.onlyOnWorkspaceChange ?? false,
    probeType: s.probeType ?? null,
    probeConfig: s.probeConfig ?? null,
  };
}

/**
 * Ground-truth convergence oracle: compares client `WorkbenchState` against fresh
 * `GET /api/state`, `GET /api/inbox`, and `GET /api/threads/:id/messages` snapshots.
 */
async function assertConvergedWithServer(
  inst: KernelAppInstance,
  clientState: WorkbenchState,
  threadId: string,
  opts?: { expectQuiescent?: boolean },
): Promise<void> {
  const serverState = await fetchJson<BootstrapState & { decisions: DecisionRecord[] }>(
    inst,
    "/api/state",
  );
  const serverMsgs = await fetchJson<{ messages: Message[]; runs: Run[] }>(
    inst,
    `/api/threads/${encodeURIComponent(threadId)}/messages`,
  );
  const serverInbox = await fetchJson<{ decisions: DecisionRecord[] }>(inst, "/api/inbox");

  expect(sortById(clientState.topics)).toEqual(sortById(serverState.topics));
  expect(sortById(clientState.threads)).toEqual(sortById(serverState.threads));
  expect(sortById(clientState.schedules).map(normalizeSchedule)).toEqual(
    sortById(serverState.schedules).map(normalizeSchedule),
  );

  // Messages on checked thread must match server ground truth identically
  expect(clientState.messagesByThread[threadId] ?? []).toEqual(serverMsgs.messages);

  // Thread runs in client state must match server ground truth
  const clientThreadRuns = Object.values(clientState.runsById)
    .filter((r) => r.threadId === threadId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const serverThreadRuns = [...serverMsgs.runs].sort(
    (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );
  expect(clientThreadRuns).toEqual(serverThreadRuns);

  // Pending decision count by thread must match server waiting_decision runs & run-bound inbox
  const expectedPendingByThread: Record<string, number> = {};
  for (const r of serverState.activeRuns) {
    if (r.status === "waiting_decision") {
      expectedPendingByThread[r.threadId] = (expectedPendingByThread[r.threadId] ?? 0) + 1;
    }
  }
  expect(computePendingCountByThread(clientState)).toEqual(expectedPendingByThread);

  const serverRunBoundInboxIds = serverInbox.decisions
    .filter((d) => d.runId !== null)
    .map((d) => d.id)
    .sort();
  const clientWaitingDecisionIds = Object.values(clientState.runsById)
    .flatMap((r) => (r.status === "waiting_decision" && r.decision !== null ? [r.decision.id] : []))
    .sort();
  expect(clientWaitingDecisionIds).toEqual(serverRunBoundInboxIds);

  if (opts?.expectQuiescent !== false) {
    const hasRunning = serverState.activeRuns.some((r) => r.status === "running");
    if (!hasRunning) {
      expect(clientState.streamingTextByRun).toEqual({});
      expect(clientState.activeToolsByRun).toEqual({});
    }
  }
}

/**
 * Controllable EventSource backed by a real `createKernelApp` `/api/events` ReadableStream
 * for testing live `useWorkbench` React hook convergence across disconnects & reconnects.
 */
function installRealSseEventSource(inst: KernelAppInstance) {
  type Listener = (ev: MessageEvent<string>) => void;
  const instances: Array<{
    disconnect: () => Promise<void>;
    reconnect: () => Promise<void>;
  }> = [];

  class RealAppEventSource {
    onopen: (() => void) | null = null;
    private readonly listeners = new Map<string, Set<Listener>>();
    private abort: AbortController | null = null;
    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private pump: Promise<void> | null = null;
    private active = false;
    private readonly url: string;

    constructor(url: string) {
      this.url = url;
      instances.push({
        disconnect: () => this.disconnect(),
        reconnect: () => this.connect(),
      });
      void this.connect();
    }

    addEventListener(type: string, cb: Listener) {
      const set = this.listeners.get(type) ?? new Set<Listener>();
      set.add(cb);
      this.listeners.set(type, set);
    }

    private async connect() {
      if (this.active) return;
      this.active = true;
      const ac = new AbortController();
      this.abort = ac;
      const res = await inst.app.fetch(
        new Request(`http://localhost${this.url}`, { signal: ac.signal }),
      );
      if (!this.active) {
        ac.abort();
        return;
      }
      this.onopen?.();
      const r = res.body?.getReader() ?? null;
      this.reader = r;
      const decoder = new TextDecoder();
      const parser = createParser({
        onEvent: (ev) => {
          const eventType = ev.event ?? "message";
          const handlers = this.listeners.get(eventType);
          if (!handlers) return;
          for (const handler of handlers) {
            handler({ data: ev.data } as MessageEvent<string>);
          }
        },
      });
      this.pump = (async () => {
        if (!r) return;
        try {
          while (this.active) {
            const { done, value } = await r.read();
            if (done) break;
            parser.feed(decoder.decode(value, { stream: true }));
          }
        } catch {
          // Expected on abort
        } finally {
          try {
            r.releaseLock();
          } catch {
            // ignore
          }
        }
      })();
    }

    async disconnect() {
      if (!this.active) return;
      this.active = false;
      this.abort?.abort();
      try {
        await this.reader?.cancel();
      } catch {
        // ignore
      }
      await this.pump;
      this.abort = null;
      this.reader = null;
      this.pump = null;
    }

    close() {
      void this.disconnect();
    }
  }

  const orig = (globalThis as Record<string, unknown>).EventSource;
  (globalThis as Record<string, unknown>).EventSource = RealAppEventSource;
  onTestFinished(async () => {
    for (const item of instances) {
      await item.disconnect();
    }
    (globalThis as Record<string, unknown>).EventSource = orig;
  });

  return {
    getLatest: () => instances[instances.length - 1],
  };
}

function createRealAppFetch(
  inst: KernelAppInstance,
  interceptor?: (
    url: string,
    init: RequestInit | undefined,
    next: () => Promise<Response>,
  ) => Promise<Response>,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    const fullUrl = rawUrl.startsWith("http") ? rawUrl : `http://localhost${rawUrl}`;
    const runNext = () => Promise.resolve(inst.app.fetch(new Request(fullUrl, init)));
    if (interceptor) {
      return interceptor(rawUrl, init, runNext);
    }
    return runNext();
  }) as typeof fetch;
}

async function flushReact(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise<void>((r) => setImmediate(r));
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
// Protocol #8: Frontend-Backend State Consistency
// ---------------------------------------------------------------------------

describe("Core Protocol #8: Frontend-Backend State Consistency", () => {
  it("1. converges identically after normal streaming turn, parallel tool calls, and todo_write", async () => {
    let turnCall = 0;
    const { inst, ws } = createTestServer({
      llmFetch: async () => {
        turnCall += 1;
        if (turnCall === 1) {
          return sseTools([
            { name: "list_project_files", args: {} },
            { name: "read_project_file", args: { path: "README.md" } },
            {
              name: "todo_write",
              args: { todos: [{ id: "t1", text: "Check README", status: "done" }] },
            },
          ]);
        }
        return streamDeltas(
          [{ content: "Found " }, { content: "README.md " }, { content: "ok." }],
          {
            finishReason: "stop",
            usage: { prompt_tokens: 60, completion_tokens: 15 },
          },
        )("proto8-model");
      },
    });

    // Bootstrap client state from real GET /api/state
    let clientState = reconcileBootstrapState(
      INITIAL_STATE,
      await fetchJson<BootstrapState>(inst, "/api/state"),
    );

    const maxActiveToolsSeen: number[] = [];
    const streamingSnapshots: string[] = [];

    const sse = await connectRealSsePipe(inst, (event) => {
      clientState = reduceSseEvent(clientState, event);
      if (event.type === "run.tool") {
        maxActiveToolsSeen.push((clientState.activeToolsByRun[event.runId] ?? []).length);
      }
      if (event.type === "run.delta") {
        streamingSnapshots.push(clientState.streamingTextByRun[event.runId] ?? "");
      }
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Convergence Topic", workspacePath: ws }),
    });

    const turnRes = await fetchJson<{ run: Run; replyText: string }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ text: "List and read README" }),
      },
    );
    expect(turnRes.run.status).toBe("completed");
    expect(turnRes.replyText).toBe("Found README.md ok.");

    await sse.drain();

    // Safety during stream: deltas accumulated cleanly and tools started/finished cleanly
    expect(streamingSnapshots).toEqual(["Found ", "Found README.md ", "Found README.md ok."]);
    expect(Math.max(...maxActiveToolsSeen)).toBeGreaterThanOrEqual(1);
    expect(clientState.activeToolsByRun).toEqual({});
    expect(clientState.streamingTextByRun).toEqual({});

    // Final convergence with fresh server snapshots (topics, threads, todos, runs, messages)
    const clientThread = clientState.threads.find((t) => t.id === thread.id);
    expect(clientThread?.todos).toEqual([{ id: "t1", text: "Check README", status: "done" }]);
    await assertConvergedWithServer(inst, clientState, thread.id);
  });

  it("2. wipes stale partial deltas on mid-stream EOF retry via run.delta.reset and converges to final message", async () => {
    const clock = createDeterministicVirtualClock();
    let attempt = 0;

    const { inst, ws } = createTestServer({
      clock,
      llmFetch: async () => {
        attempt += 1;
        if (attempt === 1) {
          const frame = createCompletionEncoder("proto8-retry");
          let step = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (step === 0) {
                step = 1;
                controller.enqueue(frame({ content: "STALE_CORRUPT_PREFIX_" }));
                return;
              }
              controller.error(new Error("unexpected EOF"));
            },
          });
          return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
        }
        return streamDeltas([{ content: "CLEAN_" }, { content: "RECOVERED_ANSWER" }], {
          finishReason: "stop",
        })("proto8-retry");
      },
    });

    let clientState = reconcileBootstrapState(
      INITIAL_STATE,
      await fetchJson<BootstrapState>(inst, "/api/state"),
    );
    let sawReset = false;
    let deltaRightAfterReset: string | undefined;
    let deltaBeforeReset: string | undefined;

    const sse = await connectRealSsePipe(inst, (event) => {
      if (event.type === "run.delta.reset") {
        deltaBeforeReset = clientState.streamingTextByRun[event.runId];
      }
      clientState = reduceSseEvent(clientState, event);
      if (event.type === "run.delta.reset") {
        sawReset = true;
        deltaRightAfterReset = clientState.streamingTextByRun[event.runId];
      }
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Retry Topic", workspacePath: ws }),
    });

    const turnRes = await settleWithVirtualClock(
      fetchJson<{ run: Run; replyText: string }>(inst, `/api/threads/${thread.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: "Trigger mid-stream EOF" }),
      }),
      clock,
    );
    expect(turnRes.run.status).toBe("completed");
    expect(turnRes.replyText).toBe("CLEAN_RECOVERED_ANSWER");

    await sse.drain();

    // Safety invariant: stale partial text was purged by run.delta.reset and never leaked into final state
    expect(sawReset).toBe(true);
    expect(deltaBeforeReset).toBe("STALE_CORRUPT_PREFIX_");
    expect(deltaRightAfterReset).toBeUndefined();
    expect(clientState.streamingTextByRun).toEqual({});

    const finalMsgs = clientState.messagesByThread[thread.id] ?? [];
    const assistantMsg = finalMsgs.find((m) => m.role === "assistant");
    expect(assistantMsg?.content.text).toBe("CLEAN_RECOVERED_ANSWER");
    expect(assistantMsg?.content.text).not.toContain("STALE_CORRUPT_PREFIX_");

    await assertConvergedWithServer(inst, clientState, thread.id);
  });

  it("3. converges DecisionCard pause -> resolve -> resume for both ask_user and requireApprovalFor", async () => {
    let callIdx = 0;
    const { inst, ws } = createTestServer({
      llmFetch: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return sseToolCall("ask_user", {
            title: "Choose mode",
            markdown: "Pick fast or safe",
            options: [
              { id: "fast", label: "Fast" },
              { id: "safe", label: "Safe" },
            ],
          });
        }
        if (callIdx === 2) {
          return sseText("Proceeding in safe mode.");
        }
        if (callIdx === 3) {
          return sseToolCall("write_project_file", {
            path: "approved.txt",
            content: "approved content\n",
          });
        }
        return sseText("File approved and written.");
      },
    });

    let clientState = reconcileBootstrapState(
      INITIAL_STATE,
      await fetchJson<BootstrapState>(inst, "/api/state"),
    );
    const sse = await connectRealSsePipe(inst, (event) => {
      clientState = reduceSseEvent(clientState, event);
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Decision Topic", workspacePath: ws }),
    });

    // 3a. ask_user pause -> verify convergence while paused -> resolve -> verify convergence after resume
    const askTurn = await fetchJson<{ run: Run; decisionCard: { id: string } | null }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "Ask me first" }) },
    );
    expect(askTurn.run.status).toBe("waiting_decision");
    await sse.drain();
    expect(computePendingCountByThread(clientState)[thread.id]).toBe(1);
    await assertConvergedWithServer(inst, clientState, thread.id);

    const resolveAsk = await fetchJson<{ ok: boolean; continuedRun: Run | null }>(
      inst,
      `/api/runs/${askTurn.run.id}/decision`,
      { method: "POST", body: JSON.stringify({ optionId: "safe" }) },
    );
    expect(resolveAsk.ok).toBe(true);
    expect(resolveAsk.continuedRun?.status).toBe("completed");
    await sse.drain();
    expect(computePendingCountByThread(clientState)).toEqual({});
    await assertConvergedWithServer(inst, clientState, thread.id);

    // 3b. requireApprovalFor policy pause -> approve -> tool executes + resumes -> converges identically
    const approvalTurn = await fetchJson<{ run: Run; decisionCard: { id: string } | null }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          text: "Write approved.txt",
          policy: { requireApprovalFor: ["write_project_file"] },
        }),
      },
    );
    expect(approvalTurn.run.status).toBe("waiting_decision");
    await sse.drain();
    expect(computePendingCountByThread(clientState)[thread.id]).toBe(1);
    await assertConvergedWithServer(inst, clientState, thread.id);

    const resolveApproval = await fetchJson<{ ok: boolean; continuedRun: Run | null }>(
      inst,
      `/api/runs/${approvalTurn.run.id}/decision`,
      { method: "POST", body: JSON.stringify({ optionId: "approve" }) },
    );
    expect(resolveApproval.ok).toBe(true);
    expect(resolveApproval.continuedRun?.status).toBe("completed");
    expect(readFileSync(path.join(ws, "approved.txt"), "utf8")).toBe("approved content\n");

    await sse.drain();
    expect(computePendingCountByThread(clientState)).toEqual({});
    await assertConvergedWithServer(inst, clientState, thread.id);
  });

  it("4a. converges identically across SSE disconnect mid-run, dropped frames, duplicate events, and reconnect resync (pure store)", async () => {
    const midStreamGate = createDeferred<void>();
    const partialSent = createDeferred<void>();

    const { inst, ws } = createTestServer({
      llmFetch: async () => {
        const frame = createCompletionEncoder("proto8-disconnect");
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(frame({ role: "assistant" }));
            controller.enqueue(frame({ content: "PARTIAL_BEFORE_DROP_" }));
            partialSent.resolve();
            await midStreamGate.promise;
            controller.enqueue(frame({ content: "RESUMED_WHILE_OFFLINE" }));
            controller.enqueue(frame({}, "stop", { prompt_tokens: 20, completion_tokens: 10 }));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      },
    });

    let clientState = reconcileBootstrapState(
      INITIAL_STATE,
      await fetchJson<BootstrapState>(inst, "/api/state"),
    );
    const sse = await connectRealSsePipe(inst, (event) => {
      // Simulate duplicate delivery of idempotent entity events on the wire
      clientState = reduceSseEvent(clientState, event);
      if (
        event.type === "topic.upsert" ||
        event.type === "thread.upsert" ||
        event.type === "run.upsert" ||
        event.type === "message.upsert" ||
        event.type === "schedule.upsert"
      ) {
        clientState = reduceSseEvent(clientState, event);
      }
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Disconnect Topic", workspacePath: ws }),
    });

    // Start turn and wait until partial delta has reached the client reducer
    const turnPromise = fetchJson<{ run: Run; replyText: string }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "Stream across disconnect" }) },
    );
    await partialSent.promise;
    await sse.drain();

    const activeRunId = Object.keys(clientState.streamingTextByRun)[0];
    if (!activeRunId) throw new Error("Expected activeRunId in streamingTextByRun");
    expect(clientState.streamingTextByRun[activeRunId]).toBe("PARTIAL_BEFORE_DROP_");
    expect(clientState.runsById[activeRunId]?.status).toBe("running");

    // DISCONNECT SSE mid-run -> all completion frames (deltas, assistant message, run completed) are dropped
    await sse.disconnect();
    midStreamGate.resolve();
    const completedTurn = await turnPromise;
    expect(completedTurn.run.status).toBe("completed");
    expect(completedTurn.replyText).toBe("PARTIAL_BEFORE_DROP_RESUMED_WHILE_OFFLINE");

    // Before reconnect, client is stale (still sees running + partial delta)
    expect(clientState.runsById[activeRunId]?.status).toBe("running");
    expect(clientState.streamingTextByRun[activeRunId]).toBe("PARTIAL_BEFORE_DROP_");

    // Reconnect & resync from authoritative /api/state + /api/threads/:id/messages
    await sse.reconnect();
    const freshBootstrap = await fetchJson<BootstrapState>(inst, "/api/state");
    clientState = reconcileBootstrapState(clientState, freshBootstrap);

    // Immediately after reconcileBootstrapState, stale running run & partial delta MUST be purged!
    expect(clientState.streamingTextByRun).toEqual({});
    expect(clientState.activeToolsByRun).toEqual({});
    expect(computePendingCountByThread(clientState)).toEqual({});

    const freshThreadData = await fetchJson<{ messages: Message[]; runs: Run[] }>(
      inst,
      `/api/threads/${thread.id}/messages`,
    );
    clientState = reconcileThreadMessages(
      clientState,
      thread.id,
      freshThreadData.messages,
      freshThreadData.runs,
    );

    await assertConvergedWithServer(inst, clientState, thread.id);
  });

  it("4b. live React useWorkbench hook converges with server after mid-run SSE disconnect + reconnect", async () => {
    const midStreamGate = createDeferred<void>();
    const partialSent = createDeferred<void>();

    const { inst, ws } = createTestServer({
      llmFetch: async () => {
        const frame = createCompletionEncoder("proto8-hook");
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(frame({ role: "assistant" }));
            controller.enqueue(frame({ content: "HOOK_PARTIAL_" }));
            partialSent.resolve();
            await midStreamGate.promise;
            controller.enqueue(frame({ content: "HOOK_DONE" }));
            controller.enqueue(frame({}, "stop"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      },
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Hook Topic", workspacePath: ws }),
    });

    const esCtl = installRealSseEventSource(inst);
    const realFetch = createRealAppFetch(inst);

    let latestHook!: ReturnType<typeof useWorkbench>;
    function Harness() {
      latestHook = useWorkbench(TEST_TOKEN, realFetch);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root | null = null;
    onTestFinished(() => {
      act(() => root?.unmount());
      container.remove();
    });

    act(() => {
      root = createRoot(container);
      root.render(createElement(Harness));
    });
    await flushReact();

    // Select the created topic thread
    act(() => {
      latestHook.setState((prev) => ({ ...prev, activeThreadId: thread.id }));
    });
    await flushReact();

    // Start streaming turn and wait for partial delta to arrive over real SSE into useWorkbench
    const turnPromise = fetchJson<{ run: Run; replyText: string }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "Run hook reconnect test" }) },
    );
    await partialSent.promise;
    await flushReact();

    const streamingKeys = Object.keys(latestHook.state.streamingTextByRun);
    expect(streamingKeys).toHaveLength(1);
    const firstStreamKey = streamingKeys[0];
    if (!firstStreamKey) throw new Error("Expected active streaming key");
    expect(latestHook.state.streamingTextByRun[firstStreamKey]).toBe("HOOK_PARTIAL_");

    // Sever SSE while turn completes on server
    const es = esCtl.getLatest();
    if (!es) throw new Error("Expected EventSource instance");
    await es.disconnect();
    midStreamGate.resolve();
    const turnDone = await turnPromise;
    expect(turnDone.run.status).toBe("completed");

    // Reconnect SSE -> triggers useWorkbench onReconnect -> loadBootstrap({ refetchMessages: true })
    await act(async () => {
      await es.reconnect();
    });
    await flushReact(10);

    // Liveness & Safety: hook state converged identically to server ground truth!
    expect(latestHook.state.streamingTextByRun).toEqual({});
    expect(latestHook.state.activeToolsByRun).toEqual({});
    expect(latestHook.pendingCountByThread).toEqual({});
    expect(latestHook.activeMessages.some((m) => m.content.text === "HOOK_PARTIAL_HOOK_DONE")).toBe(
      true,
    );
    await assertConvergedWithServer(inst, latestHook.state, thread.id);
  });

  it("5. guards out-of-order async getMessages (reqGen) on thread switch and converges on files_and_context rewind", async () => {
    let callCount = 0;
    const { inst, ws } = createTestServer({
      llmFetch: async () => {
        callCount += 1;
        if (callCount === 1) return sseText("REPLY_FROM_THREAD_A");
        if (callCount === 2) return sseText("REPLY_FROM_THREAD_B_TURN_1");
        if (callCount === 3) {
          return sseToolCall("write_project_file", {
            path: "README.md",
            content: "# Mutated in Turn 2\n",
          });
        }
        return sseText("REPLY_FROM_THREAD_B_TURN_2");
      },
    });

    const { topic, thread: thA } = await fetchJson<{ topic: Topic; thread: Thread }>(
      inst,
      "/api/topics",
      { method: "POST", body: JSON.stringify({ title: "Switch & Rewind", workspacePath: ws }) },
    );
    const { thread: thB } = await fetchJson<{ thread: Thread }>(inst, "/api/threads", {
      method: "POST",
      body: JSON.stringify({ title: "Thread B", topicId: topic.id }),
    });

    await fetchJson(inst, `/api/threads/${thA.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "MSG_ONLY_IN_A" }),
    });
    await fetchJson(inst, `/api/threads/${thB.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "MSG_B_1" }),
    });
    await fetchJson(inst, `/api/threads/${thB.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "MSG_B_2" }),
    });
    expect(readFileSync(path.join(ws, "README.md"), "utf8")).toBe("# Mutated in Turn 2\n");

    // Gate Thread A's real GET /messages response so it resolves AFTER Thread B's response
    const thAGate = createDeferred<void>();
    let delayThAOnce = true;

    installRealSseEventSource(inst);
    const realFetch = createRealAppFetch(inst, async (url, _init, next) => {
      if (delayThAOnce && url.includes(`/api/threads/${thA.id}/messages`)) {
        delayThAOnce = false;
        const realRes = await next();
        await thAGate.promise;
        return realRes;
      }
      return next();
    });

    let latestHook!: ReturnType<typeof useWorkbench>;
    function Harness() {
      latestHook = useWorkbench(TEST_TOKEN, realFetch);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root | null = null;
    onTestFinished(() => {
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

    // Safety invariant: active thread is thB and messages never cross-contaminate
    expect(latestHook.state.activeThreadId).toBe(thB.id);
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_B_1")).toBe(true);
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_ONLY_IN_A")).toBe(false);
    expect(latestHook.state.messagesByThread[thA.id]).toBeUndefined();

    // Now rewind thB back to turn 2's checkpoint (files_and_context) -> real messages.rewound SSE arrives
    const turn2UserMsg = latestHook.activeMessages.find((m) => m.content.text === "MSG_B_2");
    if (!turn2UserMsg) throw new Error("Expected turn 2 user message");
    expect(turn2UserMsg.checkpointRef).toBeTruthy();

    await act(async () => {
      await latestHook.api?.rewindThread(thB.id, turn2UserMsg.id, "files_and_context");
    });
    await flushReact(8);

    // Rewound messages disappeared from UI state, workspace file restored, and state converges with server!
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_B_2")).toBe(false);
    expect(latestHook.activeMessages.some((m) => m.content.text === "MSG_B_1")).toBe(true);
    expect(readFileSync(path.join(ws, "README.md"), "utf8")).toBe("# Protocol 8 Repo\n");
    await assertConvergedWithServer(inst, latestHook.state, thB.id);
  });

  it("6. randomized seeded SSE fault-injection traces (drops, duplicates, reconnects) always converge to server ground truth", async () => {
    const seeds =
      process.env.FORMAL_FULL === "1" ? [101, 202, 303, 404, 505, 606, 707, 808] : [101, 202, 303];

    for (const seed of seeds) {
      const rng = createSeededRng(seed);
      let msgSeq = 0;

      const { inst, ws } = createTestServer({
        llmFetch: async () => {
          msgSeq += 1;
          return streamDeltas([{ content: `seed-${seed}-` }, { content: `reply-${msgSeq}` }], {
            finishReason: "stop",
          })("proto8-fuzz");
        },
      });

      let clientState = reconcileBootstrapState(
        INITIAL_STATE,
        await fetchJson<BootstrapState>(inst, "/api/state"),
      );
      let isDisconnected = false;

      const sse = await connectRealSsePipe(inst, (event) => {
        clientState = reduceSseEvent(clientState, event);
        // Randomly duplicate idempotent events (30% chance)
        if (rng() < 0.3 && event.type !== "run.delta" && event.type !== "run.delta.reset") {
          clientState = reduceSseEvent(clientState, event);
        }
      });

      const { topic, thread } = await fetchJson<{ topic: Topic; thread: Thread }>(
        inst,
        "/api/topics",
        { method: "POST", body: JSON.stringify({ title: `Seed ${seed}`, workspacePath: ws }) },
      );

      const createdSchedules: string[] = [];
      const steps = process.env.FORMAL_FULL === "1" ? 8 : 5;

      for (let step = 0; step < steps; step += 1) {
        const roll = rng();

        if (!isDisconnected && roll < 0.25) {
          await sse.disconnect();
          isDisconnected = true;
        } else if (isDisconnected && roll < 0.6) {
          await sse.reconnect();
          isDisconnected = false;
          const boot = await fetchJson<BootstrapState>(inst, "/api/state");
          clientState = reconcileBootstrapState(clientState, boot);
          const thData = await fetchJson<{ messages: Message[]; runs: Run[] }>(
            inst,
            `/api/threads/${thread.id}/messages`,
          );
          clientState = reconcileThreadMessages(
            clientState,
            thread.id,
            thData.messages,
            thData.runs,
          );
          await assertConvergedWithServer(inst, clientState, thread.id);
        }

        const op = rng();
        if (op < 0.45) {
          await fetchJson(inst, `/api/threads/${thread.id}/messages`, {
            method: "POST",
            body: JSON.stringify({ text: `turn-${seed}-${step}` }),
          });
        } else if (op < 0.75) {
          const { schedule } = await fetchJson<{ schedule: Schedule }>(inst, "/api/schedules", {
            method: "POST",
            body: JSON.stringify({
              topicId: topic.id,
              title: `Sched ${step}`,
              prompt: "ping",
              kind: "interval",
              intervalMs: 60_000,
            }),
          });
          createdSchedules.push(schedule.id);
        } else if (createdSchedules.length > 0) {
          const id = createdSchedules.pop();
          if (id) {
            await fetchJson(inst, `/api/schedules/${id}`, { method: "DELETE" });
          }
        } else {
          await fetchJson(inst, `/api/topics/${topic.id}`, {
            method: "PATCH",
            body: JSON.stringify({ title: `Renamed ${seed}-${step}` }),
          });
        }

        await sse.drain();
        if (!isDisconnected) {
          // Safety invariant: when connected without drops, state must remain continuously converged
          await assertConvergedWithServer(inst, clientState, thread.id);
        }
      }

      // Final reconnect resync (Liveness: must always converge identically to server ground truth)
      if (isDisconnected) {
        await sse.reconnect();
        const boot = await fetchJson<BootstrapState>(inst, "/api/state");
        clientState = reconcileBootstrapState(clientState, boot);
        const thData = await fetchJson<{ messages: Message[]; runs: Run[] }>(
          inst,
          `/api/threads/${thread.id}/messages`,
        );
        clientState = reconcileThreadMessages(clientState, thread.id, thData.messages, thData.runs);
      }
      await sse.drain();
      await assertConvergedWithServer(inst, clientState, thread.id);
      await sse.disconnect();
    }
  });
});
