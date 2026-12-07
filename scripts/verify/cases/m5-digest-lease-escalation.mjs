import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolGate } from "../../../dist/governance/tool-gate.js";
import { toolRisk } from "../../../dist/runtime/tools.js";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "m5-digest-lease-token";

export default async function verifyM5DigestLeaseEscalation() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-m5-"));
  const dbPath = join(dir, "desk.sqlite");
  const service = createService({
    dbPath,
    accessToken: TOKEN,
    env: { ...TEST_LIVE_ENV, DESK_FOCUS_LEASE_MS: "100" },
  });

  try {
    // 1. Silent Topic Digest: direct Coworker memory & receipt updates are visible in Secretary situation snapshot
    const topicA = service.desk.createTopic({ title: "东京出差筹备" });
    const workerA = service.desk.store.createWorkerSession({
      topicId: topicA.id,
      name: "行程搭档",
    });
    const memWrite = service.desk.store.writeTopicMemory(
      topicA.id,
      topicA.id,
      "预算上限调整为 2 万人民币，优先住新宿附近",
    );
    assert.equal(memWrite.ok, true);
    service.desk.desk.recordWorkerReceipt(
      workerA.id,
      { status: "done", summary: "已按新预算 2 万更新酒店备选" },
      { emitAttention: false },
    );

    const snapshot = service.desk.getSituationSnapshot();
    const topicView = snapshot.topics.find((t) => t.topicId === topicA.id);
    assert(topicView, "topicA present in Secretary situation snapshot");
    assert(
      topicView.memoryExcerpt.includes("预算上限调整为 2 万"),
      "Secretary sees latest topic memory digest without reading raw chat",
    );
    assert.equal(
      topicView.workers[0]?.latestReceiptOneLiner,
      "已按新预算 2 万更新酒店备选",
      "Secretary sees latest structured receipt from direct Coworker work",
    );

    // 2. Active Focus Lease: editing a Page defers schedule during lease, then auto-resumes after expiry
    const pageRes = service.desk.createTopicPage(topicA.id, {
      kind: "hub",
      title: "出差总览",
      blocks: ["# 出差总览", "机票待确认"],
    });
    assert.equal(pageRes.status, 201);
    const scheduleRes = service.desk.desk.manageSchedule({
      action: "create",
      topicId: topicA.id,
      kind: "recurring",
      cronExpr: "0 9 * * *",
      taskPrompt: "巡检机票价格",
    });
    assert.equal(scheduleRes.ok, true);
    const scheduleId = scheduleRes.schedule.id;

    // User edits block -> automatically refreshes topic focus lease
    const editRes = service.desk.editPageBlockByUser(pageRes.page.id, pageRes.page.blocks[1].id, {
      text: "机票已锁定 ANA",
    });
    assert.equal(editRes.status, 200);
    const now = Date.now();
    assert.equal(service.desk.isTopicFocusLeaseActive(topicA.id, now), true);

    const deferred = service.desk.evaluateScheduleWithLease(
      { scheduleId, digestInput: "flight-price-v1" },
      now,
    );
    assert.equal(deferred.executed, false);
    assert.equal(deferred.reason, "focus_lease_active");

    // After lease expires (now + 150ms > 100ms), schedule executes automatically with zero manual handback
    const resumed = service.desk.evaluateScheduleWithLease(
      { scheduleId, digestInput: "flight-price-v1" },
      now + 150,
    );
    assert.equal(resumed.executed, true);
    assert.equal(resumed.attentionCreated, true);

    // 3. escalate_to_secretary: forbidden for Secretary, allowed for Worker
    const secGate = createToolGate({
      runId: "sec-m5-1",
      threadId: "secretary",
      botId: "secretary",
      hop: 0,
      tainted: false,
      sessionKind: "secretary",
    });
    const secDecision = secGate.evaluate(
      "escalate_to_secretary",
      toolRisk("escalate_to_secretary"),
      { reason: "test" },
    );
    assert.equal(secDecision.allowed, false);
    assert.equal(secDecision.code, "secretary_tool_forbidden");

    console.log(
      "m5-digest-lease-escalation: silent digest, focus lease auto-expiry, and escalation gate PASS",
    );
  } finally {
    service.close();
    await rm(dir, { recursive: true, force: true });
  }
}
