import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../infra/sqlite-executor.js";
import { TraceStore, type TurnTraceBundle } from "../infra/trace-store.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { getScheduleStore } from "../schedule/schedule-runner.js";
import { ALL_DEFINED_TOOLS } from "../tools/registry.js";
import {
  createTopicCapabilityRegistry,
  defineToolSet,
  type ToolContext,
} from "../tools/tool-core.js";
import { insertCheckpoint, prepareCheckpointDiffAssets } from "../workspace/checkpoints.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import { dispatchWorker } from "./desk-operations.js";
import {
  createControlledTurnDriver,
  makeCompletedTurnResult,
  type ControlledPendingTurn as PendingTurn,
} from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createAgentTurnDriver } from "./session-driver.js";
import { sealRoleKind } from "./session-policies.js";
import { createSessionRuntime, type SessionRuntime, TaskWatchdog } from "./session-runtime.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionResult,
  EmpiricalTurnEvidence,
} from "./session-types.js";
import { transitionWorkerLifecycle } from "./worker-lifecycle.js";

const manageScheduleTool = (() => {
  const t = ALL_DEFINED_TOOLS.find((x) => x.descriptor.id === "manage_schedule");
  if (!t) throw new Error("Missing manage_schedule");
  return t;
})();

const TURN_ENGINE_TOOL_IDS = new Set([
  "dispatch_worker",
  "steer_worker",
  "list_topics",
  "memory_search",
  "web_search",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "grep_project_files",
  "find_project_files",
  "run_project_script",
]);
const { tools, policyView } = defineToolSet(
  ALL_DEFINED_TOOLS.filter((t) => TURN_ENGINE_TOOL_IDS.has(t.descriptor.id)),
);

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

const createControlledDriver = createControlledTurnDriver;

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
  const coordinators: SessionRuntime[] = [];
  const dbs: Array<{ close(): void }> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (coordinators.length > 0) {
      coordinators.pop()?.shutdown();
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
    const desk = createSessionRuntime({
      db,
      driver,
      env: {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    coordinators.push(desk);
    const topic = desk.createTopic({
      title: "Dispatch",
      autoDispatch: true,
      workspacePath: makeTempDir("dispatch-"),
    });
    const historical = desk.createCoworkerSession({
      topicId: topic.id,
      name: "Previous",
    });
    if (historical.status !== 201) throw new Error("Cannot create previous worker");
    const target = desk.createCoworkerSession({
      topicId: topic.id,
      name: "Target",
    });
    if (target.status !== 201) throw new Error("Cannot create target worker");
    await desk.sendMessage("secretary", {
      text: "Delegate",
      submissionId: "dispatch-now",
    });
    await flushTurnLoop();
    const parent = ordered[0] as PendingTurn;
    const tools = parent.request.toolSpec.toolHandlers;
    const input = {
      topicId: topic.id,
      prompt: "Review files",
      task: "Review files",
    };
    const approval = tools.dispatch_worker?.({
      ...input,
      requiresApproval: true,
      workerSessionId: historical.data.id,
    });
    expect(approval).toMatchObject({
      accepted: false,
      code: "approval_required",
    });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const accepted = tools.dispatch_worker?.({
      ...input,
      workerSessionId: target.data.id,
    });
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
      {
        workerSessionId: threadId,
        topicId: topic.id,
        workerState: state,
        receipt: null,
      },
    ];
    expect(inspect(tools, historical.data.id)).toMatchObject(readable(historical.data.id, "idle"));
    parent.resolve(
      makeTurnResult({
        status: "completed",
        text: "Delegated",
        stopReason: "stop",
      }),
    );
    await flushTurnLoop();
    expect(desk.store.transaction(() => desk.store.getActiveRunId("secretary"))).toBeNull();
    expect(ordered.filter((entry) => entry.request.threadId === id)).toEqual([worker]);
    await desk.sendMessage("secretary", {
      text: "Check status",
      submissionId: "check-later",
    });
    await flushTurnLoop();
    const next = ordered[2] as PendingTurn;
    expect(inspect(next.request.toolSpec.toolHandlers, id)).toMatchObject(readable(id, "running"));
  });

  it("fence :244 (commitFencedTurnFailure): rejects stale-epoch failure settlement so late errors neither overwrite paused/preempted state nor bump active epoch", async () => {
    const { driver, ordered } = createControlledDriver();
    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = createSessionRuntime({
      db,
      driver,
      env: {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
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
    const created = desk.createCoworkerSession({
      topicId: topic.id,
      name: "Worker-244",
    });
    expect(created.status).toBe(201);
    if (created.status !== 201) return;
    const workerId = created.data.id;

    // 1. Start R1 (epoch 1), stop R1, and immediately launch R2 (epoch 3) while R1's driver promise is still in flight
    await desk.sendMessage(workerId, {
      text: "Turn 1",
      submissionId: "sub-244-1",
    });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const r1 = ordered[0] as PendingTurn;

    expect(desk.stopWorker({ workerId, allowPreemptHuman: true }).status).toBe(200);
    await desk.sendMessage(workerId, {
      text: "Turn 2 fresh",
      submissionId: "sub-244-2",
    });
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
    const desk = createSessionRuntime({
      db,
      driver,
      env: {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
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
      for (const controlThreadId of desk.store.failOrphanControlRuns()) {
        desk.store.mailbox.bumpThreadEpoch(controlThreadId);
      }
      desk.store.mailbox.clearHumanTurns();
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
    const disp = desk.store.transaction(() =>
      dispatchWorker(desk.store, {
        topicId: topic.id,
        task: "Parent for subagent fence 337",
        requiresApproval: false,
        requestedBy: "secretary",
      }),
    );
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

    // workflow_startup_abort without liveHandles advances DB epoch & fails run while signal.aborted stays false
    transitionWorkerLifecycle(
      { store: desk.store },
      childTurn.request.threadId,
      "workflow_startup_abort",
    );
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
    const fx = createNarrowRuntimeContextFixture({
      driver,
      traceDir,
      env: { DESK_TRACE_DIR: traceDir },
    });
    dbs.push({ close: () => fx.close() });
    const { store, liveHandles } = fx;

    const engine = createSessionTurnEngine(fx.ctx);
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

    // Fire abort handle WITHOUT bumping SQLite run_epoch yet (epoch remains 1 === turn.epoch).
    liveHandles.abort("secretary", new Error("client_abort_signal"));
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
    const desk = createSessionRuntime({
      db,
      driver,
      env: {
        DESK_TRACE_DIR: traceDir,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
      globalMemoryDir: null,
      defaultWorkspacesDir: null,
      traces: new TraceStore(traceDir, {}),
      snapshots: getSnapshotStore(db),
    });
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
      desk.store.completeRun({
        threadId: workerId,
        runId: r0.runId,
        replyText: "Seeded.",
      });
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
    desk.store.transaction(() => insertCheckpoint(db, cp1));

    // Start in-flight coworker turn R1 (captures workspace baselineManifest)
    await desk.sendMessage(workerId, {
      text: "Mutate after baseline",
      submissionId: "sub-550-turn1",
    });
    await flushTurnLoop();
    expect(ordered).toHaveLength(1);
    const r1 = ordered[0] as PendingTurn;
    expect(r1.request.signal.aborted).toBe(false);

    // Rewind context-cut lifecycle without liveHandles advances worker epoch while signal.aborted remains false
    transitionWorkerLifecycle({ store: desk.store }, workerId, "rewind_context_cut");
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

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { workerReceiptSchema } from "../../shared/session-protocol.js";
import { isBoundWorkspaceDir, writeWorkspaceFile } from "../workspace/workspace-fs.js";

import {
  sseText as buildSseText,
  sseTools as buildSseTools,
  type WireMsg,
  type WireReq,
  readWireMsgText as wireText,
} from "./driver-test-fixture.js";

async function waitForDeskPredicate(desk: SessionRuntime, predicate: () => boolean): Promise<void> {
  if (predicate()) return;
  const ac = new AbortController();
  const cursor = desk.events.cursor();
  try {
    for await (const _evt of desk.events.follow(cursor, ac.signal)) {
      if (predicate()) {
        ac.abort();
        return;
      }
    }
  } finally {
    ac.abort();
  }
}

describe("SessionTurnEngine budget continuation, context_overflow compaction & retry cap", () => {
  const tempDirs: string[] = [];
  const coordinators: SessionRuntime[] = [];
  const dbs: Array<{ close(): void }> = [];
  const origFetch = globalThis.fetch;

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (coordinators.length > 0) coordinators.pop()?.shutdown();
    while (dbs.length > 0) dbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-continues across DESK_MAX_LLM_TURNS=3 replaying 3 receipts, recovers from HTTP 400 context_overflow with pinned #r_ anchor, and hard-stops on 2nd consecutive overflow", async () => {
    const ws1 = makeTempDir("mgb-ws-budget-");
    const ws2 = makeTempDir("mgb-ws-overflow-");
    const ws3 = makeTempDir("mgb-ws-hardstop-");

    writeFileSync(
      path.join(ws1, "package.json"),
      JSON.stringify({
        name: "ws-budget-sample",
        type: "module",
        scripts: { test: "node --test" },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(ws1, "add.mjs"),
      "export function add(a, b) { return a - b; }\n",
      "utf8",
    );
    writeFileSync(
      path.join(ws1, "mul.mjs"),
      "export function mul(a, b) { return a + b; }\n",
      "utf8",
    );
    writeFileSync(
      path.join(ws1, "math.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { add } from "./add.mjs";',
        'import { mul } from "./mul.mjs";',
        "assert.equal(add(2, 3), 5);",
        "assert.equal(mul(2, 3), 6);",
      ].join("\n"),
      "utf8",
    );

    const host = "turn-budget-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "fixture-key",
      OPENAI_MODEL: "inproc-turn-engine-model",
      DESK_MAX_LLM_TURNS: "3",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    };

    const secretaryDoneSituations: string[] = [];
    const secretaryHardStopUpdates: Array<{
      lastUserText: string;
      rejectedDispatchResult: Record<string, unknown>;
    }> = [];
    let overflowResumedWorkerPrompt = "";
    let overflowResumedWireMessages: readonly WireMsg[] | null = null;
    let budgetPhase2InitialWireMessages: readonly WireMsg[] | null = null;
    let budgetRunCount = 0;
    let overflowRecoverRunCount = 0;
    let hardStopRunCount = 0;
    const workerPromptHashes = new Set<string>();

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUserIdx = msgs.findLastIndex(
        (m) => m.role === "user" && !wireText(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? wireText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(wireText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t.type === "function" ? t.function?.name : t.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;

      if (!isSecretary) {
        const sys = msgs.find((m) => m.role === "system");
        if (sys) workerPromptHashes.add(createHash("sha256").update(wireText(sys)).digest("hex"));
      }

      if (!isSecretary && allText.includes("TASK_OVERFLOW_RECOVER")) {
        if (toolResultCount === 0 && !lastUserText.includes("CONTINUE_AFTER_OVERFLOW")) {
          overflowRecoverRunCount += 1;
        }
        if (overflowRecoverRunCount === 1 && toolResultCount >= 2) {
          return new Response(
            JSON.stringify({
              error: {
                message: "maximum context length exceeded: prompt is too long for context window",
                type: "invalid_request_error",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
      }

      if (!isSecretary && allText.includes("TASK_ALWAYS_OVERFLOW")) {
        if (toolResultCount === 0) hardStopRunCount += 1;
        return new Response(
          JSON.stringify({
            error: {
              message: "maximum context length exceeded: request too large",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (isSecretary) {
        if (lastMsg?.role === "tool") {
          const toolOut = JSON.parse(wireText(lastMsg)) as Record<string, unknown>;
          if (lastUserText.includes('retryBudget="0"')) {
            secretaryHardStopUpdates.push({
              lastUserText,
              rejectedDispatchResult: toolOut,
            });
          }
          return buildSseText("已记录后台状态。");
        }
        if (lastUserText.includes("<desk-updates")) {
          if (lastUserText.includes('kind="worker_done"')) {
            secretaryDoneSituations.push(allText);
            return buildSseText("任务已完成并通过验证。");
          }
          const topicMatch = /topicId="([^"]+)"/.exec(lastUserText);
          const workerMatch = /workerSessionId="([^"]+)"/.exec(lastUserText);
          if (
            lastUserText.includes('kind="worker_error"') &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const isOverflow = lastUserText.includes('blocker="context_overflow"');
            const isAlways = lastUserText.includes("TASK_ALWAYS_OVERFLOW");
            return buildSseTools([
              {
                name: "dispatch_worker",
                args: {
                  topicId: topicMatch?.[1] ?? "",
                  workerSessionId: workerMatch?.[1] ?? "",
                  brief: "续跑未完成步骤",
                  prompt: isAlways
                    ? "TASK_ALWAYS_OVERFLOW_RETRY"
                    : isOverflow
                      ? "TASK_OVERFLOW_RECOVER CONTINUE_AFTER_OVERFLOW"
                      : "TASK_BUDGET_CONTINUE_PHASE2",
                },
              },
            ]);
          }
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId: topicMatch?.[1] ?? "",
                workerSessionId: workerMatch?.[1] ?? "",
                brief: "越界重试应被拒绝",
                prompt: "TASK_ALWAYS_OVERFLOW_UNPERMITTED",
              },
            },
          ]);
        }
        const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
        if (lastUserText.includes("START_BUDGET_CONTINUATION")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                brief: "修复 add 与 mul 模块",
                prompt: "TASK_BUDGET_PHASE1",
              },
            },
          ]);
        }
        if (lastUserText.includes("START_OVERFLOW_CONTINUATION")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                brief: "分步写入并验证上下文恢复",
                prompt: "TASK_OVERFLOW_RECOVER",
              },
            },
          ]);
        }
        if (lastUserText.includes("START_HARD_STOP_OVERFLOW")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                brief: "验证二次溢出硬停机",
                prompt: "TASK_ALWAYS_OVERFLOW",
              },
            },
          ]);
        }
        return buildSseText("收到。");
      }

      if (lastUserText.includes("TASK_BUDGET_PHASE1")) {
        if (toolResultCount === 0) {
          budgetRunCount += 1;
          return buildSseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["math.test.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 1) {
          return buildSseTools([
            {
              name: "edit_project_file",
              args: {
                path: "add.mjs",
                oldText: "return a - b;",
                newText: "return a + b;",
              },
            },
          ]);
        }
        return buildSseTools([
          {
            name: "run_project_script",
            args: { command: "node", args: ["math.test.mjs"] },
          },
        ]);
      }

      if (lastUserText.includes("TASK_BUDGET_CONTINUE_PHASE2")) {
        if (toolResultCount === 0) {
          budgetRunCount += 1;
          budgetPhase2InitialWireMessages = msgs;
          return buildSseTools([
            {
              name: "edit_project_file",
              args: {
                path: "mul.mjs",
                oldText: "return a + b;",
                newText: "return a * b;",
              },
            },
          ]);
        }
        if (toolResultCount === 1) {
          return buildSseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["math.test.mjs"] },
            },
          ]);
        }
        return buildSseText("已完成 add.mjs 与 mul.mjs 修复并通过 node math.test.mjs。");
      }

      if (lastUserText.includes("TASK_OVERFLOW_RECOVER")) {
        if (!lastUserText.includes("CONTINUE_AFTER_OVERFLOW")) {
          if (toolResultCount === 0) {
            return buildSseTools([
              {
                name: "write_project_file",
                args: { path: "step1.txt", content: "checkpoint-step-1\n" },
              },
            ]);
          }
          return buildSseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["--version"] },
            },
          ]);
        }
        if (toolResultCount === 0) {
          overflowRecoverRunCount += 1;
          overflowResumedWorkerPrompt = allText;
          overflowResumedWireMessages = msgs;
          return buildSseTools([
            {
              name: "write_project_file",
              args: { path: "step2.txt", content: "checkpoint-step-2\n" },
            },
          ]);
        }
        return buildSseText("已基于压缩锚点续跑完成 step2.txt。");
      }

      return buildSseText("ok");
    };

    const spawnDesk = () => {
      const db = openDatabase(":memory:");
      dbs.push(db);
      let d!: SessionRuntime;
      const driver = createAgentTurnDriver({
        env,
        capabilityRegistry: createTopicCapabilityRegistry(
          (tid) => d.store.getTopicCapabilityPackIds(tid),
          policyView,
        ),
        tools,
      });
      d = createSessionRuntime({
        db,
        driver,
        env,
        globalMemoryDir: null,
        defaultWorkspacesDir: null,
        snapshots: getSnapshotStore(db),
      });
      coordinators.push(d);
      return d;
    };

    await Promise.all([
      (async () => {
        const desk = spawnDesk();
        // 1. DESK_MAX_LLM_TURNS=3 cross-turn continuation
        const topic1 = desk.createTopic({
          title: "跨轮预算续跑验证",
          workspacePath: ws1,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        expect(
          (
            await desk.sendMessage("secretary", {
              submissionId: randomUUID(),
              topicId: topic1.id,
              text: `START_BUDGET_CONTINUATION TOPIC_ID=${topic1.id}`,
            })
          ).status,
        ).toBe(200);

        await waitForDeskPredicate(desk, () => {
          const snap = desk.getDeskSnapshot();
          const worker = snap.topics.find((t) => t.id === topic1.id)?.workers[0];
          return (
            worker?.workerState === "done" &&
            desk.store.getActiveRunId("secretary") === null &&
            secretaryDoneSituations.length >= 1
          );
        });

        expect(budgetRunCount).toBe(2);
        const phase2InitialMsgs = budgetPhase2InitialWireMessages as readonly WireMsg[] | null;
        expect(phase2InitialMsgs).not.toBeNull();
        expect((phase2InitialMsgs ?? []).filter((m) => m.role === "tool")).toHaveLength(3);
        expect(readFileSync(path.join(ws1, "add.mjs"), "utf8")).toContain("a + b");
        expect(readFileSync(path.join(ws1, "mul.mjs"), "utf8")).toContain("a * b");

        const snap1 = desk.getDeskSnapshot();
        const worker1 = snap1.topics.find((t) => t.id === topic1.id)?.workers[0];
        expect(worker1?.lastReceipt?.verification ?? "").toContain(
          "node math.test.mjs: ok (exit 0)",
        );
        const t1Attentions = snap1.attentionItems.filter(
          (a) => a.topicId === topic1.id && a.status === "open",
        );
        expect(t1Attentions.some((a) => a.type === "STALLED_OR_ERROR")).toBe(false);
        expect(t1Attentions.filter((a) => a.type === "READY_FOR_REVIEW")).toHaveLength(1);
        expect(secretaryDoneSituations[0]).toContain('<desk-situation openAttentionCount="0" ');

        const stageLoop1 = desk.getStageLoopView(topic1.id);
        expect(stageLoop1.status).toBe(200);
        if (stageLoop1.status === 200) {
          expect(stageLoop1.data.counts).toMatchObject({
            pendingReview: 1,
            waitingUser: 0,
            done: 1,
          });
          expect(stageLoop1.data.items[0]?.bucket).toBe("done");
        }
      })(),
      (async () => {
        const desk = spawnDesk();
        // 2. HTTP 400 context_overflow compaction + continuation
        const topic2 = desk.createTopic({
          title: "上下文溢出压缩续跑",
          workspacePath: ws2,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        expect(
          (
            await desk.sendMessage("secretary", {
              submissionId: randomUUID(),
              topicId: topic2.id,
              text: `START_OVERFLOW_CONTINUATION TOPIC_ID=${topic2.id}`,
            })
          ).status,
        ).toBe(200);

        await waitForDeskPredicate(desk, () => {
          const snap = desk.getDeskSnapshot();
          const worker = snap.topics.find((t) => t.id === topic2.id)?.workers[0];
          return worker?.workerState === "done" && desk.store.getActiveRunId("secretary") === null;
        });
        expect(overflowRecoverRunCount).toBe(2);
        expect(readFileSync(path.join(ws2, "step1.txt"), "utf8")).toBe("checkpoint-step-1\n");
        expect(readFileSync(path.join(ws2, "step2.txt"), "utf8")).toBe("checkpoint-step-2\n");
        expect(overflowResumedWorkerPrompt).toContain("【工作区进度锚点】");
        expect(overflowResumedWorkerPrompt).toContain("step1.txt");
        expect(/#r_[a-zA-Z0-9]+_1/.test(overflowResumedWorkerPrompt)).toBe(true);
        const resumedOverflowMsgs = overflowResumedWireMessages as readonly WireMsg[] | null;
        expect((resumedOverflowMsgs ?? []).filter((m) => m.role === "tool")).toHaveLength(0);
      })(),
      (async () => {
        const desk = spawnDesk();
        // 3. 2nd consecutive overflow hard-stops in stalled with retryBudget="0"
        const topic3 = desk.createTopic({
          title: "溢出上限硬停机验证",
          workspacePath: ws3,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        expect(
          (
            await desk.sendMessage("secretary", {
              submissionId: randomUUID(),
              topicId: topic3.id,
              text: `START_HARD_STOP_OVERFLOW TOPIC_ID=${topic3.id}`,
            })
          ).status,
        ).toBe(200);

        await waitForDeskPredicate(desk, () => {
          if (secretaryHardStopUpdates.length < 1) return false;
          const snap = desk.getDeskSnapshot();
          const worker = snap.topics.find((t) => t.id === topic3.id)?.workers[0];
          return (
            worker?.workerState === "stalled" && desk.store.getActiveRunId("secretary") === null
          );
        });
        expect(hardStopRunCount).toBe(2);
        expect(secretaryHardStopUpdates[0]?.lastUserText).toContain('retryBudget="0"');
        expect(secretaryHardStopUpdates[0]?.rejectedDispatchResult.accepted).toBe(false);
        const snap3 = desk.getDeskSnapshot();
        expect(
          snap3.attentionItems.filter(
            (a) => a.topicId === topic3.id && a.status === "open" && a.type === "STALLED_OR_ERROR",
          ),
        ).toHaveLength(1);
      })(),
    ]);
    expect(workerPromptHashes.size).toBe(1);
  });
});

describe("SessionTurnEngine steer, human checkpoint, capability hot-toggle, zombie epoch fence & schedule review card", () => {
  const tempDirs: string[] = [];
  const coordinators: SessionRuntime[] = [];
  const dbs: Array<{ close(): void }> = [];
  const origFetch = globalThis.fetch;

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (coordinators.length > 0) coordinators.pop()?.shutdown();
    while (dbs.length > 0) dbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces steer_worker 3-way state rules, soft steer, non-sticky human checkpoint, sibling dispatch, approval note passthrough, hot capability toggles, mid-turn stop_worker zombie fence, and single schedule READY_FOR_REVIEW", async () => {
    for (const toolId of [
      "edit_project_file",
      "grep_project_files",
      "find_project_files",
    ] as const) {
      expect(policyView.workerToolIds).toContain(toolId);
    }
    expect(workerReceiptSchema.safeParse({ status: "done", summary: "ok" }).success).toBe(true);
    expect(
      workerReceiptSchema.safeParse({
        status: "done",
        summary: "ok",
        changedFiles: ["docs/design.md"],
        verification: "check-secrets.mjs ok",
      }).success,
    ).toBe(true);

    const ws = makeTempDir("mgb-kernel-steer-ws-");
    mkdirSync(path.join(ws, "docs"), { recursive: true });
    const designLines = Array.from({ length: 20 }, (_, idx) => {
      const n = String(idx + 1).padStart(3, "0");
      return idx === 9 ? "TARGET_RATE_LIMIT = 100" : `LINE_${n}: architecture note ${idx + 1}`;
    });
    writeFileSync(path.join(ws, "docs", "design.md"), `${designLines.join("\r\n")}\r\n`, "utf8");
    writeFileSync(path.join(ws, "verify-doc.mjs"), 'console.log("DOC_VERIFY_OK");\n', "utf8");

    const host = "kernel-steer-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "kernel-key",
      OPENAI_MODEL: "kernel-model",
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    };

    let workerEnteredResolve!: () => void;
    const workerEntered = new Promise<void>((r) => {
      workerEnteredResolve = r;
    });
    let workerReleaseResolve!: () => void;
    const workerRelease = new Promise<void>((r) => {
      workerReleaseResolve = r;
    });

    let humanEnteredResolve!: () => void;
    const humanEntered = new Promise<void>((r) => {
      humanEnteredResolve = r;
    });
    let humanReleaseResolve!: () => void;
    const humanRelease = new Promise<void>((r) => {
      humanReleaseResolve = r;
    });

    let softBgEnteredResolve!: () => void;
    const softBgEntered = new Promise<void>((r) => {
      softBgEnteredResolve = r;
    });
    let softBgReleaseResolve!: () => void;
    const softBgRelease = new Promise<void>((r) => {
      softBgReleaseResolve = r;
    });

    let fenceStartedResolve!: () => void;
    const fenceStarted = new Promise<void>((r) => {
      fenceStartedResolve = r;
    });

    let topicId = "";
    let manualTopicId = "";
    let targetWorkerId = "";
    let steerSeenInWorkerRun = false;
    let softSteerSeenInRun = false;
    let softSteerAborted = false;
    let scenarioADeskUpdates = "";
    let approvedWorkerPrompt = "";
    let siblingDispatchResult: Record<string, unknown> | null = null;
    const steerToolResults: Array<Record<string, unknown>> = [];
    const dispatchToolResults: Array<Record<string, unknown>> = [];
    const observedWorkerToolNames: Array<{ phase: string; tools: string[] }> = [];
    const observedReadToolProps = new Set<string>();
    let surgicalWriteCalls = 0;

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUserIdx = msgs.findLastIndex(
        (m) => m.role === "user" && !wireText(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? wireText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(wireText).join("\n");
      const toolNames = (body.tools ?? [])
        .map((t) => (t.type === "function" ? t.function?.name : t.name))
        .filter((n): n is string => Boolean(n));
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;

      if (isSecretary) {
        if (lastMsg?.role === "tool") {
          const parsed = JSON.parse(wireText(lastMsg)) as Record<string, unknown>;
          if ("delivered" in parsed || String(parsed.code ?? "").startsWith("worker_")) {
            steerToolResults.push(parsed);
          } else if ("accepted" in parsed) {
            dispatchToolResults.push(parsed);
            if (lastUserText.includes("CASE_SIBLING_DISPATCH")) siblingDispatchResult = parsed;
          }
          return buildSseText(`工具执行结果：${JSON.stringify(parsed)}`);
        }
        if (lastUserText.includes("<desk-updates")) {
          if (lastUserText.includes("docs/design.md")) {
            scenarioADeskUpdates = lastUserText;
          }
          return buildSseText("已收到后台完成回执。");
        }
        if (lastUserText.includes("CASE_STRUCTURED_SURGICAL")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                brief: "精准修改限流阈值",
                prompt: "WORKER_SURGICAL_DOC",
                requiresApproval: false,
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_DISPATCH_STEER_TARGET")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                workerSessionId: targetWorkerId,
                brief: "可纠偏后台任务",
                prompt: "WORKER_PHASE_STEER_TARGET",
                requiresApproval: false,
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_STEER_RUNNING")) {
          return buildSseTools([
            {
              name: "steer_worker",
              args: {
                workerSessionId: targetWorkerId,
                instruction: "STEER_NOTE: 请补充 SLA 指标",
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_STEER_IDLE")) {
          return buildSseTools([
            {
              name: "steer_worker",
              args: {
                workerSessionId: targetWorkerId,
                instruction: "should reject idle worker",
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_STEER_HUMAN_ACTIVE")) {
          return buildSseTools([
            {
              name: "steer_worker",
              args: {
                workerSessionId: targetWorkerId,
                instruction: "should reject human-driven worker",
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_SIBLING_DISPATCH")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                brief: "新建兄弟任务",
                prompt: "WORKER_SIBLING_OK",
                requiresApproval: false,
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_MANUAL_APPROVE_NOTE")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId: manualTopicId,
                brief: "发布检查清单",
                prompt: "WORKER_APPROVED_TASK",
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_SOFT_STEER_BG")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                brief: "软纠偏后台任务",
                prompt: "WORKER_SOFT_STEER_BG",
                requiresApproval: false,
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_DISPATCH_OMIT_APPROVAL")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                workerSessionId: targetWorkerId,
                brief: "验证动态开关派发",
                prompt: "WORKER_PHASE_CAP_CHECK",
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_DISPATCH_WEB_CHECK")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                workerSessionId: targetWorkerId,
                brief: "验证网络能力包热生效",
                prompt: "WORKER_PHASE_WEB_CHECK",
              },
            },
          ]);
        }
        if (lastUserText.includes("CASE_DISPATCH_ZOMBIE_FENCE")) {
          return buildSseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId,
                workerSessionId: targetWorkerId,
                brief: "验证中场叫停围栏拒杀",
                prompt: "WORKER_PHASE_ZOMBIE_FENCE",
              },
            },
          ]);
        }
        return buildSseText("收到。");
      }

      // Worker requests
      if (lastUserText.includes("WORKER_SURGICAL_DOC")) {
        const readDef = (body.tools ?? []).find(
          (t) => (t.type === "function" ? t.function?.name : t.name) === "read_project_file",
        );
        for (const k of Object.keys(readDef?.function?.parameters?.properties ?? {})) {
          observedReadToolProps.add(k);
        }
        observedWorkerToolNames.push({ phase: "surgical", tools: toolNames });
        if (toolResultCount === 0) {
          return buildSseTools([
            { name: "find_project_files", args: { pattern: "design.md" } },
            {
              name: "grep_project_files",
              args: { pattern: "TARGET_RATE_LIMIT" },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return buildSseTools([
            {
              name: "read_project_file",
              args: { path: "docs/design.md", offset: 8, limit: 5 },
            },
          ]);
        }
        if (toolResultCount === 3) {
          return buildSseTools([
            {
              name: "edit_project_file",
              args: {
                path: "docs/design.md",
                oldText: "TARGET_RATE_LIMIT = 100",
                newText: "TARGET_RATE_LIMIT = 250",
              },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["verify-doc.mjs"] },
            },
          ]);
        }
        return buildSseText("已完成限流阈值精确修改并核验通过。");
      }

      if (lastUserText.includes("WORKER_APPROVED_TASK")) {
        approvedWorkerPrompt = allText;
        return buildSseText("已按审批附加批注执行完毕。");
      }

      const currentTurnText = `${lastUserText}\n${currentTurnMsgs.map(wireText).join("\n")}`;
      if (currentTurnText.includes("WORKER_SOFT_STEER_BG")) {
        if (toolResultCount === 0) {
          init?.signal?.addEventListener("abort", () => {
            softSteerAborted = true;
          });
          softBgEnteredResolve();
          await softBgRelease;
          return buildSseTools([
            {
              name: "write_project_file",
              args: { path: "notes/soft-steered.md", content: "ok\n" },
            },
          ]);
        }
        if (currentTurnText.includes("中途提醒：顺带核对P99预算")) {
          softSteerSeenInRun = true;
        }
        return buildSseText("软纠偏后台任务完成。");
      }

      if (lastUserText.includes("WORKER_PHASE_ZOMBIE_FENCE")) {
        if (toolResultCount === 0) {
          return buildSseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["__wait_for_fence_stop__"] },
            },
            {
              name: "write_project_file",
              args: {
                path: "notes/zombie-after-stop.md",
                content: "ZOMBIE_WRITE_MUST_BE_BLOCKED",
              },
            },
          ]);
        }
        return buildSseText("不应到达第二轮");
      }

      if (lastUserText.includes("WORKER_PHASE_WEB_CHECK")) {
        observedWorkerToolNames.push({ phase: "web_check", tools: toolNames });
        return buildSseText("已核对网络能力包工具列表。");
      }

      if (lastUserText.includes("WORKER_PHASE_CAP_CHECK")) {
        observedWorkerToolNames.push({ phase: "cap_check", tools: toolNames });
        return buildSseText("已核对精简能力包工具列表。");
      }

      if (lastUserText.includes("HUMAN_FG_TASK")) {
        if (toolResultCount === 0) {
          humanEnteredResolve();
          await humanRelease;
          return buildSseTools([
            {
              name: "write_project_file",
              args: {
                path: "notes/human-fg.md",
                content: "# Human Foreground Edit\ncreated via unified pipeline\n",
              },
            },
          ]);
        }
        return buildSseText("已完成前台消息任务并写入 notes/human-fg.md。");
      }

      if (currentTurnText.includes("WORKER_PHASE_STEER_TARGET")) {
        if (toolResultCount === 0) {
          workerEnteredResolve();
          await workerRelease;
          return buildSseTools([
            {
              name: "write_project_file",
              args: {
                path: "notes/steered.md",
                content: "# Steered Output\nSLA target included\n",
              },
            },
          ]);
        }
        if (currentTurnText.includes("STEER_NOTE: 请补充 SLA 指标")) {
          steerSeenInWorkerRun = true;
        }
        return buildSseText("已吸收中场纠偏指令并完成输出。");
      }

      return buildSseText("Worker OK");
    };

    const db = openDatabase(":memory:");
    dbs.push(db);
    let desk!: SessionRuntime;
    const tappedTools = tools.map((tool) => {
      if (tool.descriptor.id === "write_project_file") {
        return {
          ...tool,
          execute: (ctx: ToolContext, rawArgs: unknown) => {
            const parsed = rawArgs as { path?: string };
            if (parsed?.path === "docs/design.md") surgicalWriteCalls += 1;
            return tool.execute(ctx, rawArgs);
          },
        };
      }
      if (tool.descriptor.id === "run_project_script") {
        return {
          ...tool,
          execute: (ctx: ToolContext, rawArgs: unknown) =>
            tool.execute(
              {
                ...ctx,
                runTappedProjectScript: async (inp, live) => {
                  if (inp.args?.[0] === "__wait_for_fence_stop__") {
                    const wp = ctx.executionRootDir ?? ctx.workspacePath ?? null;
                    if (isBoundWorkspaceDir(wp)) {
                      writeWorkspaceFile(wp, "notes/fence-started.txt", "1");
                    }
                    fenceStartedResolve();
                    await new Promise<void>((resolve) => {
                      if (ctx.signal?.aborted) {
                        resolve();
                        return;
                      }
                      ctx.signal?.addEventListener("abort", () => resolve(), {
                        once: true,
                      });
                    });
                    return { ok: false, code: "aborted", stdout: "", stderr: "aborted" };
                  }
                  return live();
                },
              },
              rawArgs,
            ),
        };
      }
      return tool;
    });
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => desk.store.getTopicCapabilityPackIds(tid),
        policyView,
      ),
      tools: tappedTools,
    });
    desk = createSessionRuntime({
      db,
      driver,
      env,
      globalMemoryDir: null,
      defaultWorkspacesDir: null,
      snapshots: getSnapshotStore(db),
    });
    coordinators.push(desk);

    // Default autoDispatch=true
    const createdTopic = desk.createTopic({
      title: "Kernel Steer & Handoff",
      workspacePath: ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    expect(createdTopic.autoDispatch).toBe(true);
    topicId = createdTopic.id;

    const manualTopic = desk.createTopic({
      title: "审批受控项目",
      workspacePath: ws,
      autoDispatch: false,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    manualTopicId = manualTopic.id;

    // Scenario A (#21): surgical find/grep/read(offset,limit)/edit preserving CRLF + structured receipt into <desk-updates>
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_STRUCTURED_SURGICAL",
    });
    await waitForDeskPredicate(
      desk,
      () => scenarioADeskUpdates.length > 0 && desk.store.getActiveRunId("secretary") === null,
    );
    const surgicalTools = observedWorkerToolNames.find((x) => x.phase === "surgical")?.tools ?? [];
    expect(surgicalTools).toEqual(
      expect.arrayContaining(["edit_project_file", "grep_project_files", "find_project_files"]),
    );
    expect(observedReadToolProps.has("offset")).toBe(true);
    expect(observedReadToolProps.has("limit")).toBe(true);
    expect(surgicalWriteCalls).toBe(0);
    const editedDoc = readFileSync(path.join(ws, "docs", "design.md"), "utf8");
    expect(editedDoc).toContain("TARGET_RATE_LIMIT = 250");
    expect(editedDoc).toContain("LINE_001: architecture note 1");
    expect(editedDoc).toContain("\r\n");
    const workerAfterA = desk.getDeskSnapshot().topics.find((t) => t.id === topicId)?.workers[0];
    expect(workerAfterA?.lastReceipt?.changedFiles).toContain("docs/design.md");
    expect((workerAfterA?.lastReceipt?.verification ?? "").length).toBeGreaterThan(0);
    expect(scenarioADeskUpdates).toContain("docs/design.md");
    targetWorkerId = workerAfterA?.id ?? "";
    expect(targetWorkerId.length).toBeGreaterThan(0);

    // Scenario B1 (#21): autoDispatch:false requires approval + Edit-and-Approve note preserved in dispatched worker prompt
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_MANUAL_APPROVE_NOTE",
    });
    await waitForDeskPredicate(
      desk,
      () =>
        dispatchToolResults.some((r) => r.code === "approval_required") &&
        desk.store.getActiveRunId("secretary") === null,
    );
    const approvalCard = desk
      .getDeskSnapshot()
      .attentionItems.find(
        (i) => i.topicId === manualTopicId && i.type === "APPROVAL_DISPATCH" && i.status === "open",
      );
    expect(approvalCard).toBeDefined();
    const approveRes = desk.resolveAttentionItem({
      attentionId: approvalCard?.id ?? "",
      decision: "approve",
      note: "必须附带回滚步骤与P99压测指标",
    });
    expect(approveRes.status).toBe(200);
    await waitForDeskPredicate(desk, () => approvedWorkerPrompt.length > 0);
    expect(approvedWorkerPrompt).toContain("必须附带回滚步骤与P99压测指标");
    await waitForDeskPredicate(
      desk,
      () =>
        desk
          .getDeskSnapshot()
          .topics.find((t) => t.id === manualTopicId)
          ?.workers.every((w) => w.workerState === "done") ?? false,
    );

    // a1) Secretary steer_worker redirects running Worker mid-flight without aborting
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_STEER_TARGET",
    });
    await workerEntered;
    await waitForDeskPredicate(desk, () => desk.store.getActiveRunId("secretary") === null);

    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_STEER_RUNNING",
    });
    await waitForDeskPredicate(
      desk,
      () => steerToolResults.length >= 1 && desk.store.getActiveRunId("secretary") === null,
    );
    expect(steerToolResults[0]).toMatchObject({
      ok: true,
      accepted: true,
      delivered: "steered",
      workerState: "running",
    });

    workerReleaseResolve();
    await waitForDeskPredicate(
      desk,
      () =>
        desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
        desk.store.getActiveRunId("secretary") === null,
    );
    expect(steerSeenInWorkerRun).toBe(true);

    // a2) Secretary steer_worker rejects idle/done Worker with worker_not_running
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_STEER_IDLE",
    });
    await waitForDeskPredicate(
      desk,
      () => steerToolResults.length >= 2 && desk.store.getActiveRunId("secretary") === null,
    );
    expect(steerToolResults[1]).toMatchObject({
      ok: false,
      code: "worker_not_running",
    });

    // Scenario B2 (#21): Soft Steer (mode: "steer") keeps workerState="running" without aborting
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_SOFT_STEER_BG",
    });
    await softBgEntered;
    const runningBg = desk
      .getDeskSnapshot()
      .topics.find((t) => t.id === topicId)
      ?.workers.find((w) => w.workerState === "running");
    expect(runningBg).toBeDefined();
    const softSteerRes = await desk.sendMessage(runningBg?.id ?? "", {
      submissionId: randomUUID(),
      text: "中途提醒：顺带核对P99预算",
      mode: "steer",
    });
    expect(softSteerRes.status).toBe(200);
    if (softSteerRes.status === 200) {
      expect(softSteerRes.data.workerSession?.workerState).toBe("running");
    }
    softBgReleaseResolve();
    await waitForDeskPredicate(
      desk,
      () =>
        desk.store.getWorkerSession(runningBg?.id ?? "")?.workerState === "done" &&
        desk.store.getActiveRunId("secretary") === null,
    );
    expect(softSteerAborted).toBe(false);
    expect(softSteerSeenInRun).toBe(true);

    // b) Human foreground turn rejects secretary steer_worker with worker_human_busy, creates Checkpoint, and settles to done
    const cpsBefore = desk.listCheckpoints(topicId);
    const cpsBeforeCount = cpsBefore.status === 200 ? cpsBefore.data.checkpoints.length : 0;

    expect(
      (
        await desk.sendMessage(targetWorkerId, {
          submissionId: randomUUID(),
          text: "HUMAN_FG_TASK",
        })
      ).status,
    ).toBe(200);
    await humanEntered;

    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_STEER_HUMAN_ACTIVE",
    });
    await waitForDeskPredicate(
      desk,
      () => steerToolResults.length >= 3 && desk.store.getActiveRunId("secretary") === null,
    );
    expect(steerToolResults[2]).toMatchObject({
      ok: false,
      code: "worker_human_busy",
    });

    // Sibling dispatch (#21 B3): while targetWorkerId is busy with human turn, Secretary can dispatch a brand-new sibling worker!
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_SIBLING_DISPATCH",
    });
    await waitForDeskPredicate(
      desk,
      () => siblingDispatchResult !== null && desk.store.getActiveRunId("secretary") === null,
    );
    const capturedSiblingDispatch = siblingDispatchResult as Record<string, unknown> | null;
    expect(capturedSiblingDispatch?.accepted).toBe(true);
    expect(capturedSiblingDispatch?.workerSessionId).not.toBe(targetWorkerId);

    humanReleaseResolve();
    await waitForDeskPredicate(
      desk,
      () =>
        desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
        desk.store.getWorkerSession(String(capturedSiblingDispatch?.workerSessionId ?? ""))
          ?.workerState === "done" &&
        desk.store.getActiveRunId("secretary") === null,
    );

    const cpsAfter = desk.listCheckpoints(topicId);
    expect(cpsAfter.status).toBe(200);
    if (cpsAfter.status === 200) {
      expect(cpsAfter.data.checkpoints.length).toBeGreaterThanOrEqual(cpsBeforeCount + 1);
      expect(cpsAfter.data.checkpoints[0]?.files.some((f) => f.path === "notes/human-fg.md")).toBe(
        true,
      );
    }

    // d) Hot-toggle autoDispatch & capabilityPackIds
    const patchManual = desk.updateTopic({
      topicId,
      patch: {
        autoDispatch: false,
        capabilityPackIds: ["project_fs"],
      },
    });
    expect(patchManual.status).toBe(200);
    if (patchManual.status === 200) {
      expect(patchManual.data.autoDispatch).toBe(false);
      expect(patchManual.data.capabilityPackIds).toEqual(["project_fs"]);
    }

    const prevDispatchLen = dispatchToolResults.length;
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_OMIT_APPROVAL",
    });
    await waitForDeskPredicate(
      desk,
      () =>
        dispatchToolResults.length > prevDispatchLen &&
        desk.store.getActiveRunId("secretary") === null,
    );
    const manualOut = dispatchToolResults.at(-1);
    expect(manualOut).toMatchObject({
      accepted: false,
      code: "approval_required",
    });
    expect(
      desk.resolveAttentionItem({
        attentionId: String(manualOut?.attentionItemId ?? ""),
        decision: "cancel",
      }).status,
    ).toBe(200);

    const patchAuto = desk.updateTopic({
      topicId,
      patch: { autoDispatch: true },
    });
    expect(patchAuto.status).toBe(200);
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_OMIT_APPROVAL",
    });
    await waitForDeskPredicate(
      desk,
      () =>
        observedWorkerToolNames.some((e) => e.phase === "cap_check") &&
        desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
        desk.store.getActiveRunId("secretary") === null,
    );
    const capCheckTools = observedWorkerToolNames.find((e) => e.phase === "cap_check")?.tools ?? [];
    expect(capCheckTools).not.toContain("web_search");
    expect(capCheckTools).not.toContain("memory_search");

    const patchWeb = desk.updateTopic({
      topicId,
      patch: {
        capabilityPackIds: ["project_fs", "project_exec", "web_search_fetch"],
      },
    });
    expect(patchWeb.status).toBe(200);
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_WEB_CHECK",
    });
    await waitForDeskPredicate(
      desk,
      () =>
        observedWorkerToolNames.some((e) => e.phase === "web_check") &&
        desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
        desk.store.getActiveRunId("secretary") === null,
    );
    const webCheckTools = observedWorkerToolNames.find((e) => e.phase === "web_check")?.tools ?? [];
    expect(webCheckTools).toContain("web_search");

    // d2) Mid-turn stop_worker bumps epoch and prevents queued write_project_file from touching disk
    await desk.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_ZOMBIE_FENCE",
    });
    await fenceStarted;
    expect(existsSync(path.join(ws, "notes", "fence-started.txt"))).toBe(true);

    const stopMid = desk.stopWorker({ workerId: targetWorkerId });
    expect(stopMid.status).toBe(200);
    if (stopMid.status === 200) {
      expect(stopMid.workerSession.workerState).toBe("paused");
    }
    await waitForDeskPredicate(desk, () => desk.store.getActiveRunId(targetWorkerId) === null);
    expect(existsSync(path.join(ws, "notes", "zombie-after-stop.md"))).toBe(false);
  });
});

describe("SessionTurnEngine secretary schedule fence, TaskWatchdog & turn trace recording", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("enforces manage_schedule through the secretary epoch fence: rejects malformed cadence, rolls back notifications and rejects stale writes", async () => {
    const db = openDatabase(":memory:");
    const schedules = getScheduleStore(db);
    const fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      schedules,
    });
    cleanups.push(() => fx.close());

    const { store, ctx, events } = fx;
    store.ensureSecretarySession();
    const { id: topicId } = ctx.createTopic({ title: "schedule" });
    const turnFence = store.mailbox.bumpAndMintFence("secretary");
    const roles = ctx.createRoles({
      isClosed: ctx.isClosed,
      isTurnLive: (f, sig) => !sig?.aborted && store.mailbox.isFenceCurrent(f),
      drainMailbox: ctx.drainMailbox,
      spawnDelegatedTurn: ctx.spawnDelegatedTurn,
      runGuarded: ctx.runGuarded,
      emitUpdate: ctx.emitUpdate,
      emitStreamEvent: ctx.emitStreamEvent,
    });
    const prepared = roles.secretary.prepareTurnInput({
      threadId: "secretary",
      roleKind: sealRoleKind("secretary"),
      runId: "test",
      epoch: turnFence.expectedEpoch,
      fence: turnFence,
      ownerKind: "human",
      inputText: "",
      inputMessageId: null,
      preferredTopicId: topicId,
    });
    const toolHandlers = prepared.toolSpec.toolHandlers;

    const create = {
      action: "create" as const,
      topicId,
      kind: "recurring" as const,
      cronExpr: "every:1h",
      taskPrompt: "inspect",
    };
    const run = async (args: unknown) =>
      (await manageScheduleTool.execute({ toolHandlers }, args)).details;
    const before = events.cursor();
    expect(await run({ ...create, cronExpr: "nonsense" })).toMatchObject({
      ok: false,
      code: "invalid_schedule_cadence",
    });
    expect(() =>
      store.transaction(() => {
        expect(schedules.change(ctx, create).status).toBe(201);
        expect(events.cursor()).toBe(before);
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(schedules.list()).toHaveLength(0);
    expect(events.cursor()).toBe(before);
    expect(await run(create)).toMatchObject({
      ok: true,
      schedule: { topicId, status: "active" },
    });
    expect(events.cursor()).toBe(before + 1);
    const [schedule] = schedules.list();
    if (!schedule) throw new Error("missing schedule");
    store.mailbox.bumpThreadEpoch("secretary");
    expect(await run({ action: "delete", scheduleId: schedule.id })).toEqual({
      ok: false,
      code: "stale_epoch",
    });
    expect(schedules.list()).toEqual([schedule]);
    expect(events.cursor()).toBe(before + 1);
  });

  it("recovers expired orphan running threads via TaskWatchdog without touching live-handle or human-owned runs and delivers undelivered completions", () => {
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

    expect(fx.store.getWorkerSession(liveWorker.id)?.workerState).toBe("running");
    expect(fx.store.getWorkerSession(humanWorker.id)?.workerState).toBe("running");

    expect(
      fx.store.mailbox.getParentNoticeMeta("secretary", `worker:${undeliveredWorker.id}`),
    ).not.toBeNull();
    expect(fx.store.tasks.listUndeliveredCompleted()).toEqual([]);

    expect(watchdog.tick(nowMs + 1_000)).toEqual({
      recoveredUndelivered: 0,
      recoveredStalled: 0,
    });
  });

  it("records live turn bundles into recent/, redacts OPENAI_API_KEY / ACCESS_TOKEN / Bearer / sk- secrets on disk, replays deterministically, and classifies watchdog failures into incidents/", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-trace-rec-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const wsDir = path.join(tmpDir, "workspace");
    const replayWsDir = path.join(tmpDir, "workspace-replay");
    const traceDir = path.join(tmpDir, "desk.sqlite.traces");
    const replayTraceDir = path.join(tmpDir, "replay.traces");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(path.join(wsDir, "hello.txt"), "hello world\n", "utf8");

    const secretToken = "trace-case-secret-token-987654";
    const secretKey = "fixture-key-secret-9999";
    const env: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: secretKey,
      ACCESS_TOKEN: secretToken,
      DESK_TRACE_DIR: traceDir,
      DESK_WORKER_IDLE_MS: "5000",
    };

    const recordedSystemPrompt = "STATIC_WORKER_SYSTEM_PROMPT_V1";
    const expectedPromptHash = createHash("sha256").update(recordedSystemPrompt).digest("hex");

    let hangEnteredResolve!: () => void;
    const hangEntered = new Promise<void>((r) => {
      hangEnteredResolve = r;
    });

    const recordDriver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 1,
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req) => {
        if (req.promptSpec.inputText === "TRIGGER_WATCHDOG_INCIDENT") {
          hangEnteredResolve();
          await new Promise<void>((resolve) => {
            if (req.signal.aborted) {
              resolve();
              return;
            }
            req.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          return {
            ...makeCompletedTurnResult(""),
            status: "aborted",
            stopReason: "aborted",
            errorMessage: "idle model timeout",
          };
        }
        const targetRoot = req.toolSpec.plane === "data" ? req.toolSpec.executionRootDir : null;
        if (targetRoot) {
          writeWorkspaceFile(targetRoot, "hello.txt", "updated via trace\n");
        }
        req.traceCollector?.recordLlmFrame({
          turnIndex: 1,
          systemPromptHash: expectedPromptHash,
          historyStats: {
            historyTotal: 0,
            historyIncluded: 0,
            historyOmitted: 0,
          },
          stopReason: "toolUse",
          textChunks: [],
          toolCalls: [
            {
              id: "call_w_1",
              name: "write_project_file",
              rawArguments: JSON.stringify({
                path: "hello.txt",
                content: "updated via trace\n",
              }),
            },
          ],
          errorMessage: null,
          elapsedMs: 5,
        });
        req.traceCollector?.recordLlmFrame({
          turnIndex: 2,
          systemPromptHash: expectedPromptHash,
          historyStats: {
            historyTotal: 0,
            historyIncluded: 0,
            historyOmitted: 0,
          },
          stopReason: "stop",
          textChunks: [
            `Updated hello.txt cleanly (debug: ${secretKey}, ${secretToken}, Bearer tok_secret_12345678, sk-liveSecretKey123456).`,
          ],
          toolCalls: [],
          errorMessage: null,
          elapsedMs: 4,
        });
        return makeCompletedTurnResult(
          `Updated hello.txt cleanly (${secretKey}, ${secretToken}).`,
          { changedFiles: ["hello.txt"] },
        );
      },
    };

    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    let engineRef: ReturnType<typeof createSessionTurnEngine> | null = null;
    const fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: false,
      snapshots: getSnapshotStore(db),
      traceDir,
      env,
      driver: recordDriver,
      onDrainMailbox: (tid) => engineRef?.drainMailbox(tid),
    });
    cleanups.push(() => fx.close());
    expect(fx.ctx.env).not.toHaveProperty("OPENAI_API_KEY");
    expect(fx.ctx.traces).not.toHaveProperty("env");
    engineRef = createSessionTurnEngine(fx.ctx);

    fx.store.ensureSecretarySession();
    const topic = fx.ctx.createTopic({
      title: "Trace Replay Test",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      memoryDoc: "",
      workspacePath: wsDir,
    });
    const worker = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "TraceWorker",
    });

    const sendRes = await engineRef.sendMessage(worker.id, {
      submissionId: "trace-sub-1",
      text: "Update hello.txt",
    });
    expect(sendRes.status).toBe(200);

    while (fx.store.getActiveRunId(worker.id)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const recentDir = path.join(traceDir, "recent");
    expect(existsSync(recentDir)).toBe(true);
    const files = readdirSync(recentDir).filter((f) => f.endsWith(".trace.json"));
    expect(files).toHaveLength(1);
    const tracePath = path.join(recentDir, files[0] ?? "");
    const rawJson = readFileSync(tracePath, "utf8");

    expect(rawJson.includes(secretKey)).toBe(false);
    expect(rawJson.includes(secretToken)).toBe(false);
    expect(rawJson.includes("tok_secret_12345678")).toBe(false);
    expect(rawJson.includes("sk-liveSecretKey123456")).toBe(false);
    expect(rawJson).toContain("[REDACTED]");

    const bundle = JSON.parse(rawJson) as TurnTraceBundle;
    expect(bundle.meta.traceVersion).toBe(1);
    expect(bundle.recordedOutcome.status).toBe("done");
    expect(bundle.llmFrames.length).toBeGreaterThanOrEqual(2);
    expect(bundle.recordedOutcome.changedFiles).toEqual(["hello.txt"]);

    mkdirSync(replayWsDir, { recursive: true });
    for (const [rel, entry] of Object.entries(bundle.seedState.baselineManifest ?? {})) {
      const blobPath = bundle.seedState.sourceBlobsDir
        ? path.join(bundle.seedState.sourceBlobsDir, entry.sha256)
        : "";
      if (blobPath && existsSync(blobPath)) {
        writeFileSync(path.join(replayWsDir, rel), readFileSync(blobPath));
      }
    }

    const replayDriver: AgentTurnDriver = {
      getPaidLlmCallCount: () => bundle.llmFrames.length,
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req) => {
        const changed: string[] = [];
        const root = req.toolSpec.plane === "data" ? req.toolSpec.executionRootDir : null;
        for (const frame of bundle.llmFrames) {
          req.traceCollector?.recordLlmFrame(frame);
          for (const tc of frame.toolCalls) {
            if (tc.name === "write_project_file" && root) {
              const parsed = JSON.parse(tc.rawArguments) as {
                path: string;
                content: string;
              };
              const wRes = writeWorkspaceFile(root, parsed.path, parsed.content);
              if (wRes.ok) changed.push(wRes.path);
            }
          }
        }
        const lastText = bundle.llmFrames.at(-1)?.textChunks.join("") ?? "done";
        return makeCompletedTurnResult(lastText, { changedFiles: changed });
      },
    };

    const replayDb = openDatabase(":memory:");
    cleanups.push(() => replayDb.close());
    let replayEngine: ReturnType<typeof createSessionTurnEngine> | null = null;
    const replayFx = createNarrowRuntimeContextFixture({
      db: replayDb,
      ownsDb: false,
      snapshots: getSnapshotStore(replayDb),
      traceDir: replayTraceDir,
      env: { DESK_TRACE_DIR: replayTraceDir },
      driver: replayDriver,
      onDrainMailbox: (tid) => replayEngine?.drainMailbox(tid),
    });
    cleanups.push(() => replayFx.close());
    replayEngine = createSessionTurnEngine(replayFx.ctx);

    replayFx.store.ensureSecretarySession();
    const replayTopic = replayFx.ctx.createTopic({
      title: bundle.seedState.topic?.title ?? "Replay",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      memoryDoc: "",
      workspacePath: replayWsDir,
    });
    const replayWorker = replayFx.store.createWorkerSession({
      topicId: replayTopic.id,
      name: bundle.seedState.thread?.name ?? "ReplayWorker",
    });
    await replayEngine.sendMessage(replayWorker.id, {
      submissionId: "replay-sub-1",
      text: bundle.meta.inputText,
    });
    while (replayFx.store.getActiveRunId(replayWorker.id)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const replayedFiles = readdirSync(path.join(replayTraceDir, "recent")).filter((f) =>
      f.endsWith(".trace.json"),
    );
    expect(replayedFiles).toHaveLength(1);
    const replayedBundle = JSON.parse(
      readFileSync(path.join(replayTraceDir, "recent", replayedFiles[0] ?? ""), "utf8"),
    ) as TurnTraceBundle;
    expect(replayedBundle.recordedOutcome.status).toBe(bundle.recordedOutcome.status);
    expect(replayedBundle.llmFrames[0]?.systemPromptHash).toBe(
      bundle.llmFrames[0]?.systemPromptHash,
    );
    expect(replayedBundle.recordedOutcome.changedFiles).toEqual(["hello.txt"]);
    expect(readFileSync(path.join(replayWsDir, "hello.txt"), "utf8")).toBe("updated via trace\n");

    // Watchdog failure classification into incidents/ (watchdog_idle_model -> stalled) via public SessionTurnEngine
    const clock = createDeterministicVirtualClock();
    clock.install();
    cleanups.push(() => clock.uninstall());

    expect(
      (
        await engineRef.sendMessage(worker.id, {
          submissionId: "trace-sub-watchdog",
          text: "TRIGGER_WATCHDOG_INCIDENT",
        })
      ).status,
    ).toBe(200);
    await hangEntered;
    await flushTurnLoop();
    clock.advanceByMs(6_000);
    await flushTurnLoop(10);

    const incidentFiles = readdirSync(path.join(traceDir, "incidents")).filter((f) =>
      f.endsWith(".trace.json"),
    );
    expect(incidentFiles).toHaveLength(1);
    const incidentBundle = JSON.parse(
      readFileSync(path.join(traceDir, "incidents", incidentFiles[0] ?? ""), "utf8"),
    ) as TurnTraceBundle;
    expect(incidentBundle.recordedOutcome.status).toBe("stalled");
    expect(incidentBundle.recordedOutcome.livenessReason).toBe("watchdog_idle_model");
  });
});
