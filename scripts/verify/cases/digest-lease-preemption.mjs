import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "digest-lease-preemption-token";

export default async function verifyDigestLeasePreemption() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-digest-lease-"));
  const dbPath = join(dir, "desk.sqlite");
  let service = createService({
    dbPath,
    accessToken: TOKEN,
    env: { ...TEST_LIVE_ENV, DESK_FOCUS_LEASE_MS: "100" },
  });

  try {
    const topicA = service.desk.createTopic({
      title: "东京出差筹备",
      autoDispatch: false,
    });
    const workerA = service.desk.store.createWorkerSession({
      topicId: topicA.id,
      name: "行程搭档",
    });
    const memWrite = service.desk.createMemory({
      scope: "topic",
      topicId: topicA.id,
      kind: "experience",
      summary: "预算上限调整为 2 万人民币，优先住新宿附近",
      detail: "预算上限调整为 2 万人民币，优先住新宿附近",
    });
    assert.equal(memWrite.status, 201);
    service.desk.recordWorkerReceipt(
      workerA.id,
      { status: "done", summary: "已按新预算 2 万更新酒店备选" },
      { emitAttention: false },
    );

    const snapshot = service.desk.getSituationSnapshot();
    const topicView = snapshot.topics.find((t) => t.topicId === topicA.id);
    assert(topicView, "topicA present in Secretary situation snapshot");
    assert.equal("memoryExcerpt" in topicView, false, "dead memoryExcerpt field must be removed");
    assert.equal(
      topicView.workers[0]?.latestReceiptOneLiner,
      "已按新预算 2 万更新酒店备选",
      "Secretary sees latest structured receipt from direct Coworker work",
    );

    const scheduleRes = service.desk.manageSchedule({
      action: "create",
      topicId: topicA.id,
      kind: "recurring",
      cronExpr: "0 9 * * *",
      taskPrompt: "巡检机票价格",
    });
    assert.equal(scheduleRes.ok, true);
    assert.equal(scheduleRes.schedule.status, "active");
    assert.equal(scheduleRes.schedule.kind, "recurring");
    const scheduleId = scheduleRes.schedule.id;

    // Touch focus lease, close service, and reopen on same DB -> lease persists across restart
    const now = Date.now();
    service.desk.touchTopicFocusLease(topicA.id, now);
    service.close();

    service = createService({
      dbPath,
      accessToken: TOKEN,
      env: { ...TEST_LIVE_ENV, DESK_FOCUS_LEASE_MS: "100" },
    });
    assert.equal(service.desk.isTopicFocusLeaseActive(topicA.id, now), true);

    const deferred = service.desk.evaluateScheduleWithLease(
      { scheduleId, digestInput: "flight-price-v1" },
      now,
    );
    assert.equal(deferred.executed, false);
    assert.equal(deferred.reason, "focus_lease_active");

    const resumed = service.desk.evaluateScheduleWithLease(
      { scheduleId, digestInput: "flight-price-v1" },
      now + 150,
    );
    assert.equal(service.desk.isTopicFocusLeaseActive(topicA.id, now + 150), false);
    assert.equal(resumed.executed, true);
    assert.equal(resumed.changed, true);
    assert.equal(resumed.attentionCreated, true);

    const listAttn = (topicId) =>
      service.desk.store.transaction(
        () => service.desk.store.listAttentionItems({ topicId }),
        "BEGIN",
      );
    const countAfterFirstDigest = listAttn(topicA.id).length;

    // Same digest fingerprint -> 0 new attention items
    const deduped = service.desk.evaluateScheduleWithLease(
      { scheduleId, digestInput: "flight-price-v1" },
      now + 200,
    );
    assert.equal(deduped.executed, true);
    assert.equal(deduped.changed, false);
    assert.equal(deduped.attentionCreated, false);
    assert.equal(listAttn(topicA.id).length, countAfterFirstDigest);

    // Changed digest fingerprint -> +1 attention item
    const changed = service.desk.evaluateScheduleWithLease(
      { scheduleId, digestInput: "flight-price-v2" },
      now + 250,
    );
    assert.equal(changed.executed, true);
    assert.equal(changed.changed, true);
    assert.equal(changed.attentionCreated, true);
    assert.equal(listAttn(topicA.id).length, countAfterFirstDigest + 1);

    // Single-turn human preemption (Q3=C): active owner_kind='human' run blocks secretary/schedule/stop, clears on run finish
    const takeoverTopic = service.desk.createTopic({
      title: "接管互斥主题",
      autoDispatch: false,
    });
    const unapproved = service.desk.dispatchWorker({
      topicId: takeoverTopic.id,
      task: "巡检仓库变更",
      requestedBy: "secretary",
    });
    assert.equal(unapproved.accepted, false);
    assert.equal(unapproved.code, "approval_required");
    assert.equal(listAttn(takeoverTopic.id).length, 1);
    assert.equal(listAttn(takeoverTopic.id)[0].type, "APPROVAL_DISPATCH");
    assert.equal(listAttn(takeoverTopic.id)[0].payload.requestedBy, "secretary");
    assert.equal(listAttn(takeoverTopic.id)[0].payload.task, "巡检仓库变更");

    const started = service.desk.dispatchWorker({
      topicId: takeoverTopic.id,
      task: "巡检仓库变更",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    assert.equal(started.accepted, true);
    const workerId = started.workerSessionId;

    const humanRun = service.desk.store.transaction(() => {
      service.desk.store.updateWorkerState(workerId, "running");
      return service.desk.store.startRun({
        threadId: workerId,
        submissionId: `human-preempt-${randomUUID()}`,
        userText: "先别动，我自己排查一下",
        ownerKind: "human",
      });
    });

    assert.deepEqual(
      service.desk.dispatchWorker({
        topicId: takeoverTopic.id,
        workerSessionId: workerId,
        task: "自动覆盖任务",
        requestedBy: "secretary",
        approvalConfirmed: true,
      }),
      { accepted: false, code: "worker_human_busy" },
    );
    assert.deepEqual(
      service.desk.dispatchWorker({
        topicId: takeoverTopic.id,
        workerSessionId: workerId,
        task: "定时自动派发",
        requestedBy: "schedule",
        approvalConfirmed: true,
      }),
      { accepted: false, code: "worker_human_busy" },
    );
    assert.equal(service.desk.store.isHumanRunning(workerId), true);
    assert.deepEqual(service.desk.stopWorker(workerId), {
      status: 409,
      code: "worker_human_busy",
    });

    // Once human turn finishes, worker is immediately dispatchable again without hand_back_worker
    service.desk.store.transaction(() => {
      service.desk.store.failRun(workerId, humanRun.runId, "interrupted");
      service.desk.store.updateWorkerState(workerId, "done");
    });
    assert.equal(service.desk.store.isHumanRunning(workerId), false);
    assert.equal(
      service.desk.dispatchWorker({
        topicId: takeoverTopic.id,
        workerSessionId: workerId,
        task: "回合结束后继续巡检",
        requestedBy: "secretary",
        approvalConfirmed: true,
      }).accepted,
      true,
    );

    console.log(
      "digest-lease-preemption: persisted focus lease, digest dedup, and single-turn human preemption PASS",
    );
  } finally {
    service.close();
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}
