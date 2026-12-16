import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  EmpiricalTurnEvidence,
} from "../contracts/index.js";
import { prepareCheckpointDiffAssets } from "../state/checkpoints.js";
import { openDatabase } from "../state/db.js";
import { DeskStore } from "../state/desk-store.js";
import { DeskCoordinator } from "./desk-coordinator.js";
import { DeskEventBus } from "./desk-events.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { LiveHandleRegistry } from "./live-handles.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import {
  applyWorkerLifecycleInTx,
  flushWorkerLifecyclePostCommit,
  reconcileStartupControlPlaneInTx,
} from "./worker-lifecycle.js";

function emptyEvidence(): EmpiricalTurnEvidence {
  return {
    dispatchedWorkers: [],
    changedFiles: [],
    verificationNotes: [],
    askRequest: null,
  };
}

function makeTurnResult(params: {
  status: AgentTurnExecutionResult["status"];
  text: string;
  stopReason: string | null;
  errorMessage?: string | null;
}): AgentTurnExecutionResult {
  return {
    status: params.status,
    finalTurnText: params.text,
    lastAnyTurnText: params.text,
    stopReason: params.stopReason,
    errorMessage: params.errorMessage ?? null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: emptyEvidence(),
  };
}

interface PendingTurn {
  readonly request: AgentTurnExecutionRequest;
  readonly resolve: (result: AgentTurnExecutionResult) => void;
  readonly reject: (err: unknown) => void;
}

function createControlledDriver() {
  const byRunId = new Map<string, PendingTurn>();
  const ordered: PendingTurn[] = [];
  const driver: AgentTurnDriver = {
    getPaidLlmCallCount: () => ordered.length,
    formatDeskUpdates: (updates) => updates.map((u) => `[${u.kind}:${u.summary}]`).join("\n"),
    formatDeskDispatch: (info) => `[dispatch:${info.workerSessionId}:${info.brief}]`,
    distillTopicMemory: async () => ({
      ok: true,
      rawText: '{"noop":true,"candidates":[]}',
      noop: true,
      candidates: [],
    }),
    executeTurn: (request) =>
      new Promise<AgentTurnExecutionResult>((resolve, reject) => {
        const entry: PendingTurn = { request, resolve, reject };
        byRunId.set(request.runId, entry);
        ordered.push(entry);
      }),
  };
  return { driver, byRunId, ordered };
}

async function flushTurnLoop(ticks = 4): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function countTraceBundlesOnDisk(traceDir: string): number {
  let count = 0;
  for (const bucket of ["incidents", "recent"]) {
    const dir = path.join(traceDir, bucket);
    try {
      count += readdirSync(dir).filter((name) => name.endsWith(".trace.json")).length;
    } catch {
      // bucket dir not created when zero traces persisted
    }
  }
  return count;
}

describe("SessionTurnEngine epoch & AbortSignal settlement fences (:244, :337, :517, :550)", () => {
  const tempDirs: string[] = [];
  const coordinators: DeskCoordinator[] = [];
  const dbs: Array<{ close(): void }> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (coordinators.length > 0) {
      coordinators.pop()?.stop();
    }
    while (dbs.length > 0) {
      dbs.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts a committed dispatch before secretary settlement and limits polling to that turn and worker", async () => {
    const { driver, ordered } = createControlledDriver();
    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(db, driver, {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    });
    coordinators.push(desk);
    const topic = desk.createTopic({
      title: "Dispatch",
      autoDispatch: true,
      workspacePath: makeTempDir("dispatch-"),
    });
    const historical = desk.createCoworkerSession({ topicId: topic.id, name: "Previous" });
    if (historical.status !== 201) throw new Error("Cannot create previous worker");
    const target = desk.createCoworkerSession({ topicId: topic.id, name: "Target" });
    if (target.status !== 201) throw new Error("Cannot create target worker");
    await desk.sendMessage("secretary", { text: "Delegate", submissionId: "dispatch-now" });
    await flushTurnLoop();
    const parent = ordered[0] as PendingTurn;
    const tools = parent.request.toolSpec.toolHandlers;
    const input = { topicId: topic.id, prompt: "Review files", task: "Review files" };
    const approval = tools.dispatch_worker?.({
      ...input,
      requiresApproval: true,
      workerSessionId: historical.data.id,
    });
    expect(approval).toMatchObject({ accepted: false, code: "approval_required" });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const accepted = tools.dispatch_worker?.({ ...input, workerSessionId: target.data.id });
    expect(accepted).toMatchObject({
      accepted: true,
      message: expect.stringContaining("异步启动"),
    });
    await flushTurnLoop();
    expect(ordered).toHaveLength(2);
    const worker = ordered[1] as PendingTurn;
    const id = worker.request.threadId;
    expect(id).toBe(target.data.id);
    expect(id).not.toBe(historical.data.id);
    expect(accepted).toMatchObject({ workerSessionId: id });
    expect(desk.store.transaction(() => desk.store.getActiveRunId("secretary"))).toBe(
      parent.request.runId,
    );
    expect(desk.store.transaction(() => desk.store.getActiveRunId(id))).toBe(worker.request.runId);
    const inspect = (bindings: typeof tools, threadId: string) => [
      bindings.session_activity?.({ threadId }),
      bindings.session_stats?.({ threadId }),
      bindings.session_read?.({ threadId }),
      bindings.get_worker_receipt?.({ workerSessionId: threadId }),
    ];
    for (const result of inspect(tools, id)) {
      expect(result).toMatchObject({
        ok: true,
        workerSessionId: id,
        code: "await_worker_callback",
        message: expect.stringContaining("结束当前回合"),
      });
    }
    const readable = (threadId: string, state: "idle" | "running") => [
      { ok: true, threadId, items: expect.any(Array) },
      { ok: true, threadId, state, sessionKind: "coworker" },
      { ok: true, threadId, state, messages: expect.any(Array) },
      { workerSessionId: threadId, topicId: topic.id, workerState: state, receipt: null },
    ];
    expect(inspect(tools, historical.data.id)).toMatchObject(readable(historical.data.id, "idle"));
    parent.resolve(makeTurnResult({ status: "completed", text: "Delegated", stopReason: "stop" }));
    await flushTurnLoop();
    expect(desk.store.transaction(() => desk.store.getActiveRunId("secretary"))).toBeNull();
    expect(ordered.filter((entry) => entry.request.threadId === id)).toEqual([worker]);
    await desk.sendMessage("secretary", { text: "Check status", submissionId: "check-later" });
    await flushTurnLoop();
    const next = ordered[2] as PendingTurn;
    expect(inspect(next.request.toolSpec.toolHandlers, id)).toMatchObject(readable(id, "running"));
  });

  it("fence :244 (commitFencedTurnFailure): rejects stale-epoch failure settlement so late errors neither overwrite paused/preempted state nor bump active epoch", async () => {
    const { driver, ordered } = createControlledDriver();
    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(db, driver, {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    });
    coordinators.push(desk);

    const finishedEvents: Array<{ runId: string; status: string }> = [];
    const origPublish = desk.events.publish.bind(desk.events);
    desk.events.publish = ((event, data) => {
      if (event === "desk.run_finished") {
        const payload = data as { runId?: string; status?: string };
        if (payload.runId && payload.status) {
          finishedEvents.push({ runId: payload.runId, status: payload.status });
        }
      }
      return origPublish(event, data);
    }) as typeof desk.events.publish;

    const topic = desk.createTopic({ title: "Fence 244 Topic" });
    const created = desk.createCoworkerSession({ topicId: topic.id, name: "Worker-244" });
    expect(created.status).toBe(201);
    if (created.status !== 201) return;
    const workerId = created.data.id;

    // 1. Start R1 (epoch 1), stop R1, and immediately launch R2 (epoch 3) while R1's driver promise is still in flight
    await desk.sendMessage(workerId, { text: "Turn 1", submissionId: "sub-244-1" });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const r1 = ordered[0] as PendingTurn;

    expect(desk.stopWorker(workerId, { allowPreemptHuman: true }).status).toBe(200);
    await desk.sendMessage(workerId, { text: "Turn 2 fresh", submissionId: "sub-244-2" });
    await flushTurnLoop();
    expect(ordered).toHaveLength(2);
    const r2 = ordered[1] as PendingTurn;
    const epochDuringR2 = desk.store.transaction(() => desk.store.mailbox.getThreadEpoch(workerId));

    // 2. Late R1 settles with an upstream error into commitFencedTurnFailure while R2 owns the thread
    r1.resolve(
      makeTurnResult({
        status: "error",
        text: "",
        stopReason: "error",
        errorMessage: "HTTP 500 Internal Server Error from stale turn R1",
      }),
    );
    await flushTurnLoop();

    // Stale R1 failure MUST be fenced off: epoch stays at R2's epoch, worker stays running, zero STALLED_OR_ERROR card
    expect(desk.store.transaction(() => desk.store.mailbox.getThreadEpoch(workerId))).toBe(
      epochDuringR2,
    );
    expect(desk.store.transaction(() => desk.store.getWorkerSession(workerId)?.workerState)).toBe(
      "running",
    );
    expect(desk.store.transaction(() => desk.store.listAttentionItems({ status: "open" }))).toEqual(
      [],
    );
    expect(finishedEvents.filter((e) => e.runId === r1.request.runId)).toHaveLength(0);

    // 3. Active R2 must still commit cleanly under its own epoch without being invalidated by R1
    r2.resolve(
      makeTurnResult({
        status: "completed",
        text: "R2_CLEAN_COMMIT",
        stopReason: "stop",
      }),
    );
    await flushTurnLoop();

    const msgs = desk.store.transaction(() => desk.store.listMessages(workerId));
    expect(msgs.some((m) => m.author === "assistant" && m.text.includes("R2_CLEAN_COMMIT"))).toBe(
      true,
    );
    expect(
      desk.store.transaction(
        () => desk.store.listRuns(workerId).find((r) => r.id === r2.request.runId)?.status,
      ),
    ).toBe("completed");
  });

  it("fence :337 (commitFencedTurnCompletion): blocks un-aborted late completion when thread epoch advanced on paths without checkpoint stale_epoch precheck", async () => {
    const { driver, ordered } = createControlledDriver();
    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(db, driver, {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    });
    coordinators.push(desk);

    // Control-plane secretary turn R1: translateTurnResult does not run prepareTaskCompletionCheckpoint (:550),
    // and reconcileStartupControlPlaneInTx advances epoch without firing controller.abort (:517).
    // Thus ONLY :337 commitFencedTurnCompletion's turnFence stands between zombie output and SQLite!
    await desk.sendMessage("secretary", {
      text: "Control turn before epoch bump",
      submissionId: "sub-337-sec-1",
    });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const secTurn = ordered[0] as PendingTurn;
    expect(secTurn.request.signal.aborted).toBe(false);

    desk.store.transaction(() => {
      reconcileStartupControlPlaneInTx(desk.store);
    });
    expect(secTurn.request.signal.aborted).toBe(false);

    secTurn.resolve(
      makeTurnResult({
        status: "completed",
        text: "ZOMBIE_SECRETARY_337_LEAK",
        stopReason: "stop",
      }),
    );
    await flushTurnLoop();

    const secMsgs = desk.store.transaction(() => desk.store.listMessages("secretary"));
    expect(
      secMsgs.some((m) => m.author === "assistant" && m.text.includes("ZOMBIE_SECRETARY_337_LEAK")),
    ).toBe(false);
    const secRun = desk.store.transaction(() =>
      desk.store.listRuns("secretary").find((r) => r.id === secTurn.request.runId),
    );
    expect(secRun?.status).toBe("failed");

    // Data-plane subagent (depth >= 2) turn: also bypasses prepareTaskCompletionCheckpoint (:550)
    const topic = desk.createTopic({
      title: "Fence 337 Subagent Topic",
      capabilityPackIds: ["project_fs"],
    });
    const disp = desk.dispatchWorker({
      topicId: topic.id,
      task: "Parent for subagent fence 337",
      requiresApproval: false,
      requestedBy: "secretary",
    });
    expect(disp.accepted).toBe(true);
    if (!disp.accepted) return;

    await desk.sendMessage(disp.workerSessionId, {
      text: "Spawn async scout",
      submissionId: "sub-337-parent",
    });
    await flushTurnLoop();
    const parentTurn = ordered[1] as PendingTurn;
    if (parentTurn.request.toolSpec.plane !== "data") return;

    await parentTurn.request.toolSpec.toolHandlers.spawn_subagent?.({
      agentType: "scout",
      mode: "scout",
      brief: "Scout337",
      prompt: "Read-only background scan",
      wait: false,
    });
    await flushTurnLoop();
    const childTurn = ordered[2] as PendingTurn;
    expect(childTurn).toBeDefined();
    expect(childTurn.request.signal.aborted).toBe(false);

    // workflow_startup_abort has abortReason: null — advances DB epoch & fails run while signal.aborted stays false
    desk.store.transaction(() => {
      applyWorkerLifecycleInTx(desk.store, childTurn.request.threadId, "workflow_startup_abort");
    });
    expect(childTurn.request.signal.aborted).toBe(false);

    childTurn.resolve(
      makeTurnResult({
        status: "completed",
        text: "ZOMBIE_SUBAGENT_337_LEAK",
        stopReason: "stop",
      }),
    );
    parentTurn.resolve(
      makeTurnResult({
        status: "completed",
        text: "Parent finished",
        stopReason: "stop",
      }),
    );
    await flushTurnLoop();

    const childMsgs = desk.store.transaction(() =>
      desk.store.listMessages(childTurn.request.threadId),
    );
    expect(
      childMsgs.some(
        (m) => m.author === "assistant" && m.text.includes("ZOMBIE_SUBAGENT_337_LEAK"),
      ),
    ).toBe(false);
    expect(
      desk.store.transaction(
        () => desk.store.getWorkerSession(childTurn.request.threadId)?.workerState,
      ),
    ).toBe("paused");
  });

  it("fence :517 (controller.signal.aborted): routes aborted-signal turns that resolve 'completed' into commitFencedTurnFailure instead of completion", async () => {
    const traceDir = makeTempDir("mgb-fence517-traces-");
    const { driver, ordered } = createControlledDriver();
    const db = openDatabase(":memory:");
    dbs.push(db);
    const store = new DeskStore(db, traceDir, { DESK_TRACE_DIR: traceDir });
    const events = new DeskEventBus();
    const liveHandles = new LiveHandleRegistry();

    const ctx: DeskRuntimeContext = {
      store,
      driver,
      events,
      env: {
        DESK_TRACE_DIR: traceDir,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
      globalMemoryDir: null,
      defaultWorkspacesDir: null,
      liveHandles,
      createTopic: (input) => {
        const created = store.createTopic({
          title: input.title,
          capabilityPackIds: input.capabilityPackIds ?? [],
          autoDispatch: input.autoDispatch ?? true,
          memoryDoc: "",
          workspacePath: input.workspacePath ?? null,
        });
        return {
          ...created,
          openAttentionCount: 0,
          workers: [],
          workflowRuns: [],
        };
      },
      isClosed: () => false,
      readWatchdogLimits: () => ({
        idleWindowMs: { idle_model: 120_000, idle_text: 120_000, idle_tool: 120_000 },
        runTimeoutMs: 240_000,
        maxRunTimeoutMs: 900_000,
        chainTimeoutMs: 1_200_000,
      }),
      touchTopicFocusLease: () => 0,
      emitUpdate: () => {},
      emitStreamEvent: () => {},
      enqueueParentNotice: () => {},
      drainMailbox: () => {},
      runGuarded: (_label, fn) => {
        Promise.resolve(fn()).catch(() => {});
      },
      spawnDelegatedTurn: async () => {},
    };

    const engine = createSessionTurnEngine(ctx);
    store.ensureSecretarySession();

    // Admit a human turn on secretary (epoch = 1, active run in 'running' state)
    const sendRes = await engine.sendMessage("secretary", {
      text: "Execute cancellable turn",
      submissionId: "sub-517-1",
    });
    expect(sendRes.status).toBe(200);
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const pending = ordered[0] as PendingTurn;

    // Fire post-commit abort handle WITHOUT bumping SQLite run_epoch yet (epoch remains 1 === turn.epoch).
    // If :517 (controller.signal.aborted) is removed, :550 and :337 see matching epoch=1 and illegally commit completion!
    flushWorkerLifecyclePostCommit(ctx, {
      abortTargets: [{ threadId: "secretary", reason: "client_abort_signal" }],
      sandboxDirsToCleanup: [],
      skillThreadsToRelease: [],
    });
    expect(pending.request.signal.aborted).toBe(true);

    // Driver ignores AbortSignal and resolves status: 'completed'
    pending.resolve(
      makeTurnResult({
        status: "completed",
        text: "ILLEGAL_COMPLETION_AFTER_SIGNAL_ABORT",
        stopReason: "stop",
      }),
    );
    await flushTurnLoop();

    const runAfter = store.transaction(() =>
      store.listRuns("secretary").find((r) => r.id === pending.request.runId),
    );
    expect(runAfter?.status).toBe("failed");
    if (runAfter?.status === "failed") {
      expect(runAfter.reason).toBe("interrupted");
    }
    const msgsAfter = store.transaction(() => store.listMessages("secretary"));
    expect(
      msgsAfter.some(
        (m) => m.author === "assistant" && m.text.includes("ILLEGAL_COMPLETION_AFTER_SIGNAL_ABORT"),
      ),
    ).toBe(false);
  });

  it("fence :550 (translated.staleOrGuardedAbort === 'stale_epoch'): short-circuits stale coworker checkpoint translation before completion & trace success persistence", async () => {
    const ws = makeTempDir("mgb-fence550-ws-");
    const traceDir = makeTempDir("mgb-fence550-traces-");
    writeFileSync(path.join(ws, "index.ts"), "export const base = 1;\n", "utf8");

    const { driver, ordered } = createControlledDriver();
    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(
      db,
      driver,
      {
        DESK_TRACE_DIR: traceDir,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
      null,
      null,
      traceDir,
    );
    coordinators.push(desk);

    const topic = desk.createTopic({
      title: "Fence 550 Topic",
      workspacePath: ws,
      capabilityPackIds: ["project_fs"],
    });
    const created = desk.createCoworkerSession({
      topicId: topic.id,
      name: "Worker-550",
      agentType: "general",
    });
    expect(created.status).toBe(201);
    if (created.status !== 201) return;
    const workerId = created.data.id;

    // Seed baseline checkpoint cp1
    const msg1Id = desk.store.transaction(() => {
      const r0 = desk.store.startRun({
        threadId: workerId,
        submissionId: "sub-550-seed",
        userText: "Seed baseline",
        ownerKind: "human",
      });
      desk.store.completeRun({ threadId: workerId, runId: r0.runId, replyText: "Seeded." });
      return desk.store.listMessages(workerId)[0]?.id ?? null;
    });
    const cp1 = prepareCheckpointDiffAssets({
      topicId: topic.id,
      workspacePath: ws,
      taskId: workerId,
      originMessageId: msg1Id,
      kind: "task_complete",
      intentSummary: "Baseline cp1",
    });
    desk.store.transaction(() => desk.store.checkpoints.commitPrepared(cp1));

    // Start in-flight coworker turn R1 (captures workspace baselineManifest)
    await desk.sendMessage(workerId, {
      text: "Mutate after baseline",
      submissionId: "sub-550-turn1",
    });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const r1 = ordered[0] as PendingTurn;
    expect(r1.request.signal.aborted).toBe(false);

    // Rewind context-cut lifecycle advances worker epoch with abortReason: null (signal.aborted remains false!)
    desk.store.transaction(() => {
      applyWorkerLifecycleInTx(desk.store, workerId, "rewind_context_cut");
    });
    expect(r1.request.signal.aborted).toBe(false);

    // Late R1 driver resolves 'completed'. prepareTaskCompletionCheckpoint flags staleEpoch -> :550 MUST return immediately
    // without falling through to commitFencedTurnCompletion or traceSession.finalizeSuccess!
    r1.resolve(
      makeTurnResult({
        status: "completed",
        text: "STALE_EPOCH_550_SHOULD_NOT_RECORD_DONE_TRACE",
        stopReason: "stop",
      }),
    );
    await flushTurnLoop();

    const msgs = desk.store.transaction(() => desk.store.listMessages(workerId));
    expect(
      msgs.some(
        (m) =>
          m.author === "assistant" &&
          m.text.includes("STALE_EPOCH_550_SHOULD_NOT_RECORD_DONE_TRACE"),
      ),
    ).toBe(false);
    // With :550 intact, stale_epoch returns early and persists 0 misleading 'done' trace bundles on disk
    expect(countTraceBundlesOnDisk(traceDir)).toBe(0);
  });
});
