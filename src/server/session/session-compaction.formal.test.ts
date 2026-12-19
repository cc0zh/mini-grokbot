import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Message,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { DeskEventBus } from "../infra/desk-events.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { checkpointText } from "./checkpoint-fixture.js";
import { estimateProjected, resolveCompactionBudget } from "./context-footprint.js";
import {
  buildMiddleDeletionCandidate,
  minimalGenuineQuery,
  stripToolBodies,
} from "./history-reduction.js";
import { projectHistory } from "./segment-rebuild.js";
import { type CompactionFrame, SessionCompaction } from "./session-compaction.js";
import { createSessionStore } from "./session-store.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model = {
  id: "local",
  api: "openai-completions" as const,
  provider: "local",
};
const answer = (text: string): AssistantMessage => ({
  role: "assistant",
  model: model.id,
  provider: model.provider,
  api: model.api,
  stopReason: "stop",
  timestamp: 0,
  content: [{ type: "text", text }],
  usage: { ...cost, input: 6500, totalTokens: 6500, cost: { ...cost, total: 0 } },
});
const checkpoint = answer(
  checkpointText("summary #1", [{ op: "add", kind: "constraint", text: "rule #1", source: 1 }]),
);

function stateOf(input: string, responses: AssistantMessage[]) {
  const db = openDatabase(":memory:");
  const store = createSessionStore(db);
  const clock = createDeterministicVirtualClock();
  const events = new DeskEventBus();
  const session = new SessionCompaction(store, events.emitUpdate, clock);
  const threadId = store.ensureSecretarySession().id;
  const source = store.appendUserMessage(threadId, input);
  const shapes: string[] = [];
  const frame: CompactionFrame = {
    model,
    threadId,
    runEpoch: store.mailbox.getThreadEpoch(threadId),
    system: {
      role: "system",
      content: "static",
      timestamp: 0,
      toolsAdded: [{ name: "read", description: "read", parameters: {} }],
    },
    stablePrefix: "frozen",
    rules: [],
    vision: { supportsVision: false },
    budget: resolveCompactionBudget(30000, 4096, { SESSION_ROLL_TOKENS: "5000" }),
    route: {
      sessionId: threadId,
      mainEffort: "off",
      effort: "off",
      mainModel: model.id,
      model: {
        ...model,
        name: "local",
        baseUrl: "https://model.invalid",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 30000,
        maxTokens: 4096,
      },
      stream: (_model, context) => {
        const stream = createAssistantMessageEventStream();
        const first = context.messages[0];
        shapes.push(
          first?.role === "system" && first.toolsAdded?.length ? "shared_prefix" : "isolated",
        );
        const response = responses.shift();
        if (!response) throw new Error("unexpected extra request");
        stream.end(response);
        return stream;
      },
    },
  };
  const history = () =>
    projectHistory(frame, {
      messages: store.sessions.listMessagesSinceHandoffBoundary(threadId),
      receipts: [],
      ...store.sessions.getHandoffContext(threadId),
    });
  const start = (): void => session.afterTurn(frame, history(), answer("done"));
  return { db, store, threadId, source, history, session, frame, clock, start, shapes, events };
}

async function explore(
  input: string,
  responses: AssistantMessage[],
  run: (state: ReturnType<typeof stateOf>) => Promise<void>,
) {
  const state = stateOf(input, responses);
  try {
    await run(state);
    expect(responses).toHaveLength(0);
    expect(state.clock.pendingDelays()).toEqual([]);
  } finally {
    state.session.close();
    state.db.close();
  }
}

it.each(["tool_block", "tool_stop", "empty_text", "input_overflow"] as const)(
  "counts just one isolation for %s, coalesces re-entry and publishes only after the outer commit",
  async (mode) => {
    const failure = answer("ignored");
    if (mode === "tool_block")
      failure.content = [{ type: "toolCall", id: "bad", name: "read", arguments: {} }];
    if (mode === "tool_stop") failure.stopReason = "toolUse";
    if (mode === "empty_text") failure.content = [];
    if (mode === "input_overflow") {
      failure.stopReason = "error";
      failure.errorMessage = "input_overflow";
    }
    await explore(
      "大".repeat(4800),
      [failure, checkpoint],
      async ({ session, store, threadId, start, shapes, events }) => {
        start();
        start();
        expect(session.status(threadId)).toMatchObject({ phase: "running", generation: 1 });
        await flush();
        const reason = mode.startsWith("tool_") ? "tool_call" : mode;
        expect(session.status(threadId)).toMatchObject({
          phase: "ready",
          generation: 1,
          fallbacks: { [reason]: 1 },
        });
        expect(shapes).toEqual(["shared_prefix", "isolated"]);
        expect(() =>
          store.transaction(() => {
            expect(session.commitReadyAtTurnStart(threadId)?.kind).toBe("committed");
            expect(store.workingState.list(threadId)).toHaveLength(1);
            store.mailbox.bumpThreadEpoch(threadId);
            throw new Error("outer rollback");
          }),
        ).toThrow("outer rollback");
        expect(events.cursor()).toBe(0);
        expect(store.workingState.list(threadId)).toEqual([]);
        expect(session.status(threadId).phase).toBe("ready");
        expect(session.commitReadyAtTurnStart(threadId)?.kind).toBe("committed");
        expect(session.commitReadyAtTurnStart(threadId)).toBeUndefined();
        expect(store.workingState.list(threadId)).toHaveLength(1);
        expect(events.cursor()).toBe(1);
        expect(session.status(threadId).phase).toBe("idle");
      },
    );
  },
);

it("admits only the covered prefix when a concurrently appended live tail grows beyond 80% of soft", async () => {
  await explore(
    "旧".repeat(4800),
    [checkpoint],
    async ({ store, frame, history, threadId, session, start, source }) => {
      start();
      const tail = store.appendUserMessage(threadId, "尾".repeat(3700));
      await flush();
      const before = estimateProjected(history());
      expect(session.commitReadyAtTurnStart(threadId)?.kind).toBe("committed");
      const after = estimateProjected(history());
      expect(after).toBeGreaterThan(Math.floor(frame.budget.softLine * 0.8));
      expect(after).toBeLessThan(before);
      expect(store.sessions.getHandoffContext(threadId).boundaryMsgId).toBe(source);
      expect(store.sessions.listMessagesSinceHandoffBoundary(threadId).map((m) => m.id)).toEqual([
        tail,
      ]);
      expect(store.workingState.list(threadId)[0]?.sourceMessageId).toBe(source);
    },
  );
});

it.each(["hard", "buffer", "limit", "over"] as const)(
  "uses the exact %s boundary, waits only past the provider limit and cleans up the timer",
  async (mode) => {
    const state = stateOf("old".repeat(3000), []);
    const { store, threadId, history, frame, clock } = state;
    const session = new SessionCompaction(store, state.events.emitUpdate, clock, {
      foregroundWaitMs: 50,
    });
    const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    try {
      const initial = history();
      const current = store.appendUserMessage(threadId, "real request");
      const raw = [...initial, { role: "user" as const, content: "real request", timestamp: 0 }];
      const size = estimateProjected(raw);
      const hardLine = mode === "hard" ? size : size - 100;
      const providerInputLimit = mode === "over" ? size - 1 : mode === "limit" ? size : size + 100;
      const turn = session.beginTurn(
        {
          ...frame,
          budget: { ...frame.budget, hardLine, providerInputLimit },
          route: {
            ...frame.route,
            stream: (_model, _ctx, opts) => {
              const stream = createAssistantMessageEventStream();
              streams.push(stream);
              signals.push(opts?.signal);
              if (streams.length > 1) stream.end(checkpoint);
              return stream;
            },
          },
        },
        current,
        initial,
        new AbortController().signal,
      );
      let sent = false;
      const pending = turn.prepare(raw, false).then((value) => {
        sent = true;
        return value;
      });
      await flush();
      expect(streams).toHaveLength(mode === "hard" ? 0 : 1);
      expect(sent).toBe(mode !== "over");
      if (mode === "over") {
        clock.advanceByMs(49);
        await flush();
        expect(sent).toBe(false);
        clock.advanceByMs(1);
        const next = await pending;
        expect(signals[0]?.aborted).toBe(true);
        expect(streams).toHaveLength(2);
        expect(next?.at(-1)).toEqual(raw.at(-1));
        expect(JSON.stringify(next)).toContain("summary [msg:");
      } else {
        expect(await pending).toEqual(raw);
        if (mode !== "hard") {
          expect(session.status(threadId)).toMatchObject({
            phase: "running",
            trigger: "hard_line",
            coverBefore: current,
          });
          store.mailbox.bumpThreadEpoch(threadId, "settled");
          streams[0]?.end(checkpoint);
          await flush();
          expect(session.commitReadyAtTurnStart(threadId)?.kind).toBe("committed");
          expect(
            store.sessions.listMessagesSinceHandoffBoundary(threadId).map((m) => m.id),
          ).toEqual([current]);
        }
      }
    } finally {
      session.close();
      state.session.close();
      state.db.close();
    }
    expect(clock.pendingDelays()).toEqual([]);
  },
);

it("schedules failed rebuilds at one, five and fifteen minutes, then cancels on discard", async () => {
  await explore(
    "旧".repeat(4800),
    Array.from({ length: 4 }, () => answer("invalid")),
    async ({ clock, start, session, threadId, shapes }) => {
      start();
      await flush();
      for (const [index, delay] of [60_000, 300_000, 900_000].entries()) {
        expect(clock.nextDelayMs()).toBe(delay);
        clock.advanceByMs(delay - 1);
        await flush();
        expect(shapes).toHaveLength(index + 1);
        clock.advanceByMs(1);
        await flush();
        expect(shapes).toHaveLength(index + 2);
      }
      expect(clock.nextDelayMs()).toBe(900_000);
      session.discardPending(threadId);
      expect(clock.pendingDelays()).toEqual([]);
    },
  );
});

it("prioritizes a changed model over the soft line and watermark", async () => {
  await explore(
    "large".repeat(5000),
    [checkpoint, checkpoint],
    async ({ start, session, frame, threadId, history }) => {
      start();
      await flush();
      expect(session.status(threadId).trigger).toBe("soft_line");
      session.afterTurn(
        { ...frame, model: { ...frame.model, id: "changed" } },
        history(),
        answer("done"),
      );
      await flush();
      expect(session.status(threadId)).toMatchObject({ phase: "ready", trigger: "model_switch" });
    },
  );
});

it("rolls a net increase back even when the usage anchor reads high and retries only after the backoff", async () => {
  await explore(
    "小".repeat(190),
    [checkpoint, checkpoint],
    async ({ store, threadId, session, start, clock }) => {
      start();
      await flush();
      expect(session.commitReadyAtTurnStart(threadId)?.kind).toBe("rejected");
      expect(session.status(threadId)).toMatchObject({
        phase: "idle",
        backoff: { reason: "not_smaller", count: 1 },
      });
      expect(store.workingState.list(threadId)).toEqual([]);
      expect(
        store.executor.db.prepare("SELECT count(*) n FROM working_state_events").get()?.n,
      ).toBe(0);
      expect(store.sessions.getHandoffContext(threadId).handoffSummary).toBeNull();
      clock.advanceByMs(59_999);
      start();
      expect(session.status(threadId).phase).toBe("idle");
      clock.advanceByMs(1);
      start();
      await flush();
      expect(session.status(threadId)).toMatchObject({ phase: "ready", generation: 2 });
      store.mailbox.bumpThreadEpoch(threadId);
      expect(session.commitReadyAtTurnStart(threadId)).toBeUndefined();
    },
  );
});

it("merges an already ready checkpoint at the stream overflow fence without another model request", async () => {
  await explore(
    "旧".repeat(4800),
    [checkpoint],
    async ({ store, threadId, frame, session, start, history, shapes }) => {
      start();
      await flush();
      const initial = history();
      const input = store.appendUserMessage(threadId, "current");
      const turn = session.beginTurn(frame, input, initial, new AbortController().signal);
      const tail: Message = { role: "user", content: "current", timestamp: 1 };
      const replacement = await turn.prepare([...initial, tail], true);
      expect(replacement?.at(-1)).toEqual(tail);
      expect(JSON.stringify(replacement)).toContain("summary [msg:");
      expect(shapes).toEqual(["shared_prefix"]);
      expect(session.status(threadId).phase).toBe("idle");
      expect(store.workingState.list(threadId)).toHaveLength(1);
    },
  );
});

it("deletes the shortest middle-out prefix of whole closures, preserving parallel rounds, all users and closure zero", () => {
  const start = answer("prefix");
  const ask: Message = { role: "user", content: "real ask", timestamp: 1 };
  const last: Message = { role: "user", content: "second ask", timestamp: 2 };
  const call = answer("");
  call.content = ["a", "b"].map((id) => ({
    type: "toolCall",
    id,
    name: "run_code",
    arguments: {},
  }));
  const results: Message[] = ["b", "a"].map((toolCallId) => ({
    role: "toolResult",
    toolCallId,
    toolName: "run_code",
    timestamp: 0,
    content: [{ type: "text", text: "guest return" }],
    isError: false,
    details: {
      host_forced_content: "completedBeforeFailure",
      retained_facts: [
        { kind: "approval", id: "write" },
        { kind: "return", text: "discard" },
      ],
      ptc: { storedKeys: ["saved"], calls: [{ name: "write_project_file", status: "completed" }] },
    },
  }));
  const left = answer("left"),
    right = answer("right");
  const messages = [start, ask, left, call, ...results, right, last];
  const before = JSON.stringify(messages);
  const hall = stripToolBodies(messages);
  const wire = JSON.stringify(hall.map((m) => m.content));
  expect(wire).toContain("completedBeforeFailure");
  expect(wire).toContain("write_project_file");
  expect(wire).toContain("saved");
  expect(wire).toContain("[run_code return removed by context compaction.]");
  expect(wire).not.toMatch(/guest return|discard/u);
  for (const [max, expected] of [
    [7, [start, ask, left, right, last]],
    [5, [start, ask, left, right, last]],
    [4, [start, ask, right, last]],
    [3, [start, ask, last]],
    [2, undefined],
  ] as const) {
    expect(buildMiddleDeletionCandidate(messages, (ms) => ms.length <= max)).toEqual(expected);
  }
  expect(() => buildMiddleDeletionCandidate([start, call], () => true)).toThrow(
    "incomplete tool round",
  );
  expect(JSON.stringify(messages)).toBe(before);
  expect(
    minimalGenuineQuery(
      ["genuine", "/compact", "/reset", "<handoff-summary>old", "<desk-updates>"].map(
        (text, i) => ({
          author: "user",
          senderKind: "user",
          text,
          createdAt: new Date(0).toISOString(),
          id: String(i),
        }),
      ),
      1000,
    ),
  ).toMatchObject({ content: "genuine" });
});
