import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { TaskWatchdog } from "./task-watchdog.js";

describe("task-watchdog stale silent running recovery & undelivered completion delivery", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("recovers expired orphan running threads without live handles into stalled (emitting STALLED_OR_ERROR + worker_stalled) while skipping live-handle or human-owned runs, and delivers undelivered completions", () => {
    const fx = createNarrowRuntimeContextFixture();
    const watchdog = new TaskWatchdog(fx.ctx, { stallThresholdMs: 10_000 });
    cleanups.push(() => {
      watchdog.stop();
      fx.close();
    });

    const topic = fx.ctx.createTopic({
      title: "Watchdog Topic",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });

    const nowMs = Date.now() + 60_000;

    const { staleWorker, liveWorker, humanWorker, undeliveredWorker } = fx.store.transaction(() => {
      const sec = fx.store.ensureSecretarySession();

      // 1. Stale running worker without live handle -> must be recovered as stalled
      const wStale = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "StaleOrphanWorker",
        parentThreadId: sec.id,
        workerState: "running",
      });
      fx.store.tasks.ensure({
        taskId: wStale.id,
        stage: null,
        originSessionId: sec.id,
        originMessageId: null,
        originText: "Stale task",
      });

      // 2. Stale heartbeat worker WITH active live handle -> must NOT be touched
      const wLive = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "LiveHandleWorker",
        parentThreadId: sec.id,
        workerState: "running",
      });
      fx.store.tasks.ensure({
        taskId: wLive.id,
        stage: null,
        originSessionId: sec.id,
        originMessageId: null,
        originText: "Live task",
      });

      // 3. Stale heartbeat worker owned by an active human run -> must NOT be preempted
      const wHuman = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "HumanDirectWorker",
        parentThreadId: sec.id,
        workerState: "running",
      });
      fx.store.tasks.ensure({
        taskId: wHuman.id,
        stage: null,
        originSessionId: sec.id,
        originMessageId: null,
        originText: "Human direct task",
      });
      fx.store.startRun({
        threadId: wHuman.id,
        submissionId: "sub_human_direct",
        userText: "Human direct turn",
        ownerKind: "human",
      });

      // 4. Completed worker with undelivered_completion = 1 and no parent notice -> must queue worker_done & clear flag
      const wUndeliv = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "UndeliveredDoneWorker",
        parentThreadId: sec.id,
        workerState: "done",
      });
      fx.store.tasks.ensure({
        taskId: wUndeliv.id,
        stage: null,
        originSessionId: sec.id,
        originMessageId: null,
        originText: "Undelivered done task",
      });
      fx.store.saveWorkerReceipt(
        wUndeliv.id,
        { status: "done", summary: "已完成后台任务待补投递" },
        "done",
      );
      fx.store.tasks.setUndeliveredCompletion(wUndeliv.id, true);

      return {
        staleWorker: wStale,
        liveWorker: wLive,
        humanWorker: wHuman,
        undeliveredWorker: wUndeliv,
      };
    });

    fx.liveHandles.register({
      threadId: liveWorker.id,
      runId: "run_live_1",
      epoch: 0,
      controller: new AbortController(),
    });
    expect(fx.liveHandles.has(liveWorker.id)).toBe(true);

    const tick1 = watchdog.tick(nowMs);
    expect(tick1).toEqual({
      recoveredUndelivered: 1,
      recoveredStalled: 1,
    });

    // Stale orphan worker moved to stalled + STALLED_OR_ERROR card + worker_stalled notice
    const staleAfter = fx.store.getWorkerSession(staleWorker.id);
    expect(staleAfter?.workerState).toBe("stalled");
    expect(staleAfter?.lastReceipt?.status).toBe("stalled");
    expect(staleAfter?.lastReceipt?.blocker).toBe("heartbeat_stalled");

    const openStalledCards = fx.store
      .listAttentionItems({ status: "open" })
      .filter((i) => i.workerSessionId === staleWorker.id);
    expect(openStalledCards).toHaveLength(1);
    expect(openStalledCards[0]?.type).toBe("STALLED_OR_ERROR");

    const stalledNotice = fx.store.mailbox.getParentNoticeMeta(
      "secretary",
      `worker:${staleWorker.id}`,
    );
    expect(stalledNotice).not.toBeNull();

    // Live-handle worker & human-owned worker remain running untouched
    expect(fx.store.getWorkerSession(liveWorker.id)?.workerState).toBe("running");
    expect(fx.store.getWorkerSession(humanWorker.id)?.workerState).toBe("running");

    // Undelivered worker queued worker_done notice & cleared undelivered_completion
    expect(
      fx.store.mailbox.getParentNoticeMeta("secretary", `worker:${undeliveredWorker.id}`),
    ).not.toBeNull();
    expect(fx.store.tasks.listUndeliveredCompleted()).toEqual([]);

    // Second tick is idempotent (0 recovered)
    expect(watchdog.tick(nowMs + 1_000)).toEqual({
      recoveredUndelivered: 0,
      recoveredStalled: 0,
    });
  });
});
