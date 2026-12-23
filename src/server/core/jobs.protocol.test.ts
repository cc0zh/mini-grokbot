import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { DecisionRecordStatus } from "../../shared/decisions.js";
import type { ExecutionJob, ExecutionJobEvent } from "../../shared/jobs.js";
import { openKernelDb } from "../db.js";
import { createDeterministicGate, flushMicrotasks } from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";
import {
  createExecutionJobStore,
  createJobRunner,
  EXECUTION_JOBS_SCHEMA_SQL,
  EXECUTION_JOBS_TABLE,
} from "./jobs.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function openStandaloneDb(dbPath: string): DatabaseSync {
  const raw = new DatabaseSync(dbPath);
  raw.exec("PRAGMA journal_mode = WAL;");
  raw.exec("PRAGMA busy_timeout = 5000;");
  onTestFinished(() => {
    try {
      raw.close();
    } catch {
      // already closed by test
    }
  });
  return raw;
}

describe("Execution JobRunner Protocol & Restart Durability", () => {
  it("separates child identity from continuation identity, including migrated rows", async () => {
    const raw = openStandaloneDb(":memory:");
    raw.exec(EXECUTION_JOBS_SCHEMA_SQL);
    const insert = raw.prepare(
      `INSERT INTO execution_jobs(id,trace_id,parent_job_id,kind,idempotency_key,decision_id,status,created_at,updated_at,payload_json) VALUES(?,'trace',?,'test',?,?,?,0,0,?)`,
    );
    insert.run("root", null, null, "q1", "waiting_decision", "{}");
    insert.run(
      "follow",
      "root",
      "decision_continue:q1",
      "q2",
      "waiting_decision",
      '{"decisionId":"q1"}',
    );
    insert.run("leaf", "follow", "decision_continue:q2", null, "queued", '{"decisionId":"q2"}');
    insert.run(
      "child",
      "root",
      null,
      null,
      "queued",
      '{"decisionId":"q1","continuationOf":"root"}',
    );
    const store = createExecutionJobStore(raw);
    expect(store.get("leaf")).toMatchObject({ executionId: "root", continuationOf: "follow" });
    expect(store.get("child")).toMatchObject({ executionId: "child", continuationOf: null });
    expect(store.transitionStatus("leaf", ["queued"], { status: "completed" })).toBeNull();
    const runner = createJobRunner({ store });
    onTestFinished(() => runner.close());
    runner.cancel("child");
    expect(store.get("root")?.status).toBe("waiting_decision");
    runner.cancel("leaf");
    expect(store.list({ executionId: "root" }).map((j) => j.status)).toEqual([
      "canceled",
      "canceled",
      "canceled",
    ]);
    expect(store.transitionStatus("root", ["canceled"], { status: "running" })).toBeNull();
    expect(createExecutionJobStore(raw).get("leaf")?.executionId).toBe("root");
  });
  it("allows a synchronous child when its parent owns the only queue slot", async () => {
    const raw = openStandaloneDb(":memory:");
    const runner = createJobRunner({ rawDb: raw, maxConcurrency: 1 });
    onTestFinished(() => runner.close());
    runner.registerHandler("child", () => ({ status: "completed" }));
    runner.registerHandler("parent", async ({ job, signal }) => {
      const child = await runner.runChild({ kind: "child", parentJobId: job.id }, signal);
      return {
        status: "completed",
        outcome: { child: child.status, execution: child.executionId },
      };
    });
    const root = runner.submit({ kind: "parent" }).job;
    const done = await runner.waitForJob(root.id);
    expect(done?.outcome?.child).toBe("completed");
    expect(done?.outcome?.execution).not.toBe(root.id);
  });
  it("idempotent submit with same idempotencyKey executes handler strictly once", async () => {
    const tmp = makeTempDir("mgb-jobs-idem-");
    const dbPath = path.join(tmp, "jobs.sqlite");
    const raw = openStandaloneDb(dbPath);
    const clock = createDeterministicVirtualClock(10_000, 1_765_800_000_000);

    const events: ExecutionJobEvent[] = [];
    const settled: ExecutionJob[] = [];
    let executions = 0;
    const gate = createDeterministicGate<void>();

    const runner = createJobRunner({
      rawDb: raw,
      clock,
      onJobEvent: (evt) => events.push(evt),
    });
    onTestFinished(() => runner.close());
    runner.onJobSettled((job) => settled.push(job));

    runner.registerHandler("echo", async ({ job }) => {
      executions += 1;
      await gate.wait();
      return { status: "completed", outcome: { echo: job.payload.msg } };
    });

    const first = runner.submit({
      traceId: "trace_idem",
      idempotencyKey: "idem-key-1",
      kind: "echo",
      payload: { msg: "hello" },
    });
    expect(first.deduplicated).toBe(false);
    expect(first.job.status).toBe("queued");

    // Duplicate while still queued
    const second = runner.submit({
      traceId: "trace_idem",
      idempotencyKey: "idem-key-1",
      kind: "echo",
      payload: { msg: "duplicate-ignored" },
    });
    expect(second.deduplicated).toBe(true);
    expect(second.job.id).toBe(first.job.id);

    // Let drain claim and enter running state
    await flushMicrotasks();
    expect(runner.inspect(first.job.id)?.status).toBe("running");

    // Duplicate while running
    const third = runner.submit({
      traceId: "trace_idem",
      idempotencyKey: "idem-key-1",
      kind: "echo",
      payload: { msg: "while-running" },
    });
    expect(third.deduplicated).toBe(true);
    expect(third.job.id).toBe(first.job.id);

    gate.resolve();
    await runner.waitForIdle();

    // Duplicate after completed
    const fourth = runner.submit({
      traceId: "trace_idem",
      idempotencyKey: "idem-key-1",
      kind: "echo",
      payload: { msg: "after-complete" },
    });
    expect(fourth.deduplicated).toBe(true);
    expect(fourth.job.id).toBe(first.job.id);
    expect(fourth.job.status).toBe("completed");
    expect(fourth.job.outcome).toEqual({ echo: "hello" });

    // Null idempotency keys are NOT deduplicated
    const nullA = runner.submit({ kind: "echo", payload: { msg: "a" } });
    const nullB = runner.submit({ kind: "echo", payload: { msg: "b" } });
    expect(nullA.deduplicated).toBe(false);
    expect(nullB.deduplicated).toBe(false);
    expect(nullA.job.id).not.toBe(nullB.job.id);
    await runner.waitForIdle();

    expect(executions).toBe(3); // 1 for idem-key-1 + 2 for null keys
    expect(runner.list({ traceId: "trace_idem" })).toHaveLength(1);
    expect(events.filter((e) => e.job.id === first.job.id).map((e) => e.type)).toEqual([
      "job.submitted",
      "job.started",
      "job.completed",
    ]);
    expect(settled.filter((j) => j.id === first.job.id)).toHaveLength(1);
  });

  it("supports deferSchedule inside an active SQLite transaction (commit & rollback)", async () => {
    const tmp = makeTempDir("mgb-jobs-tx-");
    const raw = openStandaloneDb(path.join(tmp, "jobs.sqlite"));
    const clock = createDeterministicVirtualClock();
    const ranIds: string[] = [];

    const runner = createJobRunner({ rawDb: raw, clock });
    onTestFinished(() => runner.close());

    runner.registerHandler("tx_job", ({ job }) => {
      ranIds.push(job.id);
      return { status: "completed", outcome: { ok: true } };
    });

    // Rolled-back transaction must not leave a job or trigger execution
    raw.exec("BEGIN");
    const rolledBack = runner.submit({
      kind: "tx_job",
      idempotencyKey: "tx-rollback",
      deferSchedule: true,
    });
    raw.exec("ROLLBACK");
    await flushMicrotasks();
    expect(runner.inspect(rolledBack.job.id)).toBeNull();
    expect(ranIds).toEqual([]);

    // Committed transaction stays queued until scheduleDrain() is called
    raw.exec("BEGIN");
    const committed = runner.submit({
      kind: "tx_job",
      idempotencyKey: "tx-commit",
      deferSchedule: true,
    });
    raw.exec("COMMIT");

    await flushMicrotasks();
    expect(runner.inspect(committed.job.id)?.status).toBe("queued");
    expect(ranIds).toEqual([]);

    runner.scheduleDrain();
    await runner.waitForIdle();
    expect(runner.inspect(committed.job.id)?.status).toBe("completed");
    expect(ranIds).toEqual([committed.job.id]);
  });

  it("enforces maxConcurrency and waitForIdle across queued batches", async () => {
    const tmp = makeTempDir("mgb-jobs-conc-");
    const raw = openStandaloneDb(path.join(tmp, "jobs.sqlite"));
    const clock = createDeterministicVirtualClock();

    const runner = createJobRunner({ rawDb: raw, clock, maxConcurrency: 2 });
    onTestFinished(() => runner.close());

    let active = 0;
    let peak = 0;
    const gates = new Map<string, ReturnType<typeof createDeterministicGate<void>>>();

    runner.registerHandler("gated", async ({ job }) => {
      active += 1;
      peak = Math.max(peak, active);
      const gate = gates.get(job.id);
      if (gate) await gate.wait();
      active -= 1;
      return { status: "completed", outcome: { id: job.id } };
    });

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `job_c_${i}`;
      gates.set(id, createDeterministicGate<void>());
      ids.push(id);
      runner.submit({ id, kind: "gated" });
    }

    const idlePromise = runner.waitForIdle();
    let idleResolved = false;
    void idlePromise.then(() => {
      idleResolved = true;
    });

    await flushMicrotasks();
    expect(active).toBe(2);
    expect(peak).toBe(2);
    expect(idleResolved).toBe(false);

    // Release one by one
    for (const id of ids) {
      gates.get(id)?.resolve();
      await flushMicrotasks();
    }

    await idlePromise;
    expect(idleResolved).toBe(true);
    expect(peak).toBe(2);
    expect(runner.list({ status: "completed" })).toHaveLength(5);
  });

  it("handles concurrent cancel during queued, running (I2: late completion cannot overwrite canceled), and waiting_decision", async () => {
    const tmp = makeTempDir("mgb-jobs-cancel-");
    const raw = openStandaloneDb(path.join(tmp, "jobs.sqlite"));
    const clock = createDeterministicVirtualClock(10_000, 1_765_800_000_000);

    const cancelRunningCalls: ExecutionJob[] = [];
    const cancelWaitingCalls: Array<{ decisionId: string; job: ExecutionJob }> = [];
    const settled: ExecutionJob[] = [];
    const events: ExecutionJobEvent[] = [];

    const runner = createJobRunner({
      rawDb: raw,
      clock,
      onCancelRunning: (job) => cancelRunningCalls.push(job),
      onCancelWaitingDecision: (decisionId, job) => cancelWaitingCalls.push({ decisionId, job }),
      onJobEvent: (evt) => events.push(evt),
    });
    onTestFinished(() => runner.close());
    runner.onJobSettled((job) => settled.push(job));

    // 1. Cancel while queued (handler must never run)
    let queuedHandlerRan = false;
    runner.registerHandler("queued_kind", () => {
      queuedHandlerRan = true;
      return { status: "completed" };
    });
    const queuedSub = runner.submit({ kind: "queued_kind", deferSchedule: true });
    const canceledQueued = runner.cancel(queuedSub.job.id, "user_aborted_queued");
    expect(canceledQueued?.status).toBe("canceled");
    expect(canceledQueued?.error).toBe("user_aborted_queued");
    expect(canceledQueued?.finishedAt).toBe(clock.nowMs());
    runner.scheduleDrain();
    await runner.waitForIdle();
    expect(queuedHandlerRan).toBe(false);

    // 2. Cancel while running: abort signal fires, onCancelRunning receives bound runId,
    //    and late handler completion CANNOT overwrite `canceled` (Invariant I2)
    const runGate = createDeterministicGate<void>();
    let observedAbort = false;
    runner.registerHandler("slow_running", async ({ signal, updateBinding }) => {
      updateBinding({ runId: "run_bound_42" });
      signal.addEventListener("abort", () => {
        observedAbort = true;
      });
      await runGate.wait();
      // Deliberately return completed AFTER cancellation to verify I2
      return {
        status: "completed",
        outcome: { shouldNotPersist: true },
      };
    });

    const runningSub = runner.submit({ kind: "slow_running" });
    await flushMicrotasks();
    expect(runner.inspect(runningSub.job.id)?.status).toBe("running");
    expect(runner.inspect(runningSub.job.id)?.runId).toBe("run_bound_42");

    clock.advanceByMs(250);
    const canceledRunning = runner.cancel(runningSub.job.id, "stop_now");
    expect(canceledRunning?.status).toBe("canceled");
    expect(canceledRunning?.error).toBe("stop_now");
    expect(observedAbort).toBe(true);
    expect(cancelRunningCalls).toHaveLength(1);
    expect(cancelRunningCalls[0]?.runId).toBe("run_bound_42");

    // Let slow handler finish late
    runGate.resolve();
    await runner.waitForIdle();

    const afterLateComplete = runner.inspect(runningSub.job.id);
    expect(afterLateComplete?.status).toBe("canceled");
    expect(afterLateComplete?.outcome).toBeNull();
    expect(afterLateComplete?.error).toBe("stop_now");

    // 2b. Cancel while running when handler throws on abort (cannot overwrite `canceled` with `failed`)
    const abortThrowGate = createDeterministicGate<void>();
    runner.registerHandler("abort_throw", async ({ signal }) => {
      await abortThrowGate.wait();
      if (signal.aborted) {
        throw new Error("aborted_in_handler");
      }
      return { status: "completed" };
    });
    const abortThrowSub = runner.submit({ kind: "abort_throw" });
    await flushMicrotasks();
    const canceledAbortThrow = runner.cancel(abortThrowSub.job.id, "cancel_wins_over_throw");
    expect(canceledAbortThrow?.status).toBe("canceled");
    abortThrowGate.resolve();
    await runner.waitForIdle();
    expect(runner.inspect(abortThrowSub.job.id)?.status).toBe("canceled");
    expect(runner.inspect(abortThrowSub.job.id)?.error).toBe("cancel_wins_over_throw");
    expect(settled.filter((j) => j.id === abortThrowSub.job.id)).toHaveLength(1);

    // 2c. Unregistered handler kind fails cleanly without stalling subsequent queued jobs
    const missingHandlerSub = runner.submit({ kind: "unregistered_kind" });
    await runner.waitForIdle();
    expect(runner.inspect(missingHandlerSub.job.id)?.status).toBe("failed");
    expect(runner.inspect(missingHandlerSub.job.id)?.error).toContain("unregistered_kind");
    expect(settled.filter((j) => j.id === missingHandlerSub.job.id)).toHaveLength(1);

    // 3. Cancel while waiting_decision
    runner.registerHandler("gate_kind", () => ({
      status: "waiting_decision",
      decisionId: "dec_gate_99",
    }));
    const waitingSub = runner.submit({ kind: "gate_kind" });
    await runner.waitForIdle();
    expect(runner.inspect(waitingSub.job.id)?.status).toBe("waiting_decision");
    // Waiting_decision is non-terminal, so onJobSettled must NOT have fired yet
    expect(settled.filter((j) => j.id === waitingSub.job.id)).toHaveLength(0);

    const canceledWaiting = runner.cancel(waitingSub.job.id, "decision_withdrawn");
    expect(canceledWaiting?.status).toBe("canceled");
    expect(canceledWaiting?.decisionId).toBe("dec_gate_99");
    expect(cancelWaitingCalls).toHaveLength(1);
    expect(cancelWaitingCalls[0]?.decisionId).toBe("dec_gate_99");

    // 4. Idempotent no-op cancel on terminal jobs (completed, failed, canceled)
    runner.registerHandler("ok_kind", () => ({ status: "completed", outcome: { v: 1 } }));
    const completedSub = runner.submit({ kind: "ok_kind" });
    await runner.waitForIdle();
    const noopCompleted = runner.cancel(completedSub.job.id, "too_late");
    expect(noopCompleted?.status).toBe("completed");
    expect(noopCompleted?.error).toBeNull();

    const noopCanceled = runner.cancel(runningSub.job.id, "second_cancel");
    expect(noopCanceled?.status).toBe("canceled");
    expect(noopCanceled?.error).toBe("stop_now");

    // Unknown job returns null
    expect(runner.cancel("job_nonexistent")).toBeNull();

    // Verify onJobSettled fired strictly ONCE for each terminal job
    expect(settled.filter((j) => j.id === queuedSub.job.id)).toHaveLength(1);
    expect(settled.filter((j) => j.id === runningSub.job.id)).toHaveLength(1);
    expect(settled.filter((j) => j.id === waitingSub.job.id)).toHaveLength(1);
    expect(settled.filter((j) => j.id === completedSub.job.id)).toHaveLength(1);
    expect(events.filter((e) => e.job.id === runningSub.job.id).map((e) => e.type)).toEqual([
      "job.submitted",
      "job.started",
      "job.canceled",
    ]);
  });

  it("recovers conservatively across crash & restart on real disk SQLite", async () => {
    const tmp = makeTempDir("mgb-jobs-restart-");
    const dbPath = path.join(tmp, "durable.sqlite");
    const clock = createDeterministicVirtualClock(10_000, 1_765_800_000_000);

    // Phase 1: Populate DB state before crash
    const db1 = new DatabaseSync(dbPath);
    db1.exec("PRAGMA journal_mode = WAL;");
    db1.exec("PRAGMA busy_timeout = 5000;");
    const store1 = createExecutionJobStore(db1, clock);

    const queuedJob = store1.insertOrGetByIdempotencyKey({
      id: "job_queued_replay",
      traceId: "trace_restart",
      kind: "replayable",
      payload: { step: "replay" },
      status: "queued",
    }).job;

    const runningJob = store1.insertOrGetByIdempotencyKey({
      id: "job_running_crash",
      traceId: "trace_restart",
      kind: "replayable",
      payload: { step: "in_flight_at_crash" },
      status: "running",
      runId: "run_crashed_1",
    }).job;

    const waitingPending = store1.insertOrGetByIdempotencyKey({
      id: "job_wait_pending",
      traceId: "trace_restart",
      kind: "gate",
      status: "waiting_decision",
      decisionId: "dec_pending",
    }).job;

    const waitingExpired = store1.insertOrGetByIdempotencyKey({
      id: "job_wait_expired",
      traceId: "trace_restart",
      kind: "gate",
      status: "waiting_decision",
      decisionId: "dec_expired",
    }).job;

    const waitingCanceled = store1.insertOrGetByIdempotencyKey({
      id: "job_wait_canceled",
      traceId: "trace_restart",
      kind: "gate",
      status: "waiting_decision",
      decisionId: "dec_canceled",
    }).job;

    const waitingMissing = store1.insertOrGetByIdempotencyKey({
      id: "job_wait_missing",
      traceId: "trace_restart",
      kind: "gate",
      status: "waiting_decision",
      decisionId: "dec_missing",
    }).job;

    // Simulate process exit / DB close
    db1.close();

    // Phase 2: Reopen same disk SQLite file with fresh JobRunner
    clock.advanceByMs(5_000);
    const recoveryTime = clock.nowMs();
    const db2 = openStandaloneDb(dbPath);

    const decisionStatuses: Record<string, DecisionRecordStatus | null> = {
      dec_pending: "pending",
      dec_expired: "expired",
      dec_canceled: "canceled",
      dec_missing: null,
    };

    const replayedIds: string[] = [];
    const recoveredEvents: ExecutionJobEvent[] = [];
    const settledAfterRestart: ExecutionJob[] = [];

    const runner2 = createJobRunner({
      rawDb: db2,
      clock,
      inspectDecisionStatus: (decisionId) => decisionStatuses[decisionId] ?? null,
      onJobEvent: (evt) => recoveredEvents.push(evt),
    });
    onTestFinished(() => runner2.close());
    runner2.onJobSettled((job) => settledAfterRestart.push(job));

    runner2.registerHandler("replayable", ({ job }) => {
      replayedIds.push(job.id);
      return { status: "completed", outcome: { replayed: true } };
    });

    const report = runner2.recover(recoveryTime);
    expect(report).toEqual({
      interruptedRunningIds: [runningJob.id],
      settledWaitingDecisionIds: [waitingExpired.id, waitingCanceled.id, waitingMissing.id],
      preservedWaitingDecisionIds: [waitingPending.id],
      queuedReplayIds: [queuedJob.id],
    });

    await runner2.waitForIdle();

    // Running job became failed(interrupted_by_restart) and did NOT re-execute
    const afterRunning = runner2.inspect(runningJob.id);
    expect(afterRunning?.status).toBe("failed");
    expect(afterRunning?.error).toBe("interrupted_by_restart");
    expect(afterRunning?.finishedAt).toBe(recoveryTime);

    // Queued job replayed and completed
    const afterQueued = runner2.inspect(queuedJob.id);
    expect(afterQueued?.status).toBe("completed");
    expect(afterQueued?.outcome).toEqual({ replayed: true });
    expect(replayedIds).toEqual([queuedJob.id]);

    // Valid waiting_decision survived restart
    const afterPending = runner2.inspect(waitingPending.id);
    expect(afterPending?.status).toBe("waiting_decision");
    expect(afterPending?.finishedAt).toBeNull();

    // Expired/canceled/missing decisions settled accordingly
    expect(runner2.inspect(waitingExpired.id)?.status).toBe("failed");
    expect(runner2.inspect(waitingExpired.id)?.error).toBe("decision_expired");
    expect(runner2.inspect(waitingCanceled.id)?.status).toBe("canceled");
    expect(runner2.inspect(waitingCanceled.id)?.error).toBe("decision_canceled");
    expect(runner2.inspect(waitingMissing.id)?.status).toBe("failed");
    expect(runner2.inspect(waitingMissing.id)?.error).toBe("decision_missing");

    // job.recovered emitted for interrupted running + settled waiting jobs
    const recoveredJobIds = recoveredEvents
      .filter((e) => e.type === "job.recovered")
      .map((e) => e.job.id);
    expect(recoveredJobIds).toEqual([
      runningJob.id,
      waitingExpired.id,
      waitingCanceled.id,
      waitingMissing.id,
    ]);

    // onJobSettled fired once for each terminal transition (4 recovered + 1 replayed completed)
    expect(settledAfterRestart.map((j) => j.id)).toEqual([
      runningJob.id,
      waitingExpired.id,
      waitingCanceled.id,
      waitingMissing.id,
      queuedJob.id,
    ]);
  });

  it("supports unsubscribe on onJobSettled, graceful close(), and KernelDb.raw compatibility", async () => {
    const tmp = makeTempDir("mgb-jobs-kdb-");
    const dbPath = path.join(tmp, "kernel.sqlite");
    const clock = createDeterministicVirtualClock();
    const kdb = openKernelDb(dbPath, {
      clock,

      trackLifecycle: false,
    });
    onTestFinished(() => kdb.close());
    kdb.applyModuleSchema(EXECUTION_JOBS_SCHEMA_SQL, [EXECUTION_JOBS_TABLE]);

    const store = createExecutionJobStore(kdb.raw, clock);
    const runner = createJobRunner({ store, clock, maxConcurrency: 1 });

    const seenA: string[] = [];
    const seenB: string[] = [];
    const unsubA = runner.onJobSettled((job) => seenA.push(job.id));
    runner.onJobSettled((job) => seenB.push(job.id));

    const gate = createDeterministicGate<void>();
    let abortedOnClose = false;
    runner.registerHandler("fast", () => ({ status: "completed" }));
    runner.registerHandler("hang", async ({ signal }) => {
      signal.addEventListener("abort", () => {
        abortedOnClose = true;
        gate.resolve();
      });
      await gate.wait();
      return { status: "canceled", error: "closed" };
    });

    const fast = runner.submit({
      traceId: "trace_a",
      parentJobId: "job_parent",
      targetThreadId: "th_1",
      kind: "fast",
    });
    await runner.waitForIdle();
    expect(seenA).toEqual([fast.job.id]);
    expect(seenB).toEqual([fast.job.id]);

    // Unsubscribe listener A
    unsubA();

    // Filter checks
    expect(runner.list({ traceId: "trace_a", parentJobId: "job_parent" })).toHaveLength(1);
    expect(runner.list({ targetThreadId: "th_1" })).toHaveLength(1);
    expect(runner.list({ targetThreadId: "th_other" })).toHaveLength(0);

    // Submit a hanging job and a second queued job, then close()
    const hang = runner.submit({ kind: "hang" });
    const queuedBehind = runner.submit({ kind: "fast" });
    await flushMicrotasks();
    expect(runner.inspect(hang.job.id)?.status).toBe("running");

    await runner.close();
    expect(abortedOnClose).toBe(true);
    expect(runner.inspect(hang.job.id)?.status).toBe("canceled");
    // Queued job behind the hanging one did NOT start after close()
    expect(runner.inspect(queuedBehind.job.id)?.status).toBe("queued");
    expect(seenA).toEqual([fast.job.id]);
    expect(seenB).toEqual([fast.job.id, hang.job.id]);
  });

  it("waitForJob resolves on completed, waiting_decision, immediate non-queued state, missing job, and runner close()", async () => {
    const tmp = makeTempDir("mgb-jobs-wait-");
    const raw = openStandaloneDb(path.join(tmp, "wait.sqlite"));
    const clock = createDeterministicVirtualClock();
    const runner = createJobRunner({ rawDb: raw, clock, maxConcurrency: 2 });
    onTestFinished(() => runner.close());

    const gate = createDeterministicGate<void>();
    runner.registerHandler("delayed_ok", async () => {
      await gate.wait();
      return { status: "completed", outcome: { done: true } };
    });
    runner.registerHandler("pause_gate", async () => ({
      status: "waiting_decision",
      decisionId: "dec_pause_1",
    }));

    expect(await runner.waitForJob("job_nonexistent")).toBeNull();

    const okSub = runner.submit({ kind: "delayed_ok" });
    const waitOkPromise = runner.waitForJob(okSub.job.id);
    const gateSub = runner.submit({ kind: "pause_gate" });
    const waitGate = await runner.waitForJob(gateSub.job.id);
    expect(waitGate?.status).toBe("waiting_decision");
    expect(waitGate?.decisionId).toBe("dec_pause_1");

    // Immediate return for already non-queued/non-running job
    expect((await runner.waitForJob(gateSub.job.id))?.status).toBe("waiting_decision");

    gate.resolve();
    const okSettled = await waitOkPromise;
    expect(okSettled?.status).toBe("completed");
    expect(okSettled?.outcome).toEqual({ done: true });

    // Queued job whose runner closes without draining still unblocks waitForJob
    const deferred = runner.submit({ kind: "delayed_ok", deferSchedule: true });
    const deferredWait = runner.waitForJob(deferred.job.id);
    await runner.close();
    const afterClose = await deferredWait;
    expect(afterClose?.status).toBe("queued");
  });

  it("AC-16 compliance: zero business words in src/server/core/jobs.ts and zero Node imports in src/shared/jobs.ts", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const coreJobsPath = path.join(repoRoot, "src", "server", "core", "jobs.ts");
    const sharedJobsPath = path.join(repoRoot, "src", "shared", "jobs.ts");

    const coreText = readFileSync(coreJobsPath, "utf8");
    const forbiddenBusinessRefs =
      /\b(?:memory|skills|schedules|collaboration|secretary|workflow|mcp|bunny|magpie)\b|attachments\//i;
    const forbiddenBusinessImports =
      /from\s+["'](?:\.\.\/)+(?:memory|skills|schedules|collaboration|secretary|workflow|attachments|mcp|bunny|magpie)(?:\/|\.js["']|["'])/i;

    expect(coreText.match(forbiddenBusinessRefs)).toBeNull();
    expect(coreText.match(forbiddenBusinessImports)).toBeNull();

    const sharedText = readFileSync(sharedJobsPath, "utf8");
    expect(sharedText.match(/from\s+["']node:/)).toBeNull();
  });
});
