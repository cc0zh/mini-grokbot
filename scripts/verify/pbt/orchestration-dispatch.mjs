import assert from "node:assert/strict";
import {
  MAX_WORKER_RECEIPT_SUMMARY,
  RUN_TIMEOUT_MS,
  workerReceiptSchema,
} from "../../../dist/contracts/index.js";
import { DeskCoordinator } from "../../../dist/orchestration/desk-coordinator.js";
import { DeskEventBus } from "../../../dist/orchestration/desk-events.js";
import { executeSecretaryRunOp } from "../../../dist/orchestration/desk-secretary-runner.js";
import { RunWatchdog } from "../../../dist/orchestration/run-watchdog.js";
import { sanitizePlainSummary } from "../../../dist/runtime/desk-formatters.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { listPendingUpdates, upsertPendingUpdate } from "../../../dist/state/runtime-state.js";
import { resolveLiveTargetSessionId } from "../../../dist/state/standalone-sessions.js";
import {
  ensureTaskMeta,
  updateTaskMeta,
  validateTaskStage,
} from "../../../dist/state/task-meta.js";
import { runProperty } from "../pbt-harness.mjs";

async function verifyMultiDispatchNoOverwrite() {
  const db = openDatabase(":memory:");
  const launched = [];
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "<desk-updates />",
    formatDeskDispatch: (info) => `dispatched:${info.workerSessionId}`,
    async runSecretaryTurn(input) {
      const records = [];
      for (const topic of input.topics) {
        const prompt = `work-for-${topic.id}`;
        const res = input.tools.dispatchWorker({
          topicId: topic.id,
          task: prompt,
          prompt,
          brief: `brief-${topic.title}`,
          requiresApproval: false,
        });
        assert.equal(res.accepted, true);
        records.push({ topicId: topic.id, workerSessionId: res.workerSessionId, prompt });
      }
      return {
        replyText: "all dispatched",
        blockedToolAttempts: [],
        dispatchedWorkers: records,
        workerSessionId: records.at(-1)?.workerSessionId,
        dispatchedTopicId: records.at(-1)?.topicId,
        dispatchedPrompt: records.at(-1)?.prompt,
      };
    },
    async runWorkerTurn() {
      throw new Error("not used");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const t1 = coord.createTopic({ title: "Alpha", autoDispatch: true });
    const t2 = coord.createTopic({ title: "Beta", autoDispatch: true });
    const t3 = coord.createTopic({ title: "Gamma", autoDispatch: true });
    const ctx = coord.ctx;
    ctx.runWorkerInBackground = async (workerSessionId, task) => {
      launched.push({ workerSessionId, task });
    };
    coord.store.ensureSecretarySession();
    ctx.ensureSystemBots();
    const started = coord.store.startDeskRun({
      threadId: "secretary",
      botId: "desk-secretary",
      submissionId: "multi-dispatch-sub",
      userText: "dispatch all 3",
    });
    await executeSecretaryRunOp(ctx, {
      threadId: "secretary",
      sessionKind: "secretary",
      runId: started.runId,
      inputMessage: started.inputMessage,
      inputText: "dispatch all 3",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(launched.length, 3, "all 3 dispatched workers must launch concurrently");
    assert.equal(new Set(launched.map((x) => x.workerSessionId)).size, 3);
    for (const id of [t1.id, t2.id, t3.id]) {
      assert(
        launched.some((x) => x.task === `work-for-${id}`),
        `missing launch for ${id}`,
      );
    }
  } finally {
    coord.stop();
    db.close();
  }
}

function verifyStopWorkerKillsZombieAndAbortsSignal() {
  const db = openDatabase(":memory:");
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "",
    formatDeskDispatch: () => "",
    runSecretaryTurn: async () => {
      throw new Error("unused");
    },
    runWorkerTurn: async () => {
      throw new Error("unused");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const topic = coord.createTopic({ title: "ZombieCheck", autoDispatch: true });
    const d = coord.dispatchWorker({
      topicId: topic.id,
      task: "long task",
      prompt: "long task",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    assert.equal(d.accepted, true);
    const controller = new AbortController();
    coord.ctx.activeWorkers.set(d.workerSessionId, { controller });
    const res = coord.stopWorker(d.workerSessionId);
    assert.equal(res.status, 200);
    assert.equal(res.workerSession.workerState, "paused");
    assert.equal(controller.signal.aborted, true, "AbortSignal must be aborted synchronously");
    assert.equal(
      coord.ctx.activeWorkers.has(d.workerSessionId),
      false,
      "removed from activeWorkers",
    );
  } finally {
    coord.stop();
    db.close();
  }
}

async function verifySchedulePreservesTaskPromptAndLaunchesWorker() {
  const db = openDatabase(":memory:");
  const launched = [];
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "",
    formatDeskDispatch: () => "",
    runSecretaryTurn: async () => {
      throw new Error("unused");
    },
    runWorkerTurn: async () => {
      throw new Error("unused");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    coord.ctx.runWorkerInBackground = async (workerSessionId, task) => {
      launched.push({ workerSessionId, task });
    };
    // Case 1: approval flow preserves taskPrompt
    const tManual = coord.createTopic({ title: "ManualSched", autoDispatch: false });
    const s1 = coord.createSchedule({
      topicId: tManual.id,
      kind: "recurring",
      cronExpr: "every:10m",
      taskPrompt: "EXACT_MANUAL_SCHEDULE_PROMPT_42",
    });
    assert.equal(s1.status, 201);
    const r1 = coord.runScheduleNow(s1.data.id, { digestInput: "digest-1" });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.attentionCreated, true);
    const resolved = coord.resolveAttentionItem(r1.data.attentionItemId, "approve");
    assert.equal(resolved.status, 200);
    await new Promise((r) => setImmediate(r));
    assert(
      launched.some((x) => x.task === "EXACT_MANUAL_SCHEDULE_PROMPT_42"),
      "approved schedule must preserve taskPrompt and launch worker",
    );

    // Case 2: autoDispatch schedule directly launches worker
    const tAuto = coord.createTopic({ title: "AutoSched", autoDispatch: true });
    const s2 = coord.createSchedule({
      topicId: tAuto.id,
      kind: "recurring",
      cronExpr: "every:10m",
      taskPrompt: "EXACT_AUTO_SCHEDULE_PROMPT_99",
    });
    assert.equal(s2.status, 201);
    const r2 = coord.runScheduleNow(s2.data.id, { digestInput: "digest-2" });
    assert.equal(r2.status, 200);
    await new Promise((r) => setImmediate(r));
    assert(
      launched.some((x) => x.task === "EXACT_AUTO_SCHEDULE_PROMPT_99"),
      "autoDispatch schedule must directly launch worker with exact taskPrompt",
    );
  } finally {
    coord.stop();
    db.close();
  }
}

function verifyHandoffStageDedupeAndSseInvariants() {
  runProperty(
    "handoff-stage-dedupe-and-sse-invariants",
    8,
    (rng, idx) => ({
      duplicateUpdates: 2 + Math.floor(rng() * 5),
      eventCount: 2 + Math.floor(rng() * 6),
      seed: idx,
    }),
    ({ duplicateUpdates, eventCount, seed }) => {
      const db = openDatabase(":memory:");
      try {
        const store = new CommandDeskStore(db);
        const topic = store.createTopic({
          title: `StageTest-${seed}`,
          stages: ["Draft", "Review", "Ship"],
        });
        const worker = store.createWorkerSession({
          topicId: topic.id,
          name: "W1",
          workerState: "running",
        });
        ensureTaskMeta(db, { taskId: worker.id, stage: "Draft" });
        assert.equal(validateTaskStage(topic.stages, "IllegalStage").ok, false);
        const m1 = updateTaskMeta(db, topic.stages, worker.id, { stage: "Review" });
        assert.equal(m1.bounceCount, 0);
        const m2 = updateTaskMeta(db, topic.stages, worker.id, { stage: "Draft" });
        assert.equal(m2.bounceCount, 1, "backward transition must increment bounceCount");

        // Callback dedupe idempotency
        const baseUpdate = {
          kind: "worker_done",
          wakeSecretary: true,
          topicId: topic.id,
          topicTitle: topic.title,
          workerSessionId: worker.id,
          workerName: "W1",
          summary: "ok",
          blocker: null,
          timestamp: new Date().toISOString(),
        };
        for (let i = 0; i < duplicateUpdates; i += 1) {
          upsertPendingUpdate(db, `worker:${worker.id}`, { ...baseUpdate, summary: `ok-${i}` });
        }
        const pending = listPendingUpdates(db);
        assert.equal(pending.length, 1, "callback dedupe must collapse by key");

        // Handoff hop guard
        assert.equal(resolveLiveTargetSessionId(db, `nonexistent-session-${seed}`), "secretary");

        // SSE monotonic cursor & epoch guard
        const bus = new DeskEventBus(50);
        let firstFrame = null;
        let prevId = -1;
        for (let i = 0; i < eventCount; i += 1) {
          const frame = bus.publish("desk.updated", {
            reason: i === 0 ? "topic_created" : "topic_updated",
            topicId: topic.id,
            threadId: null,
            workerSessionId: null,
            attentionItemId: null,
          });
          if (!firstFrame) firstFrame = frame;
          assert(frame.id > prevId, "SSE event IDs must be strictly monotonic");
          prevId = frame.id;
        }
        assert.equal(
          bus.accepts("wrong-epoch", firstFrame.id),
          false,
          "stale epoch must trigger 409 reset",
        );
        assert.equal(bus.accepts(bus.eventEpoch, firstFrame.id), true);
      } finally {
        db.close();
      }
    },
    (s) =>
      s.duplicateUpdates > 2 || s.eventCount > 2
        ? [{ ...s, duplicateUpdates: 2, eventCount: 2 }]
        : [],
  );
}

function verifyWatchdogSeparationAndReceiptLayering() {
  assert.equal(RUN_TIMEOUT_MS, 240_000, "RUN_TIMEOUT_MS must allow 240s active budget");
  assert.equal(
    MAX_WORKER_RECEIPT_SUMMARY,
    1200,
    "MAX_WORKER_RECEIPT_SUMMARY must preserve 1200-char structured findings",
  );

  runProperty(
    "watchdog-idle-vs-hard-and-receipt-summary-1200",
    10,
    (rng, idx) => ({
      idleOverrunMs: 5 + Math.floor(rng() * 50),
      runBudgetMs: 1_000 + Math.floor(rng() * 5_000),
      chainExtraMs: 500 + Math.floor(rng() * 3_000),
      extraPadChars: 40 + Math.floor(rng() * 500),
      overflowChars: 1 + Math.floor(rng() * 120),
      priceA: 99 + idx,
      priceB: 129 + idx,
    }),
    ({
      idleOverrunMs,
      runBudgetMs,
      chainExtraMs,
      extraPadChars,
      overflowChars,
      priceA,
      priceB,
    }) => {
      // 1) Idle stall aborts on idle_* even while active run_hard / chain_hard budgets remain large.
      const idleCauses = [];
      const now1 = performance.now();
      const idleWd = new RunWatchdog(now1, now1, (cause) => idleCauses.push(cause), {
        idleWindowMs: { idle_tool: -idleOverrunMs },
        runTimeoutMs: runBudgetMs,
        chainTimeoutMs: runBudgetMs + chainExtraMs,
      });
      try {
        idleWd.setIdle("idle_tool");
        assert.equal(idleWd.check(), false);
        assert.deepEqual(idleCauses, ["idle_tool"]);
      } finally {
        idleWd.dispose();
      }

      // 2) Active heartbeats reset idle window, while run_hard enforces total active budget separation.
      const hardCauses = [];
      const now2 = performance.now();
      const hardWd = new RunWatchdog(
        now2 - runBudgetMs - idleOverrunMs,
        now2,
        (cause) => hardCauses.push(cause),
        {
          idleWindowMs: { idle_model: runBudgetMs },
          runTimeoutMs: runBudgetMs,
          chainTimeoutMs: runBudgetMs + chainExtraMs,
        },
      );
      try {
        hardWd.setIdle("idle_model");
        assert.equal(hardWd.check(), false);
        assert.deepEqual(hardCauses, ["run_hard"]);
      } finally {
        hardWd.dispose();
      }

      // 3) Within both idle and hard budgets, check() stays alive without firing.
      const activeCauses = [];
      const now3 = performance.now();
      const activeWd = new RunWatchdog(now3, now3, (cause) => activeCauses.push(cause), {
        idleWindowMs: { idle_model: runBudgetMs },
        runTimeoutMs: runBudgetMs * 2,
        chainTimeoutMs: runBudgetMs * 3,
      });
      try {
        activeWd.setIdle("idle_model");
        assert.equal(activeWd.check(), true);
        assert.deepEqual(activeCauses, []);
      } finally {
        activeWd.dispose();
      }

      // 4) Structured receipt summaries up to 1200 chars preserve table comparisons and pass schema; >1200 rejected.
      const structuredMarkdown = [
        "已完成两份文档关键差异核对：",
        "| 项目 | 版本A | 版本B |",
        "| --- | --- | --- |",
        `| 会员定价 | ¥${priceA} | ¥${priceB} |`,
        `补充核查记录：${"细".repeat(extraPadChars)}`,
      ].join("\n");
      const sanitized = sanitizePlainSummary(structuredMarkdown);
      assert(sanitized.includes(`¥${priceA}`) && sanitized.includes(`¥${priceB}`));
      assert([...sanitized].length <= MAX_WORKER_RECEIPT_SUMMARY);
      const parsed = workerReceiptSchema.parse({
        status: "done",
        summary: sanitized,
        changedFiles: ["docs/pricing_compare.md"],
      });
      assert.equal(parsed.status, "done");

      const boundaryValid = workerReceiptSchema.safeParse({
        status: "done",
        summary: "字".repeat(MAX_WORKER_RECEIPT_SUMMARY),
      });
      assert.equal(boundaryValid.success, true, "1200-char summary must be accepted");

      const boundaryInvalid = workerReceiptSchema.safeParse({
        status: "done",
        summary: "字".repeat(MAX_WORKER_RECEIPT_SUMMARY + overflowChars),
      });
      assert.equal(boundaryInvalid.success, false, "summary > 1200 chars must be rejected");
      assert(
        [...sanitizePlainSummary("字".repeat(MAX_WORKER_RECEIPT_SUMMARY + overflowChars))].length <=
          MAX_WORKER_RECEIPT_SUMMARY,
      );
    },
    (s) =>
      s.extraPadChars > 40 || s.overflowChars > 1
        ? [{ ...s, extraPadChars: 40, overflowChars: 1 }]
        : [],
  );
}

export default async function verifyOrchestrationDispatchPbt() {
  await verifyMultiDispatchNoOverwrite();
  verifyStopWorkerKillsZombieAndAbortsSignal();
  await verifySchedulePreservesTaskPromptAndLaunchesWorker();
  verifyHandoffStageDedupeAndSseInvariants();
  verifyWatchdogSeparationAndReceiptLayering();
}
