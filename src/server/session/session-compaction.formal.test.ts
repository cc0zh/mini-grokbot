import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Message,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { DeskEventBus } from "../infra/desk-events.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { estimateProjected, resolveCompactionBudget } from "./context-footprint.js";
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
  JSON.stringify({
    summary: "summary #1",
    ledger_delta: [{ op: "add", kind: "constraint", text: "rule #1", source: 1 }],
  }),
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
      clock.advanceByMs(999);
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
