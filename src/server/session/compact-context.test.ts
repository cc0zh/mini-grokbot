import { expect, it } from "vitest";
import { httpEndpoints } from "../../shared/http.js";
import {
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import { createTurnProject } from "../http/turn-service-fixture.js";
import { makeRealPng } from "../infra/png-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { checkpointText } from "./checkpoint-fixture.js";
import { COMPACTION_PROTOCOL } from "./compaction-protocol.js";

const overflow = () =>
  Response.json(
    { error: { message: "maximum context length exceeded", code: "context_length_exceeded" } },
    { status: 400, headers: { "x-should-retry": "false" } },
  );
const isCheckpoint = (body: WireReq) =>
  body.messages?.some((m) => readWireMsgText(m).includes(COMPACTION_PROTOCOL));
const text = (body: WireReq | undefined) => body?.messages?.map(readWireMsgText).join("\n") ?? "";
const checkpoint = (summary = "保留 #1") =>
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
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const large = "老资料".repeat(6000);
const env = { OPENAI_INPUT_LIMIT: "15000" };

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
  expect(text(requests[1])).toContain(constraintId);
  expect(text(requests[1])).toContain(questionId);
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
        return checkpoint("retained-tail-budget #1");
      }
      main.push(body);
      return sseText("done");
    }),
    { env },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, large);
  const recent = fx.store.appendUserMessage(id, "近".repeat(7700));
  expect((await fx.sendAndWait(id, "当前".repeat(1400)))?.status).toBe("completed");
  expect(checkpoints).toHaveLength(1);
  expect(main).toHaveLength(1);
  expect(text(main[0])).toContain("retained-tail-budget");
  expect(text(main[0])).not.toContain("近".repeat(600));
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
      return text(body).includes(large) ? overflow() : checkpoint("压缩单条消息 #1");
    }),
    { env },
  );
  const id = await fx.coworker();
  const source = fx.store.appendUserMessage(id, `开头${large}结尾`);
  const ask = "逐字保留🤖".repeat(450);
  expect((await fx.sendAndWait(id, ask))?.status).toBe("completed");
  expect(candidate).toHaveLength(3);
  expect(candidate.map((c) => Boolean(c.tools?.length))).toEqual([true, false, true]);
  expect(text(candidate[2])).toContain("开头");
  expect(text(candidate[2])).toContain("结尾");
  expect(text(candidate[2])).toContain("#1 user");
  expect(text(candidate[2])).not.toContain(ask);
  expect(text(main[0])).toContain(ask);
  expect(text(main[0])).toContain(`[msg:${source}]`);
  expect(fx.store.listMessages(id)[0]?.text).toEqual(`开头${large}结尾`);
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
          return checkpoint();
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
              : env,
      },
    );
    const id = await fx.coworker();
    const source = fx.store.appendUserMessage(id, large);
    const result = await fx.sendAndWait(id, "精确保留的当前要求");
    expect(result?.status).toBe("completed");
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(main).toHaveLength(mode === "overflow" ? 2 : 1);
    const final = main.at(-1);
    expect(text(final)).not.toContain(large);
    expect(text(final)).toContain(`[msg:${source}]`);
    expect(text(final)).toContain("精确保留的当前要求");
    expect(text(checkpoints[0])).toContain(large);
    expect(text(checkpoints[0])).not.toContain("精确保留的当前要求");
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
      if (isCheckpoint(body)) return checkpoint();
      main.push(body);
      if (!results.length) return sseToolCall("read_project_file", { path: "doc.md" });
      return main.length === 2 ? overflow() : sseText("ok");
    }),
    { files: { "doc.md": "exact_tool_bytes" } },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, large);
  expect((await fx.sendAndWait(id, "continue"))?.status).toBe("completed");
  expect(main).toHaveLength(3);
  expect(main[1]?.messages?.slice(-3)).toEqual(main[2]?.messages?.slice(-3));
  expect(text(main[2])).toContain("exact_tool_bytes");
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
      return checkpoint();
    }),
    { env: { ...env, OPENAI_SUPPORTS_VISION: "true" } },
  );
  const threadId = await fx.coworker();
  const ep = httpEndpoints.deskUploadAttachment;
  const res = await fx.post(ep.path, {
    mimeType: "image/png",
    dataBase64: makeRealPng(32, 32).toString("base64"),
  });
  const { sha256 } = ep.json[200].parse(await res.json());
  const message_id = fx.store.appendUserMessage(threadId, `[attachment: ${sha256}] ${large}`);
  expect((await fx.sendAndWait(threadId, "continue"))?.status).toBe("completed");
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[0])).toContain("data:image/png;base64");
  expect(JSON.stringify(requests[1])).not.toContain("data:image/png;base64");
  expect(text(requests[1])).toContain("[Media removed by context compaction.]");
  expect(text(requests[1])).toContain("candidate=hvideo");
  const page = fx.store.sessions.transcript(threadId).read({ message_id });
  expect(page.ok && page.text).toContain(sha256);
  expect(fx.store.workingState.list(threadId)).toHaveLength(1);
});

it("never sends an oversized irreducible user tail or installs rejected ledger writes", async () => {
  const main: WireReq[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body }) => {
      if (isCheckpoint(body)) return checkpoint();
      main.push(body);
      return sseText("unexpected");
    }),
    { env },
  );
  const id = await fx.coworker();
  fx.store.appendUserMessage(id, large);
  const result = await fx.sendAndWait(id, large);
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
        return checkpoint("已读过大输出 #1");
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
  expect(text(bodies[1])).toContain("huge-body ".repeat(120));
  for (const body of bodies.slice(2)) {
    expect(text(body)).toContain("keep the exact user request");
    expect(text(body)).toContain("已读过大输出");
    expect(text(body)).not.toContain("huge-body ".repeat(120));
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
        return checkpoint("来自就绪结果 #1");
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
  expect(text(main[1])).toContain("来自就绪结果");
  expect(text(main[1])).toContain(tail);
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
      return body.messages?.some((m) => m.role === "tool") ? overflow() : checkpoint();
    }),
    { env },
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
  expect(shared.map((body) => /candidate=(\w+)/u.exec(text(body))?.[1])).toEqual([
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
  expect(text(main[0])).toContain("核心约束");
  expect(text(main[0])).not.toContain(output);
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
        if (mode === "transient" && calls > 1) return checkpoint();
        return Response.json(
          { error: { message: "connection refused" } },
          { status: 503, headers: { "x-should-retry": "false" } },
        );
      }),
    );
    const id = await fx.coworker();
    const source = fx.store.appendUserMessage(id, `严禁删除旧表。${large}`);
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
