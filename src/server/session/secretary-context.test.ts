import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import {
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  streamDeltas,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import {
  createTurnProject,
  createTurnService,
  createTurnTempDir,
} from "../http/turn-service-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { checkpointText } from "./checkpoint-fixture.js";

const threadId = "secretary";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function hashPrefix(body: WireReq) {
  return createHash("sha256")
    .update(JSON.stringify([body.tools, body.messages?.slice(0, 3)]))
    .digest("hex");
}

it("calls the live Secretary working_state port, delivers withdrawal once and forwards only current constraints in Worker tails across restarts", async () => {
  const dbPath = join(createTurnTempDir(), "restart.sqlite");
  const calls: WireReq[] = [];
  const workers: WireReq[] = [];
  const resultsSeen: Record<string, unknown>[] = [];
  let constraintId = "";
  const transport = modelTransport(({ secretary, body, user, results }) => {
    if (!secretary) {
      workers.push(body);
      return sseText("完成");
    }
    calls.push(body);
    const result = results.length ? JSON.parse(readWireMsgText(results.at(-1))) : null;
    if (result) resultsSeen.push(result);
    if (user.includes("<request>记约定")) {
      if (!result)
        return sseToolCall("working_state", {
          action: "add",
          kind: "constraint",
          text: "每次用中文",
        });
      if (results.length === 1)
        return sseToolCall("working_state", {
          action: "update",
          entry_id: result.id,
          text: "每次用简体中文",
        });
      if (results.length === 2) {
        constraintId = result.id;
        return sseToolCall("working_state", {
          action: "add",
          kind: "correction",
          text: "内部纠正",
          replaces: "旧观点",
        });
      }
      if (results.length === 3) return sseToolCall("working_state", { action: "list" });
    }
    if (user.includes("<request>撤回") && !result)
      return sseToolCall("working_state", {
        action: "close",
        entry_id: constraintId,
        reason: "withdrawn",
        note: "用户不再需要",
      });
    return sseText("收到");
  });
  const fx = await createTurnProject(transport, { dbPath });
  await fx.post("/api/v1/desk/memory", {
    action: "create",
    scope: "global",
    kind: "rule",
    summary: "保留冻结规矩",
    detail: "保留冻结规矩",
  });
  const worker = await fx.coworker();
  await fx.sendAndWait(threadId, "记约定");
  expect(resultsSeen).toMatchObject([
    { status: "active" },
    { supersedes: expect.any(String) },
    { kind: "correction" },
    { entries: [{ text: "每次用简体中文" }, { text: "内部纠正" }] },
  ]);
  await fx.sendAndWait(worker, "试运行");
  const tail = readWireMsgText(workers[0]?.messages?.at(-1));
  expect(tail).toContain("<global-constraints>");
  expect(tail).toContain("每次用简体中文");
  expect(tail).not.toContain("内部纠正");
  expect(
    estimateTextTokens(
      tail.match(/<global-constraints>[\s\S]*?<\/global-constraints>/u)?.[0] ?? "",
    ),
  ).toBeLessThanOrEqual(500);
  await fx.sendAndWait(threadId, "撤回");
  await fx.sendAndWait(threadId, "回顾");
  await fx.sendAndWait(worker, "再次运行");
  expect(JSON.stringify(workers[1])).not.toContain("每次用简体中文");
  expect(fx.store.listMessages(worker).some((m) => m.text.includes("global-constraints"))).toBe(
    false,
  );
  fx.close();
  const restart = createTurnService(transport, { dbPath });
  await restart.sendAndWait(threadId, "再次回顾");
  await restart.sendAndWait(worker, "检查重启");
  expect(
    calls.filter((c) => readWireMsgText(c.messages?.at(-1)).includes("<withdrawn ")),
  ).toHaveLength(1);
  expect(new Set(calls.map(hashPrefix)).size).toBe(1);
  expect(new Set(workers.map(hashPrefix)).size).toBe(1);
  expect(workers).toHaveLength(3);
});

it("resets with zero LLM calls, previews only unanswered users and invalidates pending generation after commit", async () => {
  const signals: AbortSignal[] = [];
  let calls = 0;
  const clock = createDeterministicVirtualClock();
  const fx = createTurnService(
    modelTransport(({ user, request }) => {
      calls++;
      if (user.includes("<context-compaction>")) {
        signals.push(request.signal);
        return new Promise<Response>(() => {});
      }
      return sseText("已答复");
    }),
    { clock, env: { SESSION_ROLL_TOKENS: "2000" } },
  );
  await fx.sendAndWait(threadId, `已回复的问题${"旧文本".repeat(1400)}`);
  await flush();
  expect(signals).toHaveLength(1);
  const unanswered = fx.store.appendUserMessage(
    threadId,
    `开头${"🚀".repeat(100)}中间省略${"后".repeat(90)}结尾`,
  );
  const count = calls;
  const epoch = fx.store.mailbox.getThreadEpoch(threadId);
  const reset = await fx.perform("reset_session_context", { threadId });
  expect(reset).toMatchObject({ reason: "user_reset", epoch: epoch + 1, messagesBefore: 3 });
  expect(calls).toBe(count);
  expect(signals[0]?.aborted).toBe(true);
  expect(reset.handoffSummary).toContain("上下文已由用户重置");
  expect(reset.resetNote).toContain(
    `[msg:${unanswered}] 开头${"🚀".repeat(58)}…${"后".repeat(58)}结尾`,
  );
  expect(reset.resetNote).not.toMatch(/已回复的问题|中间省略/u);
  const snapshot = await fx.session(threadId);
  expect(snapshot.contextTelemetry).toMatchObject({
    historyIncluded: 0,
    historyOmitted: 3,
    compaction: { phase: "idle" },
    footprint: { source: "local_estimate" },
  });
  expect(fx.store.sessions.transcript(threadId).search({ query: "中间省略" })).toMatchObject({
    total: 1,
  });
  expect(calls).toBe(count);
});

it("plans and commits an inclusive Secretary rewind with a stale-plan fence, atomic projection replay and after-commit abort", async () => {
  let pending: AbortSignal | undefined;
  const fx = createTurnService(
    modelTransport(({ request, user }) => {
      if (user.includes("<context-compaction>")) {
        pending = request.signal;
        return new Promise<Response>(() => {});
      }
      return sseText("已处理");
    }),
    { env: { SESSION_ROLL_TOKENS: "15000" } },
  );
  const { store } = fx;
  await fx.sendAndWait(threadId, "原本文档");
  const initial = store.listMessages(threadId);
  const ledger = store.workingState;
  const [first] = ledger.applyDelta({
    threadId,
    batchId: "initial",
    coveredMessageIds: [initial[0]?.id ?? ""],
    operations: [
      { op: "add", kind: "constraint", text: "原始规则", sourceMessageId: initial[0]?.id },
    ],
  }).entryIds;
  await fx.sendAndWait(threadId, "废弃修正");
  const fromMessageId = store.listMessages(threadId)[2]?.id ?? "";
  const args = { threadId, fromMessageId } as const;
  ledger.applyDelta({
    threadId,
    batchId: "correction",
    coveredMessageIds: [fromMessageId],
    operations: [
      { op: "update", entryId: first, text: "废弃内容", sourceMessageId: fromMessageId },
    ],
  });
  expect(ledger.list(threadId)[0]?.status).toBe("superseded");
  const stale = await fx.perform("rewind_session", { ...args, dryRun: true });
  await fx.sendAndWait(threadId, `无效尾部${"一".repeat(15000)}`);
  await flush();
  expect(pending?.aborted).toBe(false);
  expect(
    (await fx.action({ action: "rewind_session", ...args, planId: stale.planId })).status,
  ).toBe(409);
  expect(
    (await fx.action({ action: "rewind_session", ...args, fromMessageId: initial[1]?.id })).status,
  ).toBe(400);
  const plan = await fx.perform("rewind_session", { ...args, dryRun: true });
  expect(plan.deletedMessageIds).toHaveLength(4);
  expect(plan.subsequentUserMessageIds).toHaveLength(1);
  expect(() =>
    store.transaction(() => {
      store.rewind.commit(plan);
      expect(ledger.list(threadId)).toMatchObject([{ id: first, status: "active" }]);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(pending?.aborted).toBe(false);
  expect(ledger.list(threadId)).toHaveLength(2);
  const result = await fx.perform("rewind_session", { ...args, planId: plan.planId });
  expect(result).toMatchObject({
    committed: true,
    epoch: plan.epoch + 1,
    anchorMessageId: initial[1]?.id,
  });
  expect(pending?.aborted).toBe(true);
  expect(ledger.list(threadId)).toMatchObject([{ id: first, status: "active" }]);
  const snap = await fx.session(threadId);
  expect(snap.messages).toEqual(initial);
  expect(snap.runs).toHaveLength(1);
  expect(store.sessions.transcript(threadId).search({ query: "废弃" })).toMatchObject({ total: 0 });
  expect(store.sessions.transcript(threadId).read({ message_id: fromMessageId })).toMatchObject({
    ok: false,
  });
  expect(store.listMessages(threadId)).toHaveLength(6);
});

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
  await fx.sendAndWait(threadId, `[attachment: ${asset}] 第一份`);
  const telemetry = (await fx.session(threadId)).contextTelemetry;
  expect(telemetry?.footprint).toMatchObject({
    source: "provider_anchor",
    anchoredPromptTokens: 17500,
  });
  expect(telemetry?.usedTokens).toBe(17500 + (telemetry?.footprint.estimatedSuffixTokens ?? 0));
  expect(telemetry?.segments.reduce((n, s) => n + s.tokens, 0)).toBe(telemetry?.usedTokens);
  expect((await fx.perform("handoff_session", { threadId })).rolled).toBe(true);
  const page = fx.store.sessions.transcript(threadId);
  const found = page.search({ query: "蓝鲸" });
  if (!found.ok || !found.items[0]) throw new Error("missing indexed description");
  expect(page.read({ message_id: found.items[0].messageId })).toMatchObject({
    media: [{ asset, seen: false }],
  });
  expect(page.search({ query: "伪造" })).toMatchObject({ total: 0 });
});
