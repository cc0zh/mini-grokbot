import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DecisionCard, DecisionRecord, Run, SseEvent } from "../../shared/protocol.js";
import { type KernelDb, openKernelDb } from "../db.js";
import { createDeterministicGate, flushMicrotasks } from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import {
  createDecisionService,
  type DecisionContinuationHandler,
  type DecisionLifecycleEvent,
} from "./decisions.js";

function seedRunBoundDecision(
  db: KernelDb,
  opts?: {
    readonly decisionId?: string;
    readonly runId?: string;
    readonly threadId?: string;
    readonly topicId?: string;
    readonly expiresAt?: number | null;
    readonly meta?: Record<string, unknown>;
    readonly now?: number;
  },
): { readonly decision: DecisionRecord; readonly run: Run } {
  const now = opts?.now ?? 1_700_000_000_000;
  const topicId = opts?.topicId ?? "topic_dec";
  const threadId = opts?.threadId ?? "th_dec";
  const runId = opts?.runId ?? "run_dec";
  const decisionId = opts?.decisionId ?? "dec_1";

  db.upsertTopic({
    id: topicId,
    title: "Decision Test Topic",
    workspacePath: "/tmp/ws-dec",
    createdAt: now,
    updatedAt: now,
  });
  db.upsertThread({
    id: threadId,
    topicId,
    title: "Decision Test Thread",
    createdAt: now,
    updatedAt: now,
  });

  const card: DecisionCard = {
    id: decisionId,
    title: "Approve sensitive operation?",
    blocks: [{ kind: "markdown", text: "Please confirm." }],
    options: [
      { id: "approve", label: "Approve", tone: "primary" },
      { id: "reject", label: "Reject", tone: "danger" },
    ],
    status: "pending",
    meta: {
      kind: "tool_approval",
      toolName: "write_file",
      args: { path: "a.txt" },
      ...(opts?.meta ?? {}),
      ...(opts?.expiresAt !== undefined && opts.expiresAt !== null
        ? { expiresAt: opts.expiresAt }
        : {}),
    },
  };

  const run = db.insertRun({
    id: runId,
    threadId,
    status: "waiting_decision",
    policy: { readOnly: false },
    decision: card,
    usage: null,
    error: null,
    startedAt: now,
    finishedAt: null,
  });

  const decision = db.getDecision(decisionId);
  if (!decision) throw new Error(`Expected decision ${decisionId} to exist`);
  return { decision, run };
}

describe("DecisionService protocol invariants", () => {
  it("serializes concurrent settle() calls on the same decisionId so strictly 1 wins and resolver/tool run at most once", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    const { decision, run } = seedRunBoundDecision(db, { now: clock.nowMs() });
    const events: SseEvent[] = [];
    const lifecycleEvents: DecisionLifecycleEvent[] = [];
    const resolverGate = createDeterministicGate<void>();

    let resolverCalls = 0;
    let toolExecCalls = 0;

    const service = createDecisionService({
      db,
      clock,
      defaultWorkspacePath: "/tmp/ws-default",
      emit: (e) => events.push(e),
      onDecisionEvent: (e) => lifecycleEvents.push(e),
      executeApprovedTool: async (params) => {
        toolExecCalls += 1;
        expect(params.runId).toBe(run.id);
        expect(params.threadId).toBe(run.threadId);
        expect(params.workspacePath).toBe("/tmp/ws-dec");
        return { content: "tool_applied_once", isError: false };
      },
      resolveDecision: async (ctx) => {
        resolverCalls += 1;
        await resolverGate.promise;
        const toolRes = await ctx.executeApprovedTool?.({
          toolName: "write_file",
          args: { path: "a.txt" },
        });
        return {
          kind: "settled",
          decisionStatus: "resolved",
          applyResult: { applied: true, output: toolRes?.content ?? null },
        };
      },
    });

    // Fire 3 concurrent settlements (2 by decisionId, 1 by runId)
    const p1 = service.settle({
      decisionId: decision.id,
      optionId: "approve",
      answeredBy: "user-1",
    });
    const p2 = service.settle({
      decisionId: decision.id,
      optionId: "approve",
      answeredBy: "user-2",
    });
    const p3 = service.settleByRunId({
      runId: run.id,
      optionId: "reject",
      answeredBy: "user-3",
    });

    await flushMicrotasks();
    // Only the first request should have entered the resolver while holding the keyed lock
    expect(resolverCalls).toBe(1);
    expect(toolExecCalls).toBe(0);

    resolverGate.resolve();
    const results = await Promise.all([p1, p2, p3]);

    const successes = results.filter((r) => r.ok);
    const failures = results.filter((r) => !r.ok);

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(2);
    expect(resolverCalls).toBe(1);
    expect(toolExecCalls).toBe(1);

    for (const fail of failures) {
      expect(fail).toEqual({
        ok: false,
        status: 409,
        error: "decision_already_resolved",
      });
    }

    const winner = successes[0];
    expect(winner?.ok).toBe(true);
    if (winner?.ok) {
      expect(winner.decision.status).toBe("resolved");
      expect(winner.decision.resolution?.answeredBy).toBe("user-1");
      expect(winner.run?.status).toBe("completed");
      expect(winner.applyResult).toEqual({ applied: true, output: "tool_applied_once" });
    }

    expect(events.filter((e) => e.type === "decision.upsert")).toHaveLength(1);
    expect(events.filter((e) => e.type === "run.upsert")).toHaveLength(1);
    expect(lifecycleEvents).toHaveLength(1);
    expect(lifecycleEvents[0]).toMatchObject({
      type: "decision.resolved",
      runId: run.id,
    });
  });

  it("keeps decision pending and retryable when resolver returns a 409 conflict", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    const { decision, run } = seedRunBoundDecision(db, { now: clock.nowMs() });
    const events: SseEvent[] = [];
    const lifecycleEvents: DecisionLifecycleEvent[] = [];

    let attempt = 0;
    const service = createDecisionService({
      db,
      clock,
      emit: (e) => events.push(e),
      onDecisionEvent: (e) => lifecycleEvents.push(e),
      resolveDecision: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            kind: "conflict",
            status: 409,
            error: "workspace_conflict",
            conflicts: ["src/a.ts"],
          };
        }
        return {
          kind: "settled",
          decisionStatus: "resolved",
          applyResult: { merged: true },
        };
      },
    });

    const first = await service.settle({ decisionId: decision.id, optionId: "approve" });
    expect(first).toEqual({
      ok: false,
      status: 409,
      error: "workspace_conflict",
      conflicts: ["src/a.ts"],
    });

    // Decision and run remain untouched and retryable
    expect(db.getDecision(decision.id)?.status).toBe("pending");
    expect(db.getDecision(decision.id)?.resolution).toBeUndefined();
    expect(db.getRun(run.id)?.status).toBe("waiting_decision");
    expect(events).toEqual([]);
    expect(lifecycleEvents).toEqual([]);

    // Retry succeeds cleanly
    const second = await service.settle({ decisionId: decision.id, optionId: "approve" });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.decision.status).toBe("resolved");
      expect(second.run?.status).toBe("completed");
      expect(second.applyResult).toEqual({ merged: true });
    }
    expect(db.getDecision(decision.id)?.status).toBe("resolved");
    expect(db.getRun(run.id)?.status).toBe("completed");
  });

  it("rolls back BOTH decision and run atomically when prepareInTx throws mid-transaction", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.applyModuleSchema(
      `CREATE TABLE IF NOT EXISTS continuation_log (
        id TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL
      ) STRICT;`,
      ["continuation_log"],
    );

    const { decision, run } = seedRunBoundDecision(db, { now: clock.nowMs() });
    const events: SseEvent[] = [];
    const lifecycleEvents: DecisionLifecycleEvent[] = [];
    let shouldFailPrepare = true;
    let afterCommitCalls = 0;

    const handler: DecisionContinuationHandler = {
      claim(ctx) {
        return {
          claimed: true,
          prepareInTx() {
            db.raw
              .prepare("INSERT INTO continuation_log (id, decision_id) VALUES (?, ?)")
              .run(`log_${ctx.decision.id}`, ctx.decision.id);
            if (shouldFailPrepare) {
              throw new Error("prepare_tx_boom");
            }
          },
          afterCommit() {
            afterCommitCalls += 1;
            return { resumed: true, decisionId: ctx.decision.id };
          },
        };
      },
    };

    const service = createDecisionService({
      db,
      clock,
      emit: (e) => events.push(e),
      onDecisionEvent: (e) => lifecycleEvents.push(e),
      continuationHandlers: [handler],
      resolveDecision: async () => ({
        kind: "continue_turn",
        decisionStatus: "resolved",
        inputText: "Continue now",
      }),
    });

    await expect(service.settle({ decisionId: decision.id, optionId: "approve" })).rejects.toThrow(
      "prepare_tx_boom",
    );

    // Full rollback: decision still pending, run still waiting_decision, continuation_log empty, zero events
    const afterRollbackDec = db.getDecision(decision.id);
    const afterRollbackRun = db.getRun(run.id);
    const logRows = db.raw.prepare("SELECT * FROM continuation_log").all();

    expect(afterRollbackDec?.status).toBe("pending");
    expect(afterRollbackDec?.resolution).toBeUndefined();
    expect(afterRollbackRun?.status).toBe("waiting_decision");
    expect(afterRollbackRun?.finishedAt).toBeNull();
    expect(logRows).toEqual([]);
    expect(events).toEqual([]);
    expect(lifecycleEvents).toEqual([]);
    expect(afterCommitCalls).toBe(0);

    // Retry with prepareInTx succeeding commits everything atomically and runs afterCommit
    shouldFailPrepare = false;
    const retry = await service.settle({ decisionId: decision.id, optionId: "approve" });
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.decision.status).toBe("resolved");
      expect(retry.run?.status).toBe("completed");
      expect(retry.continuationResult).toEqual({ resumed: true, decisionId: decision.id });
    }
    expect(db.raw.prepare("SELECT * FROM continuation_log").all()).toHaveLength(1);
    expect(afterCommitCalls).toBe(1);
    expect(events.map((e) => e.type)).toEqual(["decision.upsert", "run.upsert"]);
    expect(lifecycleEvents.map((e) => e.type)).toEqual(["decision.resolved"]);
  });

  it("supports atomic enqueueContinuationInTx and falls back to synchronous continueTurn when not provided", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.applyModuleSchema(
      `CREATE TABLE IF NOT EXISTS queued_continuations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        input_text TEXT NOT NULL
      ) STRICT;`,
      ["queued_continuations"],
    );

    // Case 1: enqueueContinuationInTx commits atomically and suppresses continueTurn
    const seeded1 = seedRunBoundDecision(db, {
      decisionId: "dec_enq",
      runId: "run_enq",
      threadId: "th_enq",
      topicId: "topic_enq",
      now: clock.nowMs(),
    });
    let syncContinueCalls = 0;

    const enqueueService = createDecisionService({
      db,
      clock,
      resolveDecision: async () => ({
        kind: "continue_turn",
        decisionStatus: "resolved",
        inputText: "Resume via job queue",
      }),
      enqueueContinuationInTx: ({ decision, run, inputText }) => {
        db.raw
          .prepare("INSERT INTO queued_continuations (id, run_id, input_text) VALUES (?, ?, ?)")
          .run(`job_${decision.id}`, run.id, inputText);
      },
      continueTurn: async () => {
        syncContinueCalls += 1;
        return null;
      },
    });

    const res1 = await enqueueService.settle({
      decisionId: seeded1.decision.id,
      optionId: "approve",
    });
    expect(res1.ok).toBe(true);
    expect(syncContinueCalls).toBe(0);
    expect(db.raw.prepare("SELECT * FROM queued_continuations").all()).toEqual([
      { id: "job_dec_enq", run_id: "run_enq", input_text: "Resume via job queue" },
    ]);

    // Case 2: without enqueueContinuationInTx, synchronous continueTurn is invoked post-commit
    const seeded2 = seedRunBoundDecision(db, {
      decisionId: "dec_sync",
      runId: "run_sync",
      threadId: "th_sync",
      topicId: "topic_sync",
      now: clock.nowMs(),
    });

    const syncService = createDecisionService({
      db,
      clock,
      resolveDecision: async () => ({
        kind: "continue_turn",
        decisionStatus: "resolved",
        inputText: "Resume synchronously",
      }),
      continueTurn: async (params) => {
        expect(db.getDecision(params.decision.id)?.status).toBe("resolved");
        expect(db.getRun(params.run.id)?.status).toBe("completed");
        expect(params.inputText).toBe("Resume synchronously");
        const nextRun: Run = {
          id: "run_sync_cont",
          threadId: params.thread.id,
          status: "completed",
          policy: params.run.policy,
          decision: null,
          usage: null,
          error: null,
          startedAt: clock.nowMs(),
          finishedAt: clock.nowMs(),
        };
        return { run: nextRun, replyText: "Continued reply" };
      },
    });

    const res2 = await syncService.settle({
      decisionId: seeded2.decision.id,
      optionId: "approve",
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.continuedRun?.id).toBe("run_sync_cont");
      expect(res2.replyText).toBe("Continued reply");
    }
  });

  it("handles expiration via CAS transition, emits decision.upsert and decision.expired once, and never runs resolver", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    const expiresAt = clock.nowMs() + 5_000;
    db.upsertDecision({
      id: "dec_expiring",
      runId: null,
      threadId: null,
      topicId: null,
      owner: { kind: "gate", id: "g-1" },
      title: "Time-bounded gate",
      blocks: [],
      options: [{ id: "ok", label: "OK" }],
      status: "pending",
      expiresAt,
      createdAt: clock.nowMs(),
      updatedAt: clock.nowMs(),
    });

    const events: SseEvent[] = [];
    const lifecycleEvents: DecisionLifecycleEvent[] = [];
    let resolverCalls = 0;

    const service = createDecisionService({
      db,
      clock,
      emit: (e) => events.push(e),
      onDecisionEvent: (e) => lifecycleEvents.push(e),
      resolveDecision: async () => {
        resolverCalls += 1;
        return { kind: "settled", decisionStatus: "resolved" };
      },
    });

    // Advance past expiresAt
    clock.advanceByMs(5_000);

    const [r1, r2] = await Promise.all([
      service.settle({ decisionId: "dec_expiring", optionId: "ok" }),
      service.settle({ decisionId: "dec_expiring", optionId: "ok" }),
    ]);

    expect(resolverCalls).toBe(0);
    expect(r1).toEqual({ ok: false, status: 409, error: "decision_expired" });
    expect(r2).toEqual({ ok: false, status: 409, error: "decision_already_resolved" });
    expect(db.getDecision("dec_expiring")?.status).toBe("expired");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "decision.upsert",
      decision: { id: "dec_expiring", status: "expired" },
    });
    expect(lifecycleEvents).toHaveLength(1);
    expect(lifecycleEvents[0]).toMatchObject({
      type: "decision.expired",
      runId: null,
    });
  });

  it("aborts cleanly with 409 when decision or run is externally mutated during resolver execution", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    const { decision, run } = seedRunBoundDecision(db, { now: clock.nowMs() });
    const events: SseEvent[] = [];
    const lifecycleEvents: DecisionLifecycleEvent[] = [];

    const service = createDecisionService({
      db,
      clock,
      emit: (e) => events.push(e),
      onDecisionEvent: (e) => lifecycleEvents.push(e),
      resolveDecision: async () => {
        // Simulate an external run cancellation before the transaction runs
        db.updateRun(run.id, { status: "canceled", finishedAt: clock.nowMs() });
        return { kind: "settled", decisionStatus: "resolved" };
      },
    });

    const res = await service.settle({ decisionId: decision.id, optionId: "approve" });
    expect(res).toEqual({ ok: false, status: 409, error: "decision_already_resolved" });
    // Because updateRun CAS failed inside db.transaction(), decision status was rolled back to pending
    expect(db.getDecision(decision.id)?.status).toBe("pending");
    expect(db.getRun(run.id)?.status).toBe("canceled");
    expect(events).toEqual([]);
    expect(lifecycleEvents).toEqual([]);
  });

  it("emits decision.canceled for canceled settlements and returns 404 for unknown decisions", async () => {
    const clock = createDeterministicVirtualClock(1_700_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    const lifecycleEvents: DecisionLifecycleEvent[] = [];
    const service = createDecisionService({
      db,
      clock,
      onDecisionEvent: (e) => lifecycleEvents.push(e),
      resolveDecision: async () => ({
        kind: "settled",
        decisionStatus: "canceled",
        applyResult: { rejected: true },
      }),
    });

    expect(await service.settle({ decisionId: "missing" })).toEqual({
      ok: false,
      status: 404,
      error: "decision_not_found",
    });
    expect(await service.settleByRunId({ runId: "missing_run" })).toEqual({
      ok: false,
      status: 404,
      error: "decision_not_found",
    });

    const { decision } = seedRunBoundDecision(db, { now: clock.nowMs() });
    const res = await service.settle({ decisionId: decision.id, optionId: "reject" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.decision.status).toBe("canceled");
    }
    expect(lifecycleEvents).toHaveLength(1);
    expect(lifecycleEvents[0]?.type).toBe("decision.canceled");
  });

  it("AC-16: src/server/core/decisions.ts contains zero business imports or business-word references", () => {
    const decisionsSrc = readFileSync(path.join(import.meta.dirname, "decisions.ts"), "utf8");
    const forbiddenBusinessImports =
      /from\s+["'](?:\.\.\/)+(?:memory|skills|schedules|collaboration|secretary|workflow|attachments|mcp|bunny|magpie)(?:\/|\.js["']|["'])/i;
    const forbiddenBusinessRefs =
      /\b(?:memory|skills|schedules|collaboration|secretary|workflow|mcp|bunny|magpie)\b|attachments\//i;

    expect(decisionsSrc).not.toMatch(forbiddenBusinessImports);
    expect(decisionsSrc).not.toMatch(forbiddenBusinessRefs);
  });
});
