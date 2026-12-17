import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTurnDriver } from "../contracts/driver-port.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createCoworkerSessionOp, handoffSessionOp } from "./project-operations.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";

async function waitForThreadIdle(
  fx: ReturnType<typeof createNarrowRuntimeContextFixture>,
  threadId: string,
): Promise<void> {
  const isIdle = () =>
    fx.store.transaction(() => {
      const activeRun = fx.store.getActiveRunId(threadId);
      const worker = fx.store.getWorkerSession(threadId);
      return activeRun === null && worker?.workerState !== "running";
    }, "BEGIN");
  if (isIdle()) return;
  const ac = new AbortController();
  const cursor = fx.events.cursor();
  try {
    for await (const _evt of fx.events.follow(cursor, ac.signal)) {
      if (isIdle()) {
        ac.abort();
        return;
      }
    }
  } finally {
    ac.abort();
  }
}

describe("session-handoff in-place continue-as-new & multi-roll hard-rule preservation", () => {
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  afterEach(() => {
    while (fixtures.length > 0) {
      fixtures.pop()?.close();
    }
  });

  it("rolls worker session in-place preserving workerSessionId and retains owner hard rules + cumulative archived counts across 3 consecutive threshold rolls", async () => {
    const echoDriver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      executeTurn: async (req) => {
        const text = req.promptSpec.inputText;
        return makeCompletedTurnResult(`已记录会话内容：${text.slice(0, 36)}`);
      },
    };

    let drainFn: ((targetThreadId?: string) => void) | undefined;
    const fx = createNarrowRuntimeContextFixture({
      driver: echoDriver,
      env: {
        SESSION_ROLL_TOKENS: "120",
      },
      onDrainMailbox: (targetThreadId) => drainFn?.(targetThreadId),
    });
    fixtures.push(fx);
    const engine = createSessionTurnEngine(fx.ctx);
    drainFn = (targetThreadId) => engine.drainMailbox(targetThreadId);

    const topic = fx.ctx.createTopic({
      title: "Rolling Handoff Topic",
      autoDispatch: false,
    });

    // 1. Explicit Continue-As-New handoff_session rolls in-place keeping exact workerSessionId
    const createdA = createCoworkerSessionOp(fx.ctx, {
      topicId: topic.id,
      name: "原地交接同事",
    });
    expect(createdA.status).toBe(201);
    if (createdA.status !== 201) return;
    const workerAId = createdA.data.id;

    const seedSend = await engine.sendMessage(workerAId, {
      submissionId: randomUUID(),
      text: "初始化任务上下文并落定阶段锚点",
    });
    expect(seedSend.status).toBe(200);
    await waitForThreadIdle(fx, workerAId);

    const handoffRes = handoffSessionOp(fx.ctx, workerAId, "kernel continue-as-new verification");
    expect(handoffRes.status).toBe(200);
    if (handoffRes.status !== 200) return;
    expect(handoffRes.data.rolled).toBe(true);
    expect(handoffRes.data.previousSessionId).toBe(workerAId);
    expect(handoffRes.data.activeSessionId).toBe(workerAId);
    expect((handoffRes.data.handoffSummary ?? "").length).toBeGreaterThan(0);

    // 2. Three consecutive automatic threshold rolls preserve owner hard rules & record cumulative archived counts
    const createdB = createCoworkerSessionOp(fx.ctx, {
      topicId: topic.id,
      name: "长会话滚动交接验证",
    });
    expect(createdB.status).toBe(201);
    if (createdB.status !== 201) return;
    expect(createdB.data.sessionKind).toBe("coworker");
    const sessionId = createdB.data.id;
    let prevSummary = createdB.data.handoffSummary ?? null;

    const sendAndExpectRoll = async (text: string) => {
      const res = await engine.sendMessage(sessionId, {
        submissionId: randomUUID(),
        topicId: topic.id,
        text,
      });
      expect(res.status).toBe(200);
      await waitForThreadIdle(fx, sessionId);
      const updated = fx.store.transaction(() => fx.store.getWorkerSession(sessionId), "BEGIN");
      expect(updated?.id).toBe(sessionId);
      expect(updated?.handoffSummary).not.toBeNull();
      expect(updated?.handoffSummary).not.toBe(prevSummary);
      prevSummary = updated?.handoffSummary ?? null;
      return updated?.handoffSummary ?? "";
    };

    const summary1 = await sendAndExpectRoll(
      `硬性规则：严禁删除生产表，必须保留P99基线。${"初始背景材料。".repeat(20)}`,
    );
    expect(summary1).toContain("严禁删除生产表");

    const summary2 = await sendAndExpectRoll(
      `第二轮常规推进讨论：${"这是用于触发第二轮滚动交接的常规沟通记录。".repeat(16)}`,
    );
    expect(summary2).toContain("严禁删除生产表");

    const summary3 = await sendAndExpectRoll(
      `第三轮常规推进讨论：${"这是用于触发第三轮滚动交接的常规沟通记录。".repeat(16)}`,
    );
    expect(summary3).toContain("严禁删除生产表");
    expect(/(?:滚动|历史|rolled|归档).*\d+|\d+\s*(?:条|messages?)/i.test(summary3)).toBe(true);
  });
});
