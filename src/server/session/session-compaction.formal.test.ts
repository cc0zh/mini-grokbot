import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Message,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import {
  type CompactionFrame,
  CompactionKernel,
  estimateProjected,
  resolveCompactionBudget,
  SessionCompaction,
} from "./session-compaction.js";
import { createSessionStore } from "./session-store.js";

const {
  SEGMENT_SUMMARY_HEADINGS,
  TOOL_RESULT_WATERMARK_BYTES,
  SegmentCheckpointFormatError,
  ProviderUsageAnchors,
  exceedsToolResultWatermark,
  measureContextFootprint,
  measurePair,
  parseSegmentCheckpoint,
  resolveMessageReferences,
  stripToolBodies,
  buildMiddleDeletionCandidate,
  minimalGenuineQuery,
  checkSegmentSize,
  overSoftLineOnlyByTail,
  prefixConflict,
  segmentPrefixDigest,
  fitsFinalRequest,
  projectHistory,
  fitSummary,
} = CompactionKernel;

function checkpointText(
  summary = "first",
  ledger: readonly unknown[] = [],
  media: readonly unknown[] = [],
  hints = "原词 #1",
) {
  return [
    ...SEGMENT_SUMMARY_HEADINGS.map(
      (h, i) => `## ${h}\n${i === 0 ? summary : i === 4 ? hints : "无"}`,
    ),
    "<ledger>",
    ...ledger.map((item) => JSON.stringify(item)),
    "</ledger>",
    "<media>",
    ...media.map((item) => JSON.stringify(item)),
    "</media>",
  ].join("\n");
}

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

it("explores strict net gain with ledger reserve, prefix conflicts and final request serialized byte limits", () => {
  const size = [0, 1, 20, 77, 78, 79, 80, 81, 99, 100, 101, 200];
  for (const currentTokens of size)
    for (const prefixTokens of size)
      for (const tail of [0, 1, 2, 10, 22, 99])
        for (const ledgerGrowth of [0, 1, 2, 20]) {
          const afterTokens = prefixTokens + tail;
          const input = { softLine: 101, afterTokens, currentTokens, prefixTokens, ledgerGrowth };
          const capped = afterTokens + ledgerGrowth <= 80;
          const smaller = afterTokens + ledgerGrowth < currentTokens;
          const onlyTail = tail > 0 && prefixTokens + ledgerGrowth <= 80 && smaller;
          expect(overSoftLineOnlyByTail(input)).toBe(onlyTail);
          expect(checkSegmentSize(input)).toBe(
            !smaller ? "not_smaller" : capped || onlyTail ? "fits" : "over_soft_line",
          );
        }

  const rows = Array.from({ length: 5 }, (_, i) => ({
    author: "user" as const,
    id: String(i),
    senderKind: "user" as const,
    text: String(i),
    createdAt: "2026-12-19T00:00:00.000Z",
  }));
  const history = {
    messages: rows,
    receipts: [],
    handoffSummary: null,
    boundaryMsgId: null,
  };
  for (let n = 1; n <= rows.length; n++) {
    const fence = { runEpoch: 5, coveredCount: n, prefixDigest: segmentPrefixDigest(history, n) };
    for (const epoch of [4, 5, 6]) {
      for (let len = 0; len <= rows.length; len++) {
        for (let edit = -1; edit <= rows.length; edit++) {
          const messages = rows
            .slice(0, len)
            .map((row, i) => (i === edit ? { ...row, text: "updated" } : row));
          const valid = epoch === 5 && len >= n && (edit < 0 || edit >= n);
          expect(prefixConflict(fence, epoch, { ...history, messages }) === null).toBe(valid);
        }
      }
    }
    for (const patch of [{ boundaryMsgId: "new" }, { handoffSummary: "changed" }])
      expect(prefixConflict(fence, 5, { ...history, ...patch })).toBe("prefix_changed");
  }

  const message = (content: string): Message => ({ role: "user", content, timestamp: 0 });
  const pair = measurePair([message("中".repeat(100))], [message("x".repeat(320))]);
  expect(pair.after.inputTokens).toBeLessThan(pair.before.inputTokens);
  expect(pair.after.serializedBytes).toBeGreaterThan(pair.before.serializedBytes);
  expect(fitsFinalRequest(pair, 1000)).toBe(false);
  const fits = measurePair([message("中".repeat(100))], [message("x".repeat(240))]);
  expect(fitsFinalRequest(fits, fits.after.inputTokens - 1)).toBe(false);
  expect(fitsFinalRequest(fits, fits.after.inputTokens)).toBe(true);
});

it("rewrites ranges/ledger references, rejects malformed model output without echoing secrets and reserves 25% for retrieval hints", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `row-${i + 1}`);
  const summary = "消息 3–5、9 #12 message 7, #999 [msg:previous] #r_receipt";
  expect(resolveMessageReferences(summary, ids)).toBe(
    "[msg:row-3] [msg:row-4] [msg:row-5] [msg:row-9] [msg:row-12] [msg:row-7] [msg:previous] #r_receipt",
  );
  const raw = checkpointText(
    summary,
    [
      { op: "add", kind: "constraint", source: 99, text: "out of range" },
      { op: "update", id: "q", text: "消息 #1-2", source: 1 },
      { op: "add", kind: "correction", source: 1, text: "消息 2 优先", replaces: "旧原话 #1" },
      { op: "close", id: "q", reason: "answered", source: 7, note: "message #7 已答 #0" },
    ],
    [{ asset: "picture", source: 1, description: "没有看过内容，需复查", seen: false }],
  );
  const parsed = parseSegmentCheckpoint(raw, ids);
  expect(parsed.sections.map((section) => section.heading)).toEqual(SEGMENT_SUMMARY_HEADINGS);
  expect(parsed.operations).toMatchObject([
    { sourceMessageId: undefined },
    { text: "[msg:row-1] [msg:row-2]" },
    { text: "[msg:row-2] 优先", replaces: "旧原话 #1", sourceMessageId: "row-1" },
    { note: "[msg:row-7] 已答 ", sourceMessageId: "row-7" },
  ]);
  expect(parsed.media).toMatchObject([{ asset: "picture", sourceMessageId: "row-1", seen: false }]);
  expect(resolveMessageReferences("#1–99999999999999999", ids)).toEqual("[msg:row-1]");
  expect(
    resolveMessageReferences("消息 1 已核对，消息 888 不存在。", [
      "f01ae687-da14-4e71-8885-027dcea48411",
    ]),
  ).toBe("[msg:f01ae687-da14-4e71-8885-027dcea48411] 已核对， 不存在。");

  const valid = checkpointText("first");
  expect(parseSegmentCheckpoint(valid.replace("</media>", ""), ["x"]).media).toEqual([]);
  const secret = "private-malformed-response";
  for (const malformed of [
    secret,
    valid.replace("## 检索线索", secret),
    valid.replace("first", ""),
    valid + secret,
    secret + valid,
    valid.replace("<ledger>", `<ledger>\n${secret}`),
    valid.replace("<media>", ""),
    checkpointText("first", [
      { op: "add", kind: "constraint", source: 1, text: secret, scope: "topic:abc" },
    ]),
    checkpointText("first", [
      { op: "add", kind: "open_question", source: 1, text: secret, replaces: "invalid" },
    ]),
    checkpointText("first", [{ op: "close", id: "a", reason: "answered", source: 1 }]),
    checkpointText("first", [], [{ asset: secret, source: 1, description: "unseen", seen: false }]),
    checkpointText(
      "first",
      [],
      [{ asset: secret, source: 1, description: "seen", seen: true }],
    ).replace("</media>", ""),
  ]) {
    expect(() => parseSegmentCheckpoint(malformed, ["x"])).toThrow(SegmentCheckpointFormatError);
    expect(() => parseSegmentCheckpoint(malformed, ["x"])).not.toThrow(secret);
  }

  const { sections } = parseSegmentCheckpoint(
    checkpointText("大".repeat(10000), [], [], "特征词 bridge.ts #1"),
    ["id"],
  );
  const fitted = fitSummary(sections, 360);
  expect(estimateTextTokens(fitted)).toBeLessThanOrEqual(360);
  for (const heading of SEGMENT_SUMMARY_HEADINGS) expect(fitted).toContain(`## ${heading}`);
  expect(fitted).toContain("特征词 bridge.ts [msg:id]");
});

it("prices settled prompt plus projected suffix without mixing admission scales and enforces integer watermarks", () => {
  const scope = { threadId: "t", model: "model", runEpoch: 1 };
  const prompt: Message[] = [
    {
      role: "system",
      content: "rules",
      timestamp: 0,
      toolsAdded: [{ name: "read", description: "read", parameters: {} }],
    },
    { role: "user", content: "hello", timestamp: 1 },
  ];
  const suffix: Message[] = [{ role: "user", content: "continuation", timestamp: 2 }];
  const usage = {
    inputTokens: 1000,
    cacheReadTokens: 800,
    cacheWriteTokens: 20,
    outputTokens: 999_999,
  };
  const anchors = new ProviderUsageAnchors();
  const all = [...prompt, ...suffix];
  const local = measureContextFootprint(scope, all, anchors);
  expect(local).toMatchObject({ source: "local_estimate", inputTokens: estimateProjected(all) });
  anchors.record(scope, prompt, usage);
  expect(measureContextFootprint(scope, all, anchors)).toEqual({
    source: "provider_anchor",
    inputTokens: 1820 + estimateProjected(suffix),
    anchoredPromptTokens: 1820,
    estimatedSuffixTokens: estimateProjected(suffix),
    serializedBytes: local.serializedBytes,
  });
  expect(measurePair(all, prompt)).toEqual({
    before: local,
    after: expect.objectContaining({
      source: "local_estimate",
      inputTokens: estimateProjected(prompt),
    }),
  });
  for (const change of [{ threadId: "other" }, { model: "other" }, { runEpoch: 2 }])
    expect(measureContextFootprint({ ...scope, ...change }, all, anchors)).toEqual(local);
  for (const changed of [
    [...all.slice(0, 1), ...suffix],
    [{ ...prompt[0], content: "changed" }, ...all.slice(1)],
    [{ ...prompt[0], toolsAdded: [] }, ...all.slice(1)],
    prompt.slice(0, 1),
  ] as Message[][])
    expect(measureContextFootprint(scope, changed, anchors).source).toBe("local_estimate");
  anchors.invalidate(scope.threadId);
  for (const n of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.2]) {
    anchors.record(scope, prompt, {
      ...usage,
      inputTokens: n,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(measureContextFootprint(scope, all, anchors)).toEqual(local);
  }

  expect(resolveCompactionBudget(128_000, 128_000)).toMatchObject({
    effectiveWindow: 96_000,
    outputReserveTokens: 32_000,
    softLine: 57_600,
    hardLine: 91_200,
    rebuildBudget: 11_520,
    providerInputLimit: 96_000,
  });
  expect(resolveCompactionBudget(273_000, 16_384).rebuildBudget).toBe(25_000);
  expect(
    resolveCompactionBudget(100_001, 4096, {
      SESSION_ROLL_TOKENS: "12000",
      OPENAI_INPUT_LIMIT: "89000",
    }),
  ).toMatchObject({
    effectiveWindow: 95905,
    softLine: 12000,
    rebuildBudget: 2400,
    hardLine: 91109,
    providerInputLimit: 89000,
  });
  const tool = (text: string): Message => ({
    role: "toolResult",
    toolName: "read",
    toolCallId: "a",
    isError: false,
    timestamp: 0,
    content: [{ type: "text", text }],
  });
  const body = "a".repeat(TOOL_RESULT_WATERMARK_BYTES - 3);
  expect(exceedsToolResultWatermark([tool(body), tool("好")])).toBe(false);
  expect(exceedsToolResultWatermark([tool(body), tool("好a")])).toBe(true);
  expect(exceedsToolResultWatermark([{ role: "user", content: body + body, timestamp: 1 }])).toBe(
    false,
  );
});
