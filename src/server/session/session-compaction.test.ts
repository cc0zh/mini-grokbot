import { expect, it } from "vitest";
import {
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  streamDeltas,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import { createTurnProject } from "../http/turn-service-fixture.js";
import { encodeText } from "../infra/sql-primitives.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { checkpointText } from "./checkpoint-fixture.js";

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
  expect(JSON.stringify(third?.messages?.slice(0, 3))).toBe(
    JSON.stringify(first?.messages?.slice(0, 3)),
  );
  expect(JSON.stringify(third?.messages?.slice(0, -3))).toBe(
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
  for (const body of main) {
    expect(body.tools).toEqual(first?.tools);
    expect(body.messages?.slice(0, 3)).toEqual(first?.messages?.slice(0, 3));
  }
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
