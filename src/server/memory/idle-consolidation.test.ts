import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { expect, it } from "vitest";
import { httpEndpoints } from "../../shared/http.js";
import {
  modelTransport,
  sseText,
  sseToolCall,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import {
  createTurnProject,
  createTurnService,
  createTurnTempDir,
} from "../http/turn-service-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { DAILY_CONSOLIDATION_INTERVAL_MS, IDLE_MS } from "./consolidation-trigger.js";
import { getMemoryStore } from "./memory.js";

const noChange = () => sseText('{"noop":true,"candidates":[]}');
const proposals = (...candidates: unknown[]) =>
  sseText(JSON.stringify({ noop: false, candidates }));
const env = { DESK_DISABLE_MEMORY_COMPACTION: "0" };
const transportKey = "x-magpie-session";
const convention = "发布清单必须使用北斗格式并附验收日期";
const prior = "发布清单使用旧版 ORBIT_197 格式";
const proposal = {
  category: "practice",
  summary: convention,
  detail: "所有版本都必须遵循北斗格式，记录验收日期，便于审计。",
  keywords: ["发布", "清单", "北斗", "验收日期"],
};
const memorySession = (r: Request) => r.headers.get(transportKey)?.startsWith("desk:compaction:");
const prefix = (body: WireReq) =>
  createHash("sha256")
    .update(JSON.stringify([body.tools, body.messages?.slice(0, 3)]))
    .digest("hex");

it("waits thirty minutes from the last activity on either role and gates the next daily pass across a disk restart", async () => {
  const dbPath = join(createTurnTempDir(), "cadence.db");
  const clock = createDeterministicVirtualClock();
  const calls: string[] = [];
  const model = modelTransport(({ request, user }) => {
    if (!memorySession(request))
      return sseText("已核实验收流程及操作版本，会在后续项目沿用这个约定。");
    calls.push(user);
    return noChange();
  });
  const fx = await createTurnProject(model, { clock, env, dbPath });
  const worker = await fx.coworker();
  const memory = getMemoryStore(fx.store);
  expect(IDLE_MS).toBe(1_800_000);
  expect(DAILY_CONSOLIDATION_INTERVAL_MS).toBe(86_400_000);
  for (let i = 0; i < 4; i++) {
    await fx.sendAndWait("secretary", `确认发布清单的验收流程，第 ${i} 版`);
    await fx.sendAndWait(worker, `保留发布清单的验收日期，第 ${i} 版`);
    clock.advanceByMs(15_000);
    await settle();
    expect(calls).toEqual([]);
  }
  clock.advanceByMs(IDLE_MS - 15_001);
  await fx.sendAndWait("secretary", "新增一期发布清单，先核验验收日期。");
  clock.advanceByMs(IDLE_MS - 1);
  await settle();
  expect(calls).toEqual([]);
  await fx.sendAndWait(worker, "新增二期发布清单，先核验验收日期。");
  clock.advanceByMs(IDLE_MS - 1);
  await settle();
  expect(calls).toEqual([]);
  clock.advanceByMs(1);
  await settle();
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain('role="secretary"');
  expect(calls[1]).toContain('role="coworker"');
  for (const scope of [null, fx.topicId])
    expect(memory.getWatermark(scope)).toMatchObject({ compactedSeq: 5, unmergedTurns: 0 });
  expect(clock.pendingDelays()).toEqual([]);
  await fx.sendAndWait(worker, "第三期投产采用双签验收流程，记录确认人。");
  clock.advanceByMs(IDLE_MS);
  await settle();
  expect(calls).toHaveLength(2);
  fx.close();
  expect(clock.pendingDelays()).toEqual([]);
  const reopened = createTurnService(model, { dbPath, clock, env });
  expect(await reopened.perform("consolidate_memory", {})).toEqual({
    status: "already_linted",
    lint: 0,
    afterLint: 0,
    created: 0,
    deadLetters: 0,
  });
  clock.advanceByMs(DAILY_CONSOLIDATION_INTERVAL_MS - IDLE_MS - 1);
  await settle();
  expect(calls).toHaveLength(2);
  clock.advanceByMs(1);
  await settle();
  expect(calls).toHaveLength(3);
  expect(calls.at(-1)).toContain("第三期投产");
  expect(calls.at(-1)).not.toContain("二期发布");
  expect(getMemoryStore(reopened.store).getWatermark(fx.topicId).compactedSeq).toBe(6);
  expect((await reopened.runConsolidationNow()).status).toBe("already_linted");
  expect(await reopened.perform("consolidate_memory", { force: true })).toMatchObject({
    status: "completed",
    lint: 0,
    afterLint: 0,
  });
  expect(calls).toHaveLength(3);
});

it("does not poll or consume today's pass when idle is empty and enforces the five-second scheduling floor", async () => {
  const clock = createDeterministicVirtualClock();
  let attempts = 0;
  const fx = createTurnService(
    modelTransport(({ request }) => {
      if (memorySession(request)) {
        attempts++;
        return noChange();
      }
      return sseText("好的，项目文档按这个规则处理。");
    }),
    { clock, env: { ...env, DESK_MEMORY_IDLE_MS: "10" } },
  );
  expect(clock.pendingDelays()).toEqual([5000]);
  clock.advanceByMs(5000);
  await settle();
  expect(clock.pendingDelays()).toEqual([]);
  expect(attempts).toBe(0);
  await fx.sendAndWait("secretary", "今后的发布文档必须标明验收负责人。");
  clock.advanceByMs(4999);
  await settle();
  expect(attempts).toBe(0);
  clock.advanceByMs(1);
  await settle();
  expect(attempts).toBe(1);
  expect((await fx.runConsolidationNow()).status).toBe("already_linted");
});

it("persists exponential backoff from one minute to one hour and retries the same input after restart", async () => {
  const dbPath = join(createTurnTempDir(), "retry.db");
  const clock = createDeterministicVirtualClock();
  const calls: string[] = [];
  const model = modelTransport(({ request, user }) => {
    if (!memorySession(request)) return sseText("同意验收范围");
    calls.push(user);
    if (calls.length > 8) return noChange();
    return Response.json(
      { error: { message: "503 Service Unavailable" } },
      { status: 503, headers: { "x-should-retry": "false" } },
    );
  });
  let fx = createTurnService(model, { clock, env, dbPath });
  await fx.sendAndWait("secretary", "发布清单采用北斗格式，附上验收范围。");
  clock.advanceByMs(IDLE_MS);
  await settle();
  for (const [index, minutes] of [1, 2, 4, 8, 16, 32, 60, 60].entries()) {
    expect(calls).toHaveLength(index + 1);
    expect(clock.nextDelayMs()).toBe(minutes * 60_000);
    if (index === 2) {
      fx.close();
      fx = createTurnService(model, { clock, env, dbPath });
    }
    expect((await fx.runConsolidationNow()).status).toBe("model_backoff");
    expect(getMemoryStore(fx.store).getWatermark(null).compactedSeq).toBe(0);
    clock.advanceByMs(minutes * 60_000 - 1);
    await settle();
    expect(calls).toHaveLength(index + 1);
    clock.advanceByMs(1);
    await settle();
  }
  expect(calls).toHaveLength(9);
  expect(new Set(calls).size).toBe(1);
  expect(getMemoryStore(fx.store).getWatermark(null).compactedSeq).toBe(1);
  expect((await fx.runConsolidationNow()).status).toBe("already_linted");
  expect(clock.pendingDelays()).toEqual([]);
});

it("cancels model transport at turn start, guards the entire pass and resumes without losing input", async () => {
  const clock = createDeterministicVirtualClock();
  const calls: string[] = [];
  const observations: boolean[] = [];
  let maintenanceSignal: AbortSignal | undefined;
  const model = modelTransport(async ({ request, user }) => {
    if (!memorySession(request)) {
      observations.push(maintenanceSignal?.aborted ?? false);
      return sseText("确认，按最新书面要求执行。");
    }
    calls.push(user);
    if (calls.length === 1) {
      maintenanceSignal = request.signal;
      await new Promise<void>((resolve) =>
        request.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return proposals({ ...proposal, basis: "ai_inferred" });
    }
    return noChange();
  });
  const fx = await createTurnProject(model, { clock, env });
  const worker = await fx.coworker();
  await fx.sendAndWait("secretary", "发布清单格式需要审批，等待项目反馈。");
  await fx.sendAndWait(worker, "旧验收项目保留原版式，等待下一次复核。");
  const active = fx.runConsolidationNow();
  await settle();
  expect(calls).toHaveLength(1);
  expect((await fx.perform("consolidate_memory", { force: true })).status).toBe(
    "consolidation_running",
  );
  await fx.sendAndWait(worker, "新审批流程取代旧版，后续须附确认人签名。");
  expect(observations.at(-1)).toBe(true);
  expect((await active).status).toBe("foreground_activity");
  const memory = getMemoryStore(fx.store);
  expect(memory.getWatermark(null).compactedSeq).toBe(0);
  expect(memory.listActiveExperiences(null)).toEqual([]);
  expect(calls).toHaveLength(1);
  clock.advanceByMs(IDLE_MS);
  await settle();
  expect(calls).toHaveLength(3);
  expect(calls[2]).toContain("新审批流程");
  expect(memory.getWatermark(null).compactedSeq).toBe(1);
  expect(memory.getWatermark(fx.topicId).compactedSeq).toBe(2);
});

it("rejects an invalidated claim in any field and grounds confirmed memories in live human sources without changing a frozen L1", async () => {
  const dbPath = join(createTurnTempDir(), "evidence.db");
  const prompts: string[] = [];
  const workers: WireReq[] = [];
  let origin = "",
    assistant = "";
  const fakeCredential = ["sk-proj-", "D3m0ExampleForRedactionOnly"].join("");
  const invalid = { ...proposal, basis: "ai_inferred" };
  const safeWorker = {
    category: "preference",
    basis: "user_verbatim",
    summary: "交付文档默认使用简体中文",
    detail: "对外材料、附件和发布说明都采用简体中文。",
    keywords: ["交付", "中文", "附件", "文档"],
  };
  let workerInput = "";
  const model = modelTransport(({ request, user, body, results, secretary }) => {
    if (memorySession(request)) {
      prompts.push(user);
      if (user.includes('scope="global" topicId='))
        return proposals(
          { ...invalid, summary: prior },
          { ...invalid, detail: "归档规范要求继续保留 ORBIT_197。" },
          { ...invalid, keywords: ["文档", prior] },
          { ...proposal, basis: "user_confirmed", originMessageId: assistant },
          { ...proposal, basis: "user_confirmed", originMessageId: "fabricated" },
          {
            ...proposal,
            basis: "user_verbatim",
            originMessageId: origin,
            summary: "不在用户原话中",
          },
          { ...proposal, basis: "user_confirmed", originMessageId: origin },
        );
      return proposals(
        { ...invalid, detail: prior },
        { ...safeWorker, originMessageId: workerInput },
      );
    }
    if (!secretary) workers.push(body);
    if (secretary && user.includes("<request>更正") && !results.length)
      return sseToolCall("working_state", {
        action: "add",
        kind: "correction",
        text: convention,
        replaces: prior,
      });
    if (secretary && user.includes("<request>更正") && results.length === 1)
      return sseToolCall("working_state", {
        action: "add",
        kind: "constraint",
        text: "对外沟通统一采用简体中文。",
      });
    return sseText("收到，已记录交付文档的约定。");
  });
  const fx = await createTurnProject(model, { dbPath });
  const { store, topicId } = fx;
  const memory = getMemoryStore(store);
  await fx.post(httpEndpoints.deskMutateMemory.path, {
    action: "create",
    scope: "global",
    kind: "rule",
    summary: "保留审计凭证",
    detail: "记录文档变更的责任人。",
  });
  const worker = await fx.coworker();
  await fx.sendAndWait("secretary", `暂时假设${prior}，等我确认。`);
  await fx.sendAndWait(worker, `${safeWorker.summary}。密钥请勿保存 ${fakeCredential}`);
  workerInput = store.listMessages(worker)[0]?.id ?? "";
  await fx.sendAndWait("secretary", `更正，今后确认${convention}。`);
  origin = store.listMessages("secretary").at(-2)?.id ?? "";
  assistant = store.listMessages("secretary").at(-1)?.id ?? "";
  const ledger = store.consolidation.settledLedger(null, Date.now());
  expect(ledger.map((e) => e.kind)).toEqual(["correction", "constraint"]);
  const pass = await fx.runConsolidationNow();
  expect(pass.status).toBe("completed");
  expect(pass.lint).toHaveLength(2);
  const [global, topic] = pass.lint;
  if (!global?.executed || !topic?.executed)
    throw new Error("Expected a committed batch for each role");
  expect(global.rejected.map((r) => r.reason)).toEqual([
    "rejected_claim",
    "rejected_claim",
    "rejected_claim",
    "unverified_source",
    "unverified_source",
    "unverified_source",
  ]);
  expect(topic.rejected.map((r) => r.reason)).toEqual(["rejected_claim"]);
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain(`<rejected-claim status="rejected">${prior}</rejected-claim>`);
    expect(prompt).not.toContain(fakeCredential);
  }
  expect(prompts[0]).toContain("<current>对外沟通统一采用简体中文。</current>");
  expect(prompts[1]).toContain("[REDACTED_SECRET]");
  expect(memory.listActiveExperiences(null)).toMatchObject([
    {
      item: {
        scope: "global",
        topicId: null,
        originMessageId: origin,
        basis: "user_confirmed",
        category: "practice",
        summary: convention,
      },
    },
  ]);
  expect(memory.listActiveExperiences(topicId)).toMatchObject([
    {
      item: {
        originMessageId: workerInput,
        basis: "user_verbatim",
        category: "preference",
        summary: safeWorker.summary,
      },
    },
  ]);
  expect(memory.getWatermark(null).ledgerSeq).toBe(ledger.at(-1)?.seq);
  expect(JSON.stringify(memory.queryDeskList({ kind: "experience", status: "all" }))).not.toContain(
    "ORBIT_197",
  );
  expect((await fx.runConsolidationNow({ force: true })).lint).toHaveLength(0);
  await fx.sendAndWait(worker, "检查原有文档的验收规范");
  fx.close();
  const restart = createTurnService(model, { dbPath });
  await restart.sendAndWait(worker, "再核对一次文档的验收日期");
  expect(new Set(workers.map(prefix)).size).toBe(1);
  expect(workers).toHaveLength(3);
  expect(JSON.stringify(workers)).not.toContain(convention);
  const fresh = await restart.createWorker({ topicId, name: "new" });
  await restart.sendAndWait(fresh.id, "请查验发布清单和文档约定");
  const current = JSON.stringify(workers.at(-1)?.messages?.slice(0, 3));
  expect(current).toContain("<memory-index");
  expect(current).toContain(convention);
  expect(current).toContain(safeWorker.summary);
  expect(current).not.toContain("ORBIT_197");
  expect(prefix(workers.at(-1) ?? {})).not.toBe(prefix(workers[0] ?? {}));
});

it("drains late settled ledger revisions once, excludes rewound inputs and separates lint from sequential file repair", async () => {
  const calls: string[] = [];
  let peak = 0,
    running = 0,
    initial = true;
  const file = "conventions.txt";
  const fileMemory = {
    category: "location",
    basis: "ai_inferred",
    summary: "发布文档登记表在 conventions.txt",
    detail: "归档验收记录前必须在 conventions.txt 填写日期。",
    relPath: file,
    keywords: ["归档", "登记表", "验收", "日期"],
  };
  const model = modelTransport(async ({ request, user }) => {
    if (!memorySession(request)) return sseText("收到，后续发布统一使用该清单。");
    const bucket = request.headers.get(transportKey)?.split(":").at(-1);
    const stage = user.match(/stage="([^"]+)"/u)?.[1];
    calls.push(`${stage}:${bucket}`);
    running++;
    peak = Math.max(peak, running);
    await settle();
    running--;
    if (initial) return proposals(fileMemory);
    if (stage === "afterLint") return proposals({ ...proposal, basis: "ai_inferred" });
    return noChange();
  });
  const fx = await createTurnProject(model, { files: { [file]: "验收记录" } });
  const worker = await fx.coworker();
  const { store, topicId } = fx;
  const secondTopic = await fx.createTopic({ title: "另一个工作区" });
  const worker2 = await fx.createWorker({ topicId: secondTopic.id, name: "second" });
  await fx.sendAndWait(worker, "发布文档登记表在 conventions.txt，记住今后在哪里核对日期。");
  const first = await fx.runConsolidationNow();
  expect(first.lint).toHaveLength(1);
  initial = false;
  calls.length = 0;
  await fx.sendAndWait("secretary", "以后每期发布采用登记表确认归档日期。");
  await fx.sendAndWait("secretary", "这句废弃的推测不属于主线。");
  const fromMessageId = store.listMessages("secretary").at(-2)?.id ?? "";
  await fx.perform("rewind_session", { threadId: "secretary", fromMessageId });
  const turns = store.consolidation.settledTurns(null);
  expect(turns).toHaveLength(1);
  expect(turns[0]?.userText).not.toContain("推测");
  await fx.sendAndWait(worker, "发布登记表中须列负责签字的审核人姓名。");
  await fx.sendAndWait(worker2.id, "回顾相关材料，确认交付日期。");
  writeFileSync(join(fx.workspace, file), "验收记录与责任人");
  const report = await fx.runConsolidationNow({ force: true });
  const order = [topicId, secondTopic.id].sort().map((id) => `lint:${id}`);
  expect(calls).toEqual(["lint:secretary", ...order, `afterLint:${topicId}`]);
  expect(peak).toBe(1);
  const [tidy] = report.afterLint;
  if (!tidy?.executed) throw new Error("expected file verification");
  expect(tidy.createdItems).toHaveLength(0);
  expect(tidy.rejected).toMatchObject([{ reason: "unverified_source" }]);
  expect(tidy.dirtyActions).toMatchObject([{ action: "refresh_sha256" }]);
  const source = turns[0]?.inputMessageId ?? "";
  const record = store.workingState.applyDelta({
    threadId: "secretary",
    batchId: "after-settlement",
    coveredMessageIds: [source],
    operations: [
      { op: "add", kind: "correction", text: convention, replaces: prior, sourceMessageId: source },
      { op: "add", kind: "open_question", text: "明天安排什么？", sourceMessageId: source },
    ],
  });
  expect(record.written).toBe(2);
  const delta = await fx.runConsolidationNow({ force: true });
  expect(delta.lint).toHaveLength(1);
  expect(calls.at(-1)).toBe("lint:secretary");
  expect((await fx.runConsolidationNow({ force: true })).lint).toHaveLength(0);
  expect(store.consolidation.settledLedger(null, Date.now())).toMatchObject([
    { kind: "correction" },
  ]);
});

it("drains long turns and human steers once, preserves the final correction and ignores failed or unsettled evidence", async () => {
  const prompts: string[] = [];
  let source = "";
  const fx = await createTurnProject(
    modelTransport(({ user, request }) => {
      if (!memorySession(request)) return sseText("收到");
      prompts.push(user);
      if (user.includes("FINAL_CORRECTION"))
        return proposals({ ...proposal, basis: "user_confirmed", originMessageId: source });
      return noChange();
    }),
  );
  const worker = await fx.coworker();
  const { store } = fx;
  for (let i = 0; i < 27; i++) {
    const run = store.startRun({
      threadId: worker,
      userText:
        i < 2
          ? `${"发行文档审计。".repeat(4800)}第${i}条 TAIL_SENTINEL_${i}`
          : `核对第${i}期发行文档，留存合规凭证。`,
      submissionId: `s-${i}`,
      ownerKind: "human",
    });
    if (i === 0)
      source = store.appendUserMessage(worker, `我确认${convention}。FINAL_CORRECTION`, "user");
    store.completeRun({ threadId: worker, runId: run.runId, replyText: "收到，待验收。" });
  }
  const failed = store.startRun({
    threadId: worker,
    userText: "这条未结算，INVALID_ATTEMPT",
    submissionId: "interrupted",
    ownerKind: "human",
  });
  store.workingState.applyDelta({
    threadId: worker,
    batchId: "failed",
    coveredMessageIds: [failed.inputMessage.id],
    operations: [
      {
        op: "add",
        kind: "constraint",
        text: "INVALID_LEDGER",
        sourceMessageId: failed.inputMessage.id,
      },
    ],
  });
  expect((await fx.runConsolidationNow()).status).toBe("foreground_activity");
  store.failAllRunningRuns(worker, "interrupted");
  const pass = await fx.runConsolidationNow();
  expect(pass.status).toBe("completed");
  expect(pass.lint).toHaveLength(3);
  expect(prompts.map((p) => p.match(/<turn index=/gu)?.length)).toEqual([1, 24, 2]);
  expect(prompts[0]).toContain(`<steer human="true" inputMessageId="${source}">`);
  expect(prompts[0]).toContain("TAIL_SENTINEL_0");
  expect(prompts[1]).toContain("TAIL_SENTINEL_1");
  expect(prompts.join("")).not.toMatch(/INVALID_ATTEMPT|INVALID_LEDGER/u);
  expect(getMemoryStore(store).listActiveExperiences(fx.topicId)).toMatchObject([
    { item: { summary: convention, originMessageId: source, basis: "user_confirmed" } },
  ]);
  expect(getMemoryStore(store).getWatermark(fx.topicId)).toMatchObject({
    compactedSeq: 27,
    unmergedTurns: 0,
  });
  expect((await fx.runConsolidationNow({ force: true })).lint).toHaveLength(0);
});

it("refuses to mark a changed file clean when a second edit races afterLint, then updates the reviewed item only", async () => {
  const relPath = "policy.txt";
  let itemId = "",
    release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const old = { ...proposal, category: "location", basis: "ai_inferred", relPath };
  let count = 0;
  const fx = await createTurnProject(
    modelTransport(async ({ user, request }) => {
      if (!memorySession(request)) return sseText("收到，文件内已标明验收约定。");
      if (user.includes('stage="lint"')) return proposals(old);
      count++;
      if (count === 1) await waiting;
      return proposals({
        ...old,
        summary: "交付清单在 policy.txt 按第 3 版核实",
        supersedesId: itemId,
      });
    }),
    { files: { [relPath]: "第一版" } },
  );
  const { store, topicId } = fx;
  const memory = getMemoryStore(store);
  await fx.sendAndWait(await fx.coworker(), "以后每次发布均须先检查 policy.txt 内的验收日期要求。");
  await fx.runConsolidationNow();
  const first = memory.listActiveExperiences(topicId)[0];
  if (!first) throw new Error("Missing file binding");
  itemId = first.item.id;
  writeFileSync(join(fx.workspace, relPath), "改动为第二版");
  const pass = fx.runConsolidationNow({ force: true });
  await settle();
  expect(count).toBe(1);
  const final = "第三版需要检查验收记录和清单";
  writeFileSync(join(fx.workspace, relPath), final);
  release();
  expect((await pass).afterLint).toMatchObject([{ executed: false, reason: "watermark_shifted" }]);
  expect(memory.listActiveExperiences(topicId)[0]?.fileSha256).toBe(first.fileSha256);
  const repair = await fx.runConsolidationNow({ force: true });
  expect(repair.afterLint).toMatchObject([
    {
      executed: true,
      noop: false,
      dirtyActions: [{ action: "superseded_by_candidate", id: itemId }],
    },
  ]);
  const [updated] = memory.listActiveExperiences(topicId);
  expect(updated?.fileSha256).toBe(createHash("sha256").update(final).digest("hex"));
  expect(memory.getById(itemId)?.supersededBy).toBe(updated?.item.id);
  expect(count).toBe(2);
});

it("keeps the model free for a pending session checkpoint then resumes at the original idle deadline", async () => {
  const clock = createDeterministicVirtualClock();
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let generation = 0,
    calls = 0;
  const fx = createTurnService(
    modelTransport(async ({ request, user }) => {
      if (memorySession(request)) {
        calls++;
        return noChange();
      }
      if (user.includes("<context-compaction>")) {
        generation++;
        await hold;
        return sseText("invalid checkpoint");
      }
      return sseText("核对完成。");
    }),
    { env: { ...env, SESSION_ROLL_TOKENS: "2000", DESK_MEMORY_IDLE_MS: "6000" }, clock },
  );
  await fx.sendAndWait("secretary", `后续清单请务必核对验收日期。${"旧文本".repeat(1400)}`);
  await settle();
  expect(generation).toBe(1);
  clock.advanceByMs(6_000);
  await settle();
  expect(calls).toBe(0);
  expect((await fx.runConsolidationNow({ force: true })).status).toBe("foreground_activity");
  release();
  await settle();
  clock.advanceByMs(5_000);
  await settle();
  expect(calls).toBe(1);
  expect(getMemoryStore(fx.store).getWatermark(null).compactedSeq).toBe(1);
});

it("distinguishes a rejected identifier from its replacement and refuses negative confirmations", async () => {
  let userId = "",
    pendingId = "";
  const approved = {
    summary: "本项目安装依赖必须用 pnpm",
    detail: "按锁文件安装，优先使用 pnpm。",
    keywords: ["包管理", "安装", "pnpm", "依赖"],
    category: "practice",
    basis: "user_confirmed",
  };
  const fx = createTurnService(
    modelTransport(({ request }) =>
      memorySession(request)
        ? proposals(
            {
              ...approved,
              originMessageId: pendingId,
              summary: "制品必须发布到归档库",
              detail: "制品必须在归档库发布。",
            },
            { ...approved, originMessageId: userId, summary: "本项目默认用 npm 安装依赖" },
            { ...approved, originMessageId: userId },
          )
        : sseText("已记录，等待下一步。"),
    ),
  );
  await fx.sendAndWait("secretary", "制品是否发布到归档库尚未确认。");
  await fx.sendAndWait("secretary", "我确认本项目安装依赖必须用 pnpm。");
  const inputs = fx.store.listMessages("secretary");
  pendingId = inputs[0]?.id ?? "";
  userId = inputs[2]?.id ?? "";
  fx.store.workingState.applyDelta({
    threadId: "secretary",
    coveredMessageIds: [userId],
    batchId: "manager",
    operations: [
      { op: "add", kind: "correction", text: "pnpm", replaces: "npm", sourceMessageId: userId },
    ],
  });
  const { lint } = await fx.runConsolidationNow();
  expect(lint).toMatchObject([
    {
      executed: true,
      rejected: [{ reason: "unverified_source" }, { reason: "rejected_claim" }],
      createdItems: [{ summary: approved.summary, basis: "user_confirmed" }],
    },
  ]);
});
