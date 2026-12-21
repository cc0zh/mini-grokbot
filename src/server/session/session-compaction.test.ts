import { expect, it } from "vitest";
import { httpEndpoints } from "../../shared/http.js";
import {
  checkpointText,
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  streamDeltas,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import { createTurnProject, createTurnService } from "../http/turn-service-fixture.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { encodeText } from "../infra/sql-primitives.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";

const checkpoint = (summary = "完成 #1", operations: unknown[] = []) =>
  sseText(checkpointText(summary, operations));
const overflow = () =>
  Response.json(
    {
      error: {
        message: "maximum context length exceeded: prompt too long",
        code: "context_length_exceeded",
      },
    },
    { status: 400, headers: { "x-should-retry": "false" } },
  );
const isCheckpoint = (body: WireReq) =>
  body.messages?.some((m) => readWireMsgText(m).includes("<context-compaction>"));
const texts = (body: WireReq | undefined) => body?.messages?.map(readWireMsgText).join("\n") ?? "";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const large = "上下文压缩材料".repeat(2400);
const env = { SESSION_ROLL_TOKENS: "16000" };
const delta = [{ op: "add", kind: "constraint", source: 1, text: "遵守消息 1 的要求" }];

function deferredResponse() {
  let release: (res: Response) => void = () => {
    throw new Error("not initialized");
  };
  const response = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { response, release };
}

it("freezes the actual four-part request and reuses it byte for byte in a single shared-prefix stream", async () => {
  const main: WireReq[] = [];
  const checkpoints: WireReq[] = [];
  const gate = deferredResponse();
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (isCheckpoint(body)) {
        checkpoints.push(body);
        return gate.response;
      }
      main.push(body);
      return sseText("直接答复");
    }),
    { env },
  );
  const id = await fx.coworker();
  const addRule = async (summary: string) => {
    const response = await fx.post("/api/v1/desk/memory", {
      action: "create",
      scope: "topic",
      topicId: fx.topicId,
      kind: "rule",
      summary,
      detail: summary,
    });
    expect(response.status).toBe(201);
  };
  await addRule("保留初始约束");
  await fx.sendAndWait(id, "第一次");
  await fx.sendAndWait(id, "第二次");
  await addRule("本回合新增的规则");
  await fx.sendAndWait(id, large);
  await flush();
  expect(checkpoints).toHaveLength(1);
  const [first, second, third] = main;
  const shared = checkpoints[0];
  expect(texts(first)).toContain("保留初始约束");
  expect(texts(third)).toContain("本回合新增的规则");
  expect(JSON.stringify(third?.messages?.slice(0, 3))).not.toBe(
    JSON.stringify(first?.messages?.slice(0, 3)),
  );
  expect(JSON.stringify(third?.messages?.slice(0, 3))).toContain("本回合新增的规则");
  expect(JSON.stringify(third?.messages?.slice(0, -3))).not.toBe(
    JSON.stringify(second?.messages?.slice(0, -1)),
  );
  expect(JSON.stringify(shared?.tools)).toEqual(JSON.stringify(first?.tools));
  expect(JSON.stringify(shared?.messages?.slice(0, -2))).toEqual(JSON.stringify(third?.messages));
  expect(readWireMsgText(shared?.messages?.at(-2))).toBe("直接答复");
  expect(shared?.messages?.at(-1)?.role).toBe("user");
  expect(readWireMsgText(shared?.messages?.at(-1))).toContain("#5 user");
  const initialId = fx.store.listMessages(id)[0]?.id;
  const get = () => fx.store.sessions.getHandoffContext(id);
  expect(get().boundaryMsgId).toBeNull();
  expect(fx.store.workingState.list(id)).toEqual([]);
  gate.release(checkpoint("前序消息 1 和 #5", delta));
  await flush();
  expect(get().boundaryMsgId).toBeNull();
  await fx.sendAndWait(id, "提交");
  const committed = get();
  expect(committed.handoffSummary).toContain("<working-state>");
  expect(committed.handoffSummary).toContain(`[msg:${initialId}]`);
  expect(committed.handoffSummary).not.toContain("#5");
  expect(fx.store.workingState.list(id)).toMatchObject([
    { sourceMessageId: initialId, text: `遵守[msg:${initialId}] 的要求` },
  ]);
  expect(texts(main[3])).toContain(committed.handoffSummary);
  await fx.sendAndWait(id, "常规回合");
  expect(get()).toEqual(committed);
  expect(JSON.stringify(main[4]?.messages?.slice(0, -3))).toEqual(
    JSON.stringify(main[3]?.messages?.slice(0, -1)),
  );
  for (const body of main) expect(body.tools).toEqual(first?.tools);
  expect(main[1]?.messages?.slice(0, 3)).toEqual(first?.messages?.slice(0, 3));
  expect(main[2]?.messages?.slice(0, 3)).not.toEqual(first?.messages?.slice(0, 3));
  expect(checkpoints).toHaveLength(1);
});

it.each(["tool_call", "empty_text", "input_overflow"])(
  "isolates a shared %s once on exactly the same candidate, without executing a tool",
  async (failure) => {
    const requests: WireReq[] = [];
    const fx = await createTurnProject(
      modelTransport(({ body }) => {
        if (!isCheckpoint(body)) return sseText("answer");
        requests.push(body);
        if (requests.length === 1) {
          if (failure === "tool_call")
            return sseToolCall("write_project_file", { path: "unauthorized", content: "wrong" });
          if (failure === "empty_text") return sseText("    ");
          return overflow();
        }
        return checkpoint();
      }),
      { env },
    );
    const id = await fx.coworker();
    await fx.sendAndWait(id, large);
    await flush();
    expect(requests).toHaveLength(2);
    const [shared, isolated] = requests;
    expect(shared?.tools?.length).toBeGreaterThan(0);
    expect(isolated?.tools ?? []).toHaveLength(0);
    expect(readWireMsgText(isolated?.messages?.[0])).toContain("<context-compaction>");
    expect(isolated?.messages?.slice(1, -1)).toEqual(shared?.messages?.slice(1, -1));
    expect(fx.store.receipts.listReplayReceipts(id)).toHaveLength(0);
    await fx.sendAndWait(id, "next");
    expect(fx.store.sessions.getHandoffContext(id).handoffSummary).toContain("<segment");
    expect(requests).toHaveLength(2);
  },
);

it.each([
  { OPENAI_BACKGROUND_MODEL: "alternate" },
  { OPENAI_REASONING_EFFORT: "high", OPENAI_BACKGROUND_REASONING_EFFORT: "low" },
])("directly selects the isolated checkpoint route for %o", async (settings) => {
  const requests: Array<WireReq & { model?: string; reasoning_effort?: string }> = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      requests.push(body);
      return isCheckpoint(body) ? checkpoint() : sseText("done");
    }),
    { env: { ...env, ...settings } },
  );
  const id = await fx.coworker();
  await fx.sendAndWait(id, large);
  await flush();
  expect(requests).toHaveLength(2);
  expect(requests[1]?.model).toBe(settings.OPENAI_BACKGROUND_MODEL ?? "turn-model");
  expect(requests[1]?.tools ?? []).toEqual([]);
  expect(readWireMsgText(requests[1]?.messages?.[0])).toContain("<context-compaction>");
  await fx.sendAndWait(id, "start");
  expect(fx.store.sessions.getHandoffContext(id).boundaryMsgId).toBeTruthy();
});

it("uses the final physical usage anchor, never completion billing or the accumulated usage of several tool calls", async () => {
  const checkpoints: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body, user, results }) => {
      if (isCheckpoint(body)) {
        checkpoints.push(body);
        return checkpoint();
      }
      const usage = {
        prompt_tokens: user.includes("actual-high") ? 20_000 : 9000,
        prompt_tokens_details: { cached_tokens: 8000, cache_write_tokens: 500 },
        completion_tokens: 100_000,
      };
      if (!results.length)
        return streamDeltas(
          [
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call",
                  type: "function",
                  function: { name: "conversation_search", arguments: '{"query":"query"}' },
                },
              ],
            },
          ],
          { finishReason: "tool_calls", usage },
        )("turn-model");
      return streamDeltas([{ content: "short" }], { usage })("turn-model");
    }),
    { env },
  );
  const id = await fx.coworker();
  await fx.sendAndWait(id, "actual-low");
  await flush();
  expect(checkpoints).toHaveLength(0);
  await fx.sendAndWait(id, "actual-high");
  await flush();
  expect(checkpoints).toHaveLength(1);
});

it.each(["epoch", "prefix", "admission", "rollback"])(
  "guards an asynchronous result against %s changes and discards stale completions",
  async (mode) => {
    const gate = deferredResponse();
    const signals: AbortSignal[] = [];
    const fx = await createTurnProject(
      modelTransport(({ body, request }) => {
        if (isCheckpoint(body)) {
          signals.push(request.signal);
          return gate.response;
        }
        return sseText("done");
      }),
      { env },
    );
    const id = await fx.coworker();
    await fx.sendAndWait(id, large);
    await flush();
    expect(signals).toHaveLength(1);
    if (mode === "epoch") fx.store.mailbox.bumpThreadEpoch(id);
    if (mode === "prefix")
      fx.store.executor.db
        .prepare("UPDATE messages SET text=? WHERE thread_id=? AND position=1")
        .run(encodeText(`edited${large}`), id);
    if (mode === "rollback") {
      expect(() =>
        fx.store.transaction(() => {
          fx.store.mailbox.bumpThreadEpoch(id);
          throw new Error("rollback");
        }),
      ).toThrow("rollback");
    }
    if (mode === "admission") await fx.sendAndWait(id, "newer turn");
    expect(signals[0]?.aborted).toBe(mode === "epoch" || mode === "admission");
    gate.release(checkpoint("stale #1", delta));
    await flush();
    await fx.sendAndWait(id, "next");
    const committed = mode === "rollback";
    expect(Boolean(fx.store.sessions.getHandoffContext(id).handoffSummary)).toBe(committed);
    expect(fx.store.workingState.list(id)).toHaveLength(committed ? 1 : 0);
  },
);

it("rejects a header above the soft target and backs off the next settlement without writing ledger events", async () => {
  const clock = createDeterministicVirtualClock();
  let calls = 0;
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (!isCheckpoint(body)) return sseText("normal");
      calls++;
      return checkpoint("oversized #1", delta);
    }),
    { env: { SESSION_ROLL_TOKENS: "2000" }, clock },
  );
  const id = await fx.coworker();
  await fx.sendAndWait(id, large);
  await flush();
  await fx.sendAndWait(id, "still large");
  await flush();
  expect(calls).toBe(1);
  expect(fx.store.workingState.list(id)).toEqual([]);
  expect(fx.store.executor.db.prepare("SELECT count(*) n FROM working_state_events").get()?.n).toBe(
    0,
  );
  expect(fx.store.sessions.getHandoffContext(id).boundaryMsgId).toBeNull();
  clock.advanceByMs(59_999);
  await flush();
  expect(calls).toBe(1);
  clock.advanceByMs(1);
  await flush();
  expect(calls).toBe(2);
});

it("starts background compaction on old tool bytes below the soft token watermark", async () => {
  const checkpoints: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (isCheckpoint(body)) {
        checkpoints.push(body);
        return checkpoint();
      }
      return streamDeltas([{ content: "answer" }], {
        usage: { prompt_tokens: 9999, completion_tokens: 20 },
      })("turn-model");
    }),
  );
  const threadId = await fx.coworker();
  const { runId } = fx.store.startRun({ threadId, submissionId: "large", userText: "old output" });
  fx.store.receipts.recordTurnExecutions({
    threadId,
    runId,
    workspacePath: fx.workspace,
    executions: Array.from({ length: 7 }, (_, i) => ({
      seq: i + 1,
      llmTurnIndex: i + 1,
      toolName: "read_project_file",
      toolCallId: `call_${i}`,
      args: { path: "a" },
      ok: true,
      durationMs: 1,
      rawOutput: "x".repeat(40000),
    })),
  });
  fx.store.completeRun({ threadId, runId, replyText: "answer" });
  await fx.sendAndWait(threadId, "list");
  await flush();
  expect(checkpoints).toHaveLength(1);
  expect(checkpoints[0]?.messages?.filter((m) => m.role === "tool")).toHaveLength(7);
  await fx.sendAndWait(threadId, "commit");
  expect(fx.store.sessions.getHandoffContext(threadId).handoffSummary).toContain("<segment");
  expect(fx.store.receipts.listReplayReceipts(threadId)).toHaveLength(7);
});

it("aborts a live rebuild on checkpoint rewind and refuses the late generation", async () => {
  const gate = deferredResponse();
  const signals: AbortSignal[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body, results, user, request, secretary }) => {
      if (isCheckpoint(body)) {
        signals.push(request.signal);
        return gate.response;
      }
      if (!secretary && !results.length && !user.includes("after rewind")) {
        return sseToolCall("write_project_file", {
          path: "doc.txt",
          content: user.includes("baseline") ? "v1" : "v2",
        });
      }
      return sseText("ok");
    }),
    { files: { "doc.txt": "start" }, env },
  );
  const threadId = await fx.coworker();
  await fx.sendAndWait(threadId, "baseline");
  const cp = (await fx.projectView(fx.topicId, "checkpoints")).checkpoints[0];
  if (!cp) throw new Error("no checkpoint");
  await fx.sendAndWait(threadId, large);
  await flush();
  expect(signals).toHaveLength(1);
  await fx.perform("rewind_checkpoint", { checkpointId: cp.id, mode: "files_and_context" });
  expect(signals[0]?.aborted).toBe(true);
  gate.release(checkpoint("late #1", delta));
  await flush();
  await fx.sendAndWait(threadId, "after rewind");
  expect(fx.store.workingState.list(threadId)).toEqual([]);
  expect(fx.store.sessions.getHandoffContext(threadId).boundaryMsgId).toBeNull();
});

it("rebuilds just the appended suffix against a ready checkpoint and commits both source ledgers together", async () => {
  const requests: WireReq[] = [];
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (!isCheckpoint(body)) {
        main.push(body);
        return sseText("ok");
      }
      requests.push(body);
      return checkpoint(requests.length === 1 ? "covered #1" : "merged #1", delta);
    }),
    { env: { SESSION_ROLL_TOKENS: "16000", OPENAI_INPUT_LIMIT: "34000" } },
  );
  const id = await fx.coworker();
  const first = await fx.sendAndWait(id, "原文".repeat(8000));
  await flush();
  expect(requests).toHaveLength(1);
  const appended = fx.store.appendUserMessage(id, "附加".repeat(14000));
  expect((await fx.sendAndWait(id, "LATEST_TAIL"))?.status).toBe("completed");
  expect(requests).toHaveLength(2);
  expect(texts(requests[1])).toContain("covered [msg:");
  expect(texts(requests[1])).not.toContain("原文".repeat(100));
  expect(texts(requests[1])).toContain("附加".repeat(100));
  expect(texts(requests[1])).not.toContain("LATEST_TAIL");
  expect(texts(main.at(-1))).toContain("LATEST_TAIL");
  expect(fx.store.workingState.list(id).map((e) => e.sourceMessageId)).toEqual([
    first?.inputMessageId,
    appended,
  ]);
});

const limitEnv = { OPENAI_INPUT_LIMIT: "15000" };
const compactLarge = "老资料".repeat(6000);
const compactCheckpoint = (summary = "保留 #1") =>
  sseText(
    checkpointText(summary, [
      {
        op: "add",
        kind: "constraint",
        text: "核心约束 #1",
        source: 1,
      },
    ]),
  );

it("projects corrections and closes on a second roll with persistent source references and stable event indexes", async () => {
  let constraintId = "";
  let questionId = "";
  const requests: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      requests.push(body);
      if (requests.length === 1)
        return sseText(
          checkpointText("原先的要求 #1", [
            { op: "add", kind: "constraint", source: 1, text: "old policy" },
            { op: "add", kind: "open_question", source: 1, text: "pending question" },
          ]),
        );
      return sseText(
        checkpointText("消息 1–2 已核对，消息 888 不存在。", [
          { op: "add", kind: "context_gap", source: 99, text: "forged" },
          {
            op: "add",
            kind: "correction",
            source: 1,
            text: "new policy #1",
            replaces: "old policy #1",
            supersedes: constraintId,
          },
          {
            op: "close",
            id: questionId,
            source: 2,
            reason: "answered",
            note: "see message 2",
          },
        ]),
      );
    }),
  );
  const threadId = await fx.coworker();
  const ledger = () => fx.store.workingState.list(threadId);
  const add = (value: string) => fx.store.appendUserMessage(threadId, value);
  const first = add("old policy");
  const initial = await fx.perform("handoff_session", { threadId });
  expect(initial.handoffSummary).toContain(`[msg:${first}]`);
  const [constraint, question] = ledger();
  if (!constraint || !question) throw new Error("missing prior entries");
  constraintId = constraint.id;
  questionId = question.id;
  const second = add("new policy");
  const third = add("answer");
  const final = await fx.perform("handoff_session", { threadId });
  expect(texts(requests[1])).toContain(constraintId);
  expect(texts(requests[1])).toContain(questionId);
  // A stable message ID can contain the digits of the invalid ordinal.
  expect(final.handoffSummary).toContain(`[msg:${second}] [msg:${third}] 已核对， 不存在。`);
  expect(final.handoffSummary).toContain("closed:answered");
  expect(final.handoffSummary).toContain(`new policy [msg:${second}]`);
  expect(ledger()).toMatchObject([
    { status: "superseded", sourceMessageId: first },
    { status: "done", closeReason: "answered", closeNote: `see [msg:${third}]` },
    {
      status: "active",
      supersedes: constraintId,
      sourceMessageId: second,
      replaces: "old policy #1",
      text: `new policy [msg:${second}]`,
    },
  ]);
  const events = fx.store.executor.db
    .prepare("SELECT operation_id FROM working_state_events ORDER BY seq")
    .all();
  expect(events.map((row) => String(row.operation_id).split(":").at(-1))).toEqual([
    "0",
    "1",
    "1",
    "2",
  ]);
  expect(requests).toHaveLength(2);
});

it("reuses one successful generation while reducing a recent tail until the final request fits", async () => {
  const checkpoints: WireReq[] = [];
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (isCheckpoint(body)) {
        checkpoints.push(body);
        return compactCheckpoint("retained-tail-budget #1");
      }
      main.push(body);
      return sseText("done");
    }),
    { env: limitEnv },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, compactLarge);
  const recent = fx.store.appendUserMessage(id, "近".repeat(7700));
  expect((await fx.sendAndWait(id, "当前".repeat(1400)))?.status).toBe("completed");
  expect(checkpoints).toHaveLength(1);
  expect(main).toHaveLength(1);
  expect(texts(main[0])).toContain("retained-tail-budget");
  expect(texts(main[0])).not.toContain("近".repeat(600));
  expect(fx.store.sessions.getHandoffContext(id).boundaryMsgId).toBe(recent);
  expect(fx.store.executor.db.prepare("SELECT count(*) n FROM working_state_events").get()?.n).toBe(
    1,
  );
});

it("bounds the last checkpoint candidate for one oversized historical query and never trims the current ask", async () => {
  const candidate: WireReq[] = [];
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (!isCheckpoint(body)) {
        main.push(body);
        return sseText("ok");
      }
      candidate.push(body);
      return texts(body).includes(compactLarge) ? overflow() : compactCheckpoint("压缩单条消息 #1");
    }),
    { env: limitEnv },
  );
  const id = await fx.coworker();
  const source = fx.store.appendUserMessage(id, `开头${compactLarge}结尾`);
  const ask = "逐字保留🤖".repeat(450);
  expect((await fx.sendAndWait(id, ask))?.status).toBe("completed");
  expect(candidate).toHaveLength(3);
  expect(candidate.map((c) => Boolean(c.tools?.length))).toEqual([true, false, true]);
  expect(texts(candidate[2])).toContain("开头");
  expect(texts(candidate[2])).toContain("结尾");
  expect(texts(candidate[2])).toContain("#1 user");
  expect(texts(candidate[2])).not.toContain(ask);
  expect(texts(main[0])).toContain(ask);
  expect(texts(main[0])).toContain(`[msg:${source}]`);
  expect(fx.store.listMessages(id)[0]?.text).toEqual(`开头${compactLarge}结尾`);
});

it("expires a hung transport twice on the service clock before installing the structured safety net", async () => {
  const clock = createDeterministicVirtualClock();
  const signals: AbortSignal[] = [];
  const fx = await createTurnProject(
    modelTransport(({ request }) => {
      signals.push(request.signal);
      return new Promise<Response>(() => {});
    }),
    { clock },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, "必须保留约束");
  const pending = fx.perform("handoff_session", { threadId: id });
  await flush();
  expect(signals).toHaveLength(1);
  clock.advanceByMs(59_999);
  await flush();
  expect(signals[0]?.aborted).toBe(false);
  clock.advanceByMs(1);
  await flush();
  expect(signals.map((s) => s.aborted)).toEqual([true, false]);
  expect(fx.store.workingState.list(id)).toEqual([]);
  clock.advanceByMs(60_000);
  expect((await pending).rolled).toBe(true);
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  expect(fx.store.workingState.list(id).map((e) => e.kind)).toEqual(["constraint", "context_gap"]);
});

it.each(["hard_line", "provider_limit", "overflow"])(
  "recovers %s before resuming the exact pending tail",
  async (mode) => {
    const main: WireReq[] = [];
    const checkpoints: WireReq[] = [];
    const fx = await createTurnProject(
      modelTransport(({ body }) => {
        if (isCheckpoint(body)) {
          checkpoints.push(body);
          return compactCheckpoint();
        }
        main.push(body);
        if (mode === "overflow" && main.length === 1) return overflow();
        return sseText("recovered");
      }),
      {
        env:
          mode === "overflow"
            ? {}
            : mode === "hard_line"
              ? { OPENAI_CONTEXT_WINDOW: "24000" }
              : limitEnv,
      },
    );
    const id = await fx.coworker();
    const source = fx.store.appendUserMessage(id, compactLarge);
    const result = await fx.sendAndWait(id, "精确保留的当前要求");
    expect(result?.status).toBe("completed");
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(main).toHaveLength(mode === "overflow" ? 2 : 1);
    const final = main.at(-1);
    expect(texts(final)).not.toContain(compactLarge);
    expect(texts(final)).toContain(`[msg:${source}]`);
    expect(texts(final)).toContain("精确保留的当前要求");
    expect(texts(checkpoints[0])).toContain(compactLarge);
    expect(texts(checkpoints[0])).not.toContain("精确保留的当前要求");
    expect(fx.store.workingState.list(id)).toHaveLength(1);
    expect(fx.store.sessions.transcript(id).read({ message_id: source })).toMatchObject({
      ok: true,
      nextOffset: expect.any(Number),
    });
    if (mode === "overflow") {
      expect(main[0]?.messages?.at(-1)).toEqual(final?.messages?.at(-1));
      expect(main[0]?.tools).toEqual(final?.tools);
      expect(JSON.stringify(final).length).toBeLessThan(JSON.stringify(main[0]).length);
    }
  },
);

it("does not replay a tool when the next stream overflows", async () => {
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body, results }) => {
      if (isCheckpoint(body)) return compactCheckpoint();
      main.push(body);
      if (!results.length) return sseToolCall("read_project_file", { path: "doc.md" });
      return main.length === 2 ? overflow() : sseText("ok");
    }),
    { files: { "doc.md": "exact_tool_bytes" } },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, compactLarge);
  expect((await fx.sendAndWait(id, "continue"))?.status).toBe("completed");
  expect(main).toHaveLength(3);
  expect(main[1]?.messages?.slice(-3)).toEqual(main[2]?.messages?.slice(-3));
  expect(texts(main[2])).toContain("exact_tool_bytes");
  expect(fx.store.receipts.listReplayReceipts(id)).toHaveLength(1);
});

it("advances to a media-free candidate on image rejection, without mutating the original CAS reference", async () => {
  const requests: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (!isCheckpoint(body)) return sseText("success");
      requests.push(body);
      if (JSON.stringify(body).includes("data:image/png;base64"))
        return Response.json({ error: { message: "too many images in request" } }, { status: 400 });
      return compactCheckpoint();
    }),
    { env: { ...limitEnv, OPENAI_SUPPORTS_VISION: "true" } },
  );
  const threadId = await fx.coworker();
  const ep = httpEndpoints.deskUploadAttachment;
  const res = await fx.post(ep.path, {
    mimeType: "image/png",
    dataBase64: makeRealPng(32, 32).toString("base64"),
  });
  const { sha256 } = ep.json[200].parse(await res.json());
  const message_id = fx.store.appendUserMessage(
    threadId,
    `[attachment: ${sha256}] ${compactLarge}`,
  );
  expect((await fx.sendAndWait(threadId, "continue"))?.status).toBe("completed");
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[0])).toContain("data:image/png;base64");
  expect(JSON.stringify(requests[1])).not.toContain("data:image/png;base64");
  expect(texts(requests[1])).toContain("[Media removed by context compaction.]");
  expect(texts(requests[1])).toContain("candidate=hvideo");
  const page = fx.store.sessions.transcript(threadId).read({ message_id });
  expect(page.ok && page.text).toContain(sha256);
  expect(fx.store.workingState.list(threadId)).toHaveLength(1);
});

it("never sends an oversized irreducible user tail or installs rejected ledger writes", async () => {
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (isCheckpoint(body)) return compactCheckpoint();
      main.push(body);
      return sseText("unexpected");
    }),
    { env: limitEnv },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, compactLarge);
  const result = await fx.sendAndWait(id, compactLarge);
  expect(result).toMatchObject({ status: "failed", reason: "context_overflow" });
  expect(main).toEqual([]);
  expect(fx.store.sessions.getHandoffContext(id).boundaryMsgId).toBeNull();
  expect(fx.store.workingState.list(id)).toEqual([]);
});

it("recovers an oversized first-turn tool round, then keeps the shorter view for later requests", async () => {
  const bodies: WireReq[] = [];
  const calls: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body, results }) => {
      if (isCheckpoint(body)) {
        calls.push(body);
        return compactCheckpoint("已读过大输出 #1");
      }
      bodies.push(body);
      if (!results.length) return sseToolCall("read_project_file", { path: "large.txt" });
      if (bodies.length === 2) return overflow();
      if (bodies.length === 3) return sseToolCall("conversation_search", { query: "detail" });
      return sseText("recovered");
    }),
    { files: { "large.txt": "huge-body ".repeat(3500) } },
  );
  const id = await fx.coworker();
  expect((await fx.sendAndWait(id, "keep the exact user request"))?.status).toBe("completed");
  expect(calls).toHaveLength(1);
  expect(bodies).toHaveLength(4);
  expect(texts(bodies[1])).toContain("huge-body ".repeat(120));
  for (const body of bodies.slice(2)) {
    expect(texts(body)).toContain("keep the exact user request");
    expect(texts(body)).toContain("已读过大输出");
    expect(texts(body)).not.toContain("huge-body ".repeat(120));
  }
  const receipts = fx.store.receipts.listReplayReceipts(id);
  expect(receipts.map((r) => r.toolName)).toEqual(["read_project_file", "conversation_search"]);
  expect(receipts[0]?.replayText).toContain("huge-body ".repeat(120));
  expect(fx.store.workingState.list(id)[0]?.sourceMessageId).toBe(fx.store.listMessages(id)[0]?.id);
});

it("merges the ready segment exactly once when admission also crosses the hard limit", async () => {
  const main: WireReq[] = [];
  let calls = 0;
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (isCheckpoint(body)) {
        calls++;
        return compactCheckpoint("来自就绪结果 #1");
      }
      main.push(body);
      return sseText("ok");
    }),
    { env: { SESSION_ROLL_TOKENS: "15000", OPENAI_INPUT_LIMIT: "31000" } },
  );
  const id = await fx.coworker();
  await fx.sendAndWait(id, "材料".repeat(7200));
  await flush();
  expect(calls).toBe(1);
  expect(fx.store.sessions.getHandoffContext(id).boundaryMsgId).toBeNull();
  const tail = "后续".repeat(4700);
  await fx.sendAndWait(id, tail);
  expect(texts(main[1])).toContain("来自就绪结果");
  expect(texts(main[1])).toContain(tail);
  expect(fx.store.workingState.list(id)).toHaveLength(1);
  expect(fx.store.executor.db.prepare("SELECT count(*) n FROM working_state_events").get()?.n).toBe(
    1,
  );
  expect(main).toHaveLength(2);
  expect(calls).toBe(1);
});

it("advances the candidate ladder after both request shapes overflow, reducing paired tool bodies before dropping a round", async () => {
  const checkpoints: WireReq[] = [];
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (!isCheckpoint(body)) {
        main.push(body);
        return sseText("recovered");
      }
      checkpoints.push(body);
      return body.messages?.some((m) => m.role === "tool") ? overflow() : compactCheckpoint();
    }),
    { env: limitEnv },
  );
  const threadId = await fx.coworker();
  const { runId } = fx.store.startRun({
    threadId,
    submissionId: "large-tool",
    userText: "user quoted",
  });
  const output = "payload-".repeat(12_000);
  fx.store.receipts.recordTurnExecutions({
    threadId,
    runId,
    workspacePath: fx.workspace,
    executions: [
      {
        seq: 1,
        llmTurnIndex: 1,
        toolCallId: "call_1",
        toolName: "read_project_file",
        args: { path: "doc" },
        rawOutput: output,
        ok: true,
        durationMs: 1,
      },
    ],
  });
  fx.store.completeRun({ threadId, runId, replyText: "previous" });
  await fx.sendAndWait(threadId, "next");
  const shared = checkpoints.filter((body) => body.tools?.length);
  expect(shared.map((body) => /candidate=(\w+)/u.exec(texts(body))?.[1])).toEqual([
    "h0",
    "hall",
    "hmid",
  ]);
  const toolSizes = shared.map(
    (body) => readWireMsgText(body.messages?.find((m) => m.role === "tool")).length,
  );
  expect(toolSizes[0]).toBe(output.length);
  expect(readWireMsgText(shared[1]?.messages?.find((m) => m.role === "tool"))).toBe(
    "[Tool result removed by context compaction.]",
  );
  expect(toolSizes.at(-1)).toBe(0);
  for (const body of checkpoints) {
    const calls = body.messages?.filter((m) => m.tool_calls?.length).length;
    expect(body.messages?.filter((m) => m.role === "tool")).toHaveLength(calls ?? 0);
  }
  expect(texts(main[0])).toContain("核心约束");
  expect(texts(main[0])).not.toContain(output);
  expect(fx.store.receipts.listReplayReceipts(threadId)[0]?.replayText).toBe(output);
});

it.each(["offline", "transient", "invalid", "denied"])(
  "selects a structured safety net only on exhausted transport (%s)",
  async (mode) => {
    let calls = 0;
    const fx = await createTurnProject(
      modelTransport(({ body }) => {
        if (!isCheckpoint(body)) return sseText("done");
        calls++;
        if (mode === "denied")
          return Response.json(
            { error: { message: "invalid_request_error: unsupported parameters" } },
            { status: 422, headers: { "x-should-retry": "false" } },
          );
        if (mode === "invalid") return sseText("plain narrative");
        if (mode === "transient" && calls > 1) return compactCheckpoint();
        return Response.json(
          { error: { message: "connection refused" } },
          { status: 503, headers: { "x-should-retry": "false" } },
        );
      }),
    );
    const id = await fx.coworker();
    const source = fx.store.appendUserMessage(id, `严禁删除旧表。${compactLarge}`);
    const result = await fx.perform("handoff_session", { threadId: id });
    const entries = fx.store.workingState.list(id);
    if (mode === "invalid" || mode === "denied") {
      expect(result.rolled).toBe(false);
      expect(result.handoffSummary).toBeNull();
      expect(entries).toHaveLength(0);
      return;
    }
    expect(calls).toBe(2);
    expect(result.rolled).toBe(true);
    expect(result.handoffSummary).toContain(`[msg:${source}]`);
    if (mode === "offline") {
      expect(entries.map((e) => e.kind)).toEqual(["constraint", "context_gap"]);
      expect(result.handoffSummary).toContain("严禁删除旧表");
      expect(result.handoffSummary).toContain("模型不可用");
    } else {
      expect(entries).toHaveLength(1);
      expect(result.handoffSummary).toContain("核心约束");
    }
  },
);

it("conserves the physical provider anchor, then persists only valid image descriptions and serves them through FTS and read", async () => {
  const asset = "a".repeat(64);
  const fx = createTurnService(
    modelTransport(({ user }) => {
      if (user.includes("<context-compaction>"))
        return sseText(
          checkpointText(
            "附件 #1",
            [],
            [
              { asset, source: 1, description: "没有看过内容，仅知蓝鲸资料", seen: false },
              { asset: "other", source: 1, description: "伪造", seen: true },
            ],
          ),
        );
      return streamDeltas([{ content: "确认" }], {
        usage: {
          prompt_tokens: 17500,
          prompt_tokens_details: { cached_tokens: 5000 },
          completion_tokens: 1024,
        },
      })("turn-model");
    }),
  );
  await fx.sendAndWait("secretary", `[attachment: ${asset}] 第一份`);
  const telemetry = (await fx.session("secretary")).contextTelemetry;
  expect(telemetry?.footprint).toMatchObject({
    source: "provider_anchor",
    anchoredPromptTokens: 17500,
  });
  expect(telemetry?.usedTokens).toBe(17500 + (telemetry?.footprint.estimatedSuffixTokens ?? 0));
  expect(telemetry?.segments.reduce((n, s) => n + s.tokens, 0)).toBe(telemetry?.usedTokens);
  expect((await fx.perform("handoff_session", { threadId: "secretary" })).rolled).toBe(true);
  const page = fx.store.sessions.transcript("secretary");
  const found = page.search({ query: "蓝鲸" });
  if (!found.ok || !found.items[0]) throw new Error("missing indexed description");
  expect(page.read({ message_id: found.items[0].messageId })).toMatchObject({
    media: [{ asset, seen: false }],
  });
  expect(page.search({ query: "伪造" })).toMatchObject({ total: 0 });
});
