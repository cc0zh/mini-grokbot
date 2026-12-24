import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createParser } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type {
  DecisionRecord,
  Message,
  Run,
  Schedule,
  SseEvent,
  Thread,
  Topic,
} from "../shared/protocol.js";
import { createKernelApp, type KernelAppInstance } from "./app.js";
import {
  createCompletionEncoder,
  sseText,
  sseToolCall,
  sseTools,
  streamDeltas,
} from "./http/openai-stream-fixture.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "./infra/virtual-clock.js";
import { rmSafeSync } from "./workspace.js";

const TEST_TOKEN = "contract-state-consistency-token";
const AUTH_HEADERS = {
  Authorization: `Bearer ${TEST_TOKEN}`,
  "Content-Type": "application/json",
};

interface BootstrapSnapshot {
  topics: Topic[];
  threads: Thread[];
  activeRuns: Run[];
  schedules: Schedule[];
  decisions: DecisionRecord[];
}

interface WireMirrorState {
  topics: Topic[];
  threads: Thread[];
  messagesByThread: Record<string, Message[]>;
  runsById: Record<string, Run>;
  schedules: Schedule[];
  streamingTextByRun: Record<string, string>;
  activeToolsByRun: Record<string, string[]>;
}

const EMPTY_MIRROR: WireMirrorState = {
  topics: [],
  threads: [],
  messagesByThread: {},
  runsById: {},
  schedules: [],
  streamingTextByRun: {},
  activeToolsByRun: {},
};

function upsertById<T extends { id: string | number }>(items: readonly T[], item: T): T[] {
  const idx = items.findIndex((existing) => existing.id === item.id);
  if (idx === -1) return [...items, item];
  const next = [...items];
  next[idx] = item;
  return next;
}

function applyBootstrap(state: WireMirrorState, snap: BootstrapSnapshot): WireMirrorState {
  const activeRunIds = new Set(snap.activeRuns.map((r) => r.id));
  const runsById: Record<string, Run> = {};
  for (const [id, run] of Object.entries(state.runsById)) {
    if (run.status === "running" || run.status === "waiting_decision") {
      if (activeRunIds.has(id)) runsById[id] = run;
    } else {
      runsById[id] = run;
    }
  }
  for (const run of snap.activeRuns) {
    runsById[run.id] = run;
  }

  const streamingTextByRun: Record<string, string> = {};
  const activeToolsByRun: Record<string, string[]> = {};
  for (const run of snap.activeRuns) {
    if (run.status === "running") {
      if (state.streamingTextByRun[run.id] !== undefined) {
        streamingTextByRun[run.id] = state.streamingTextByRun[run.id]!;
      }
      if (state.activeToolsByRun[run.id] !== undefined) {
        activeToolsByRun[run.id] = state.activeToolsByRun[run.id]!;
      }
    }
  }

  return {
    ...state,
    topics: [...snap.topics],
    threads: [...snap.threads],
    schedules: [...snap.schedules],
    runsById,
    streamingTextByRun,
    activeToolsByRun,
  };
}

function applyThreadMessages(
  state: WireMirrorState,
  threadId: string,
  messages: Message[],
  runs: Run[],
): WireMirrorState {
  const runsById = { ...state.runsById };
  for (const run of runs) {
    runsById[run.id] = run;
  }
  return {
    ...state,
    messagesByThread: {
      ...state.messagesByThread,
      [threadId]: [...messages],
    },
    runsById,
  };
}

function applySseWireEvent(state: WireMirrorState, event: SseEvent): WireMirrorState {
  switch (event.type) {
    case "topic.upsert":
      return { ...state, topics: upsertById(state.topics, event.topic) };
    case "topic.deleted":
      return { ...state, topics: state.topics.filter((t) => t.id !== event.topicId) };
    case "thread.upsert":
      return { ...state, threads: upsertById(state.threads, event.thread) };
    case "thread.deleted": {
      const messagesByThread = { ...state.messagesByThread };
      delete messagesByThread[event.threadId];
      return {
        ...state,
        threads: state.threads.filter((t) => t.id !== event.threadId),
        messagesByThread,
      };
    }
    case "message.upsert": {
      const current = state.messagesByThread[event.message.threadId] ?? [];
      return {
        ...state,
        messagesByThread: {
          ...state.messagesByThread,
          [event.message.threadId]: upsertById(current, event.message),
        },
      };
    }
    case "messages.rewound": {
      const current = state.messagesByThread[event.threadId] ?? [];
      return {
        ...state,
        messagesByThread: {
          ...state.messagesByThread,
          [event.threadId]: current.filter((m) => m.id < event.fromMessageId),
        },
      };
    }
    case "run.upsert": {
      const runsById = { ...state.runsById, [event.run.id]: event.run };
      if (event.run.status !== "running") {
        const streamingTextByRun = { ...state.streamingTextByRun };
        const activeToolsByRun = { ...state.activeToolsByRun };
        delete streamingTextByRun[event.run.id];
        delete activeToolsByRun[event.run.id];
        return { ...state, runsById, streamingTextByRun, activeToolsByRun };
      }
      return { ...state, runsById };
    }
    case "run.delta":
      return {
        ...state,
        streamingTextByRun: {
          ...state.streamingTextByRun,
          [event.runId]: (state.streamingTextByRun[event.runId] ?? "") + event.text,
        },
      };
    case "run.delta.reset": {
      const streamingTextByRun = { ...state.streamingTextByRun };
      delete streamingTextByRun[event.runId];
      return { ...state, streamingTextByRun };
    }
    case "run.tool": {
      const current = state.activeToolsByRun[event.runId] ?? [];
      if (event.phase === "started") {
        return {
          ...state,
          activeToolsByRun: {
            ...state.activeToolsByRun,
            [event.runId]: [...current, event.toolName],
          },
        };
      }
      const idx = current.indexOf(event.toolName);
      const nextTools =
        idx === -1 ? current : [...current.slice(0, idx), ...current.slice(idx + 1)];
      const activeToolsByRun = { ...state.activeToolsByRun };
      if (nextTools.length === 0) {
        delete activeToolsByRun[event.runId];
      } else {
        activeToolsByRun[event.runId] = nextTools;
      }
      return { ...state, activeToolsByRun };
    }
    case "schedule.upsert":
      return { ...state, schedules: upsertById(state.schedules, event.schedule) };
    case "schedule.deleted":
      return { ...state, schedules: state.schedules.filter((s) => s.id !== event.scheduleId) };
    default:
      return state;
  }
}

function makeTempDir(prefix = "mgb-contract8-"): string {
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

  return { received, disconnect, reconnect: open, drain };
}

function sortById<T extends { id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.id.localeCompare(b.id));
}

function computePendingCountByThread(state: WireMirrorState): Record<string, number> {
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

async function assertConvergedWithServer(
  inst: KernelAppInstance,
  mirror: WireMirrorState,
  threadId: string,
  opts?: { expectQuiescent?: boolean },
): Promise<void> {
  const serverState = await fetchJson<BootstrapSnapshot>(inst, "/api/state");
  const serverMsgs = await fetchJson<{ messages: Message[]; runs: Run[] }>(
    inst,
    `/api/threads/${encodeURIComponent(threadId)}/messages`,
  );
  const serverInbox = await fetchJson<{ decisions: DecisionRecord[] }>(inst, "/api/inbox");

  expect(sortById(mirror.topics)).toEqual(sortById(serverState.topics));
  expect(sortById(mirror.threads)).toEqual(sortById(serverState.threads));
  expect(sortById(mirror.schedules).map(normalizeSchedule)).toEqual(
    sortById(serverState.schedules).map(normalizeSchedule),
  );
  expect(mirror.messagesByThread[threadId] ?? []).toEqual(serverMsgs.messages);

  const clientThreadRuns = Object.values(mirror.runsById)
    .filter((r) => r.threadId === threadId)
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const serverThreadRuns = [...serverMsgs.runs].sort(
    (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );
  expect(clientThreadRuns).toEqual(serverThreadRuns);

  const expectedPendingByThread: Record<string, number> = {};
  for (const r of serverState.activeRuns) {
    if (r.status === "waiting_decision") {
      expectedPendingByThread[r.threadId] = (expectedPendingByThread[r.threadId] ?? 0) + 1;
    }
  }
  expect(computePendingCountByThread(mirror)).toEqual(expectedPendingByThread);

  const serverRunBoundInboxIds = serverInbox.decisions
    .filter((d) => d.runId !== null)
    .map((d) => d.id)
    .sort();
  const mirrorWaitingDecisionIds = Object.values(mirror.runsById)
    .flatMap((r) => (r.status === "waiting_decision" && r.decision !== null ? [r.decision.id] : []))
    .sort();
  expect(mirrorWaitingDecisionIds).toEqual(serverRunBoundInboxIds);

  if (opts?.expectQuiescent !== false) {
    const hasRunning = serverState.activeRuns.some((r) => r.status === "running");
    if (!hasRunning) {
      expect(mirror.streamingTextByRun).toEqual({});
      expect(mirror.activeToolsByRun).toEqual({});
    }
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

describe("HTTP + SSE State Consistency Contract (createKernelApp)", () => {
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

    let mirror = applyBootstrap(
      EMPTY_MIRROR,
      await fetchJson<BootstrapSnapshot>(inst, "/api/state"),
    );
    const maxActiveToolsSeen: number[] = [];
    const streamingSnapshots: string[] = [];

    const sse = await connectRealSsePipe(inst, (event) => {
      mirror = applySseWireEvent(mirror, event);
      if (event.type === "run.tool") {
        maxActiveToolsSeen.push((mirror.activeToolsByRun[event.runId] ?? []).length);
      }
      if (event.type === "run.delta") {
        streamingSnapshots.push(mirror.streamingTextByRun[event.runId] ?? "");
      }
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Convergence Topic", workspacePath: ws }),
    });

    const turnRes = await fetchJson<{ run: Run; replyText: string }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "List and read README" }) },
    );
    expect(turnRes.run.status).toBe("completed");
    expect(turnRes.replyText).toBe("Found README.md ok.");

    await sse.drain();

    expect(streamingSnapshots).toEqual(["Found ", "Found README.md ", "Found README.md ok."]);
    expect(Math.max(...maxActiveToolsSeen)).toBeGreaterThanOrEqual(1);
    expect(mirror.activeToolsByRun).toEqual({});
    expect(mirror.streamingTextByRun).toEqual({});

    const mirrorThread = mirror.threads.find((t) => t.id === thread.id);
    expect(mirrorThread?.todos).toEqual([{ id: "t1", text: "Check README", status: "done" }]);
    await assertConvergedWithServer(inst, mirror, thread.id);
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

    let mirror = applyBootstrap(
      EMPTY_MIRROR,
      await fetchJson<BootstrapSnapshot>(inst, "/api/state"),
    );
    let sawReset = false;
    let deltaRightAfterReset: string | undefined;
    let deltaBeforeReset: string | undefined;

    const sse = await connectRealSsePipe(inst, (event) => {
      if (event.type === "run.delta.reset") {
        deltaBeforeReset = mirror.streamingTextByRun[event.runId];
      }
      mirror = applySseWireEvent(mirror, event);
      if (event.type === "run.delta.reset") {
        sawReset = true;
        deltaRightAfterReset = mirror.streamingTextByRun[event.runId];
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

    expect(sawReset).toBe(true);
    expect(deltaBeforeReset).toBe("STALE_CORRUPT_PREFIX_");
    expect(deltaRightAfterReset).toBeUndefined();
    expect(mirror.streamingTextByRun).toEqual({});

    const finalMsgs = mirror.messagesByThread[thread.id] ?? [];
    const assistantMsg = finalMsgs.find((m) => m.role === "assistant");
    expect(assistantMsg?.content.text).toBe("CLEAN_RECOVERED_ANSWER");
    expect(assistantMsg?.content.text).not.toContain("STALE_CORRUPT_PREFIX_");

    await assertConvergedWithServer(inst, mirror, thread.id);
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

    let mirror = applyBootstrap(
      EMPTY_MIRROR,
      await fetchJson<BootstrapSnapshot>(inst, "/api/state"),
    );
    const sse = await connectRealSsePipe(inst, (event) => {
      mirror = applySseWireEvent(mirror, event);
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Decision Topic", workspacePath: ws }),
    });

    const askTurn = await fetchJson<{ run: Run; decisionCard: { id: string } | null }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "Ask me first" }) },
    );
    expect(askTurn.run.status).toBe("waiting_decision");
    await sse.drain();
    expect(computePendingCountByThread(mirror)[thread.id]).toBe(1);
    await assertConvergedWithServer(inst, mirror, thread.id);

    const resolveAsk = await fetchJson<{ ok: boolean; continuedRun: Run | null }>(
      inst,
      `/api/runs/${askTurn.run.id}/decision`,
      { method: "POST", body: JSON.stringify({ optionId: "safe" }) },
    );
    expect(resolveAsk.ok).toBe(true);
    expect(resolveAsk.continuedRun?.status).toBe("completed");
    await sse.drain();
    expect(computePendingCountByThread(mirror)).toEqual({});
    await assertConvergedWithServer(inst, mirror, thread.id);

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
    expect(computePendingCountByThread(mirror)[thread.id]).toBe(1);
    await assertConvergedWithServer(inst, mirror, thread.id);

    const resolveApproval = await fetchJson<{ ok: boolean; continuedRun: Run | null }>(
      inst,
      `/api/runs/${approvalTurn.run.id}/decision`,
      { method: "POST", body: JSON.stringify({ optionId: "approve" }) },
    );
    expect(resolveApproval.ok).toBe(true);
    expect(resolveApproval.continuedRun?.status).toBe("completed");
    expect(readFileSync(path.join(ws, "approved.txt"), "utf8")).toBe("approved content\n");

    await sse.drain();
    expect(computePendingCountByThread(mirror)).toEqual({});
    await assertConvergedWithServer(inst, mirror, thread.id);
  });

  it("4. converges across SSE disconnect mid-run, dropped frames, duplicate wire events, and reconnect resync", async () => {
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

    let mirror = applyBootstrap(
      EMPTY_MIRROR,
      await fetchJson<BootstrapSnapshot>(inst, "/api/state"),
    );
    const sse = await connectRealSsePipe(inst, (event) => {
      mirror = applySseWireEvent(mirror, event);
      if (
        event.type === "topic.upsert" ||
        event.type === "thread.upsert" ||
        event.type === "run.upsert" ||
        event.type === "message.upsert" ||
        event.type === "schedule.upsert"
      ) {
        mirror = applySseWireEvent(mirror, event);
      }
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Disconnect Topic", workspacePath: ws }),
    });

    const turnPromise = fetchJson<{ run: Run; replyText: string }>(
      inst,
      `/api/threads/${thread.id}/messages`,
      { method: "POST", body: JSON.stringify({ text: "Stream across disconnect" }) },
    );
    await partialSent.promise;
    await sse.drain();

    const activeRunId = Object.keys(mirror.streamingTextByRun)[0];
    if (!activeRunId) throw new Error("Expected activeRunId in streamingTextByRun");
    expect(mirror.streamingTextByRun[activeRunId]).toBe("PARTIAL_BEFORE_DROP_");
    expect(mirror.runsById[activeRunId]?.status).toBe("running");

    await sse.disconnect();
    midStreamGate.resolve();
    const completedTurn = await turnPromise;
    expect(completedTurn.run.status).toBe("completed");
    expect(completedTurn.replyText).toBe("PARTIAL_BEFORE_DROP_RESUMED_WHILE_OFFLINE");

    expect(mirror.runsById[activeRunId]?.status).toBe("running");
    expect(mirror.streamingTextByRun[activeRunId]).toBe("PARTIAL_BEFORE_DROP_");

    await sse.reconnect();
    mirror = applyBootstrap(mirror, await fetchJson<BootstrapSnapshot>(inst, "/api/state"));
    expect(mirror.streamingTextByRun).toEqual({});
    expect(mirror.activeToolsByRun).toEqual({});
    expect(computePendingCountByThread(mirror)).toEqual({});

    const freshThreadData = await fetchJson<{ messages: Message[]; runs: Run[] }>(
      inst,
      `/api/threads/${thread.id}/messages`,
    );
    mirror = applyThreadMessages(mirror, thread.id, freshThreadData.messages, freshThreadData.runs);

    await assertConvergedWithServer(inst, mirror, thread.id);
  });

  it("5. emits messages.rewound over SSE and restores workspace files on files_and_context rewind", async () => {
    let callCount = 0;
    const { inst, ws } = createTestServer({
      llmFetch: async () => {
        callCount += 1;
        if (callCount === 1) return sseText("REPLY_TURN_1");
        if (callCount === 2) {
          return sseToolCall("write_project_file", {
            path: "README.md",
            content: "# Mutated in Turn 2\n",
          });
        }
        return sseText("REPLY_TURN_2");
      },
    });

    let mirror = applyBootstrap(
      EMPTY_MIRROR,
      await fetchJson<BootstrapSnapshot>(inst, "/api/state"),
    );
    const sse = await connectRealSsePipe(inst, (event) => {
      mirror = applySseWireEvent(mirror, event);
    });

    const { thread } = await fetchJson<{ topic: Topic; thread: Thread }>(inst, "/api/topics", {
      method: "POST",
      body: JSON.stringify({ title: "Rewind Topic", workspacePath: ws }),
    });

    await fetchJson(inst, `/api/threads/${thread.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "MSG_TURN_1" }),
    });
    await fetchJson(inst, `/api/threads/${thread.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "MSG_TURN_2" }),
    });
    await sse.drain();
    expect(readFileSync(path.join(ws, "README.md"), "utf8")).toBe("# Mutated in Turn 2\n");

    const turn2UserMsg = (mirror.messagesByThread[thread.id] ?? []).find(
      (m) => m.content.text === "MSG_TURN_2",
    );
    if (!turn2UserMsg) throw new Error("Expected turn 2 user message");
    expect(turn2UserMsg.checkpointRef).toBeTruthy();

    await fetchJson(inst, `/api/threads/${thread.id}/rewind`, {
      method: "POST",
      body: JSON.stringify({ messageId: turn2UserMsg.id, mode: "files_and_context" }),
    });
    await sse.drain();

    expect(
      sse.received.some((ev) => ev.type === "messages.rewound" && ev.threadId === thread.id),
    ).toBe(true);
    expect(
      (mirror.messagesByThread[thread.id] ?? []).some((m) => m.content.text === "MSG_TURN_2"),
    ).toBe(false);
    expect(
      (mirror.messagesByThread[thread.id] ?? []).some((m) => m.content.text === "MSG_TURN_1"),
    ).toBe(true);
    expect(readFileSync(path.join(ws, "README.md"), "utf8")).toBe("# Protocol 8 Repo\n");
    await assertConvergedWithServer(inst, mirror, thread.id);
  });

  it("6. randomized seeded SSE fault-injection traces always converge to server ground truth", async () => {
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

      let mirror = applyBootstrap(
        EMPTY_MIRROR,
        await fetchJson<BootstrapSnapshot>(inst, "/api/state"),
      );
      let isDisconnected = false;

      const sse = await connectRealSsePipe(inst, (event) => {
        mirror = applySseWireEvent(mirror, event);
        if (rng() < 0.3 && event.type !== "run.delta" && event.type !== "run.delta.reset") {
          mirror = applySseWireEvent(mirror, event);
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
          mirror = applyBootstrap(mirror, await fetchJson<BootstrapSnapshot>(inst, "/api/state"));
          const thData = await fetchJson<{ messages: Message[]; runs: Run[] }>(
            inst,
            `/api/threads/${thread.id}/messages`,
          );
          mirror = applyThreadMessages(mirror, thread.id, thData.messages, thData.runs);
          await assertConvergedWithServer(inst, mirror, thread.id);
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
          await assertConvergedWithServer(inst, mirror, thread.id);
        }
      }

      if (isDisconnected) {
        await sse.reconnect();
        mirror = applyBootstrap(mirror, await fetchJson<BootstrapSnapshot>(inst, "/api/state"));
        const thData = await fetchJson<{ messages: Message[]; runs: Run[] }>(
          inst,
          `/api/threads/${thread.id}/messages`,
        );
        mirror = applyThreadMessages(mirror, thread.id, thData.messages, thData.runs);
      }
      await sse.drain();
      await assertConvergedWithServer(inst, mirror, thread.id);
      await sse.disconnect();
    }
  });
});
