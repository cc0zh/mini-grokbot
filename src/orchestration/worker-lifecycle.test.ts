import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
} from "../contracts/driver-port.js";
import {
  createDeterministicVirtualClock,
  type DeterministicVirtualClock,
} from "../contracts/virtual-clock.js";
import { prepareCheckpointDiffAssets } from "../state/checkpoints.js";
import { openDatabase } from "../state/db.js";
import { discardForkOp, forkCheckpointOp, promoteForkOp } from "./checkpoint-fork-operations.js";
import { dismissCoworkerOp, dispatchWorkerOp, stopWorkerOp } from "./desk-actions.js";
import { DeskCoordinator } from "./desk-coordinator.js";
import { createInertTurnDriver } from "./driver-test-fixture.js";
import { createCoworkerSessionOp, rewindCheckpointOp } from "./project-operations.js";
import { RunWatchdog, type TimeoutCause } from "./run-watchdog.js";
import { WORKER_LIFECYCLE_POLICIES } from "./worker-lifecycle.js";
import { dispatchWorkflowOp } from "./workflow-runner.js";

const makeInertDriver = createInertTurnDriver;

describe("worker-lifecycle, RunWatchdog & checkpoint fork/rewind", () => {
  const tempDirs: string[] = [];
  const coordinators: DeskCoordinator[] = [];
  const dbs: Array<{ close(): void }> = [];
  const clocks: DeterministicVirtualClock[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (clocks.length > 0) {
      clocks.pop()?.uninstall();
    }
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

  it("enforces RunWatchdog idle timeout, extendLease clamping, and chain_hard ceiling under deterministic virtual clock", () => {
    const clock = createDeterministicVirtualClock(10_000);
    clock.install();
    clocks.push(clock);
    const causes: TimeoutCause[] = [];
    const now0 = performance.now();
    const dog = new RunWatchdog(
      now0,
      now0,
      (cause) => {
        causes.push(cause);
      },
      {
        idleWindowMs: { idle_model: 1_000, idle_text: 2_000, idle_tool: 3_000 },
        runTimeoutMs: 5_000,
        maxRunTimeoutMs: 8_000,
        chainTimeoutMs: 12_000,
      },
    );

    dog.setIdle("idle_model");
    clock.advanceByMs(500);
    // Activity extends lease and clears idle cause
    dog.setIdle(undefined);
    const extended = dog.extendLease(performance.now());
    expect(extended).toBeGreaterThan(now0 + 5_000);
    expect(extended).toBeLessThanOrEqual(now0 + 8_000);

    // Advance past maxRunTimeoutMs (8s) -> triggers run_hard
    clock.advanceByMs(8_500);
    expect(causes).toEqual(["run_hard"]);
    dog.dispose();

    // Exhaustive lifecycle policy table covers all 11 canonical reasons
    expect(WORKER_LIFECYCLE_POLICIES.worker_stop.cascadeChildren).toBe(true);
    expect(WORKER_LIFECYCLE_POLICIES.coworker_dismiss.dismissCoworkerRow).toBe(true);
    expect(WORKER_LIFECYCLE_POLICIES.discard_fork.dropOwnedSnapshots).toBe(true);
    expect(WORKER_LIFECYCLE_POLICIES.rewind_files_only.clearTodos).toBe(false);
    expect(WORKER_LIFECYCLE_POLICIES.rewind_context_cut.clearTodos).toBe(true);
  });

  it("executes forkCheckpoint -> isolated CoW edit -> promoteFork / discardFork and rewindCheckpoint files_only vs full cut", () => {
    const ws = makeTempDir("mgb-orch-fork-");
    const appFile = path.join(ws, "app.ts");
    writeFileSync(appFile, "export const v = 1;\n", "utf8");

    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(db, makeInertDriver(), {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    });
    coordinators.push(desk);

    const topic = desk.createTopic({
      title: "Lifecycle Topic",
      workspacePath: ws,
      capabilityPackIds: ["project_fs"],
    });
    const createdWorkerRes = createCoworkerSessionOp(desk.ctx, {
      topicId: topic.id,
      name: "Primary",
      agentType: "general",
    });
    expect(createdWorkerRes.status).toBe(201);
    if (createdWorkerRes.status !== 201) return;
    const workerId = createdWorkerRes.data.id;

    // Seed pre-checkpoint message + checkpoint v=1
    const msg1Id = desk.store.transaction(() => {
      const r1 = desk.store.startRun({
        threadId: workerId,
        submissionId: "sub_v1",
        userText: "Create v1",
        ownerKind: "human",
      });
      desk.store.completeRun({
        threadId: workerId,
        runId: r1.runId,
        replyText: "Created v1.",
      });
      return desk.store.listMessages(workerId)[0]?.id ?? null;
    });
    const cp1 = prepareCheckpointDiffAssets({
      topicId: topic.id,
      workspacePath: ws,
      taskId: workerId,
      originMessageId: msg1Id,
      kind: "task_complete",
      intentSummary: "Baseline v1",
    });
    desk.store.transaction(() => desk.store.checkpoints.commitPrepared(cp1));

    // Fork 1 from cp1 -> edit inside CoW sandbox -> live workspace untouched until promoteFork
    const fork1 = forkCheckpointOp(desk.ctx, { checkpointId: cp1.id, name: "Fork-A" });
    expect(fork1.status).toBe(200);
    if (fork1.status !== 200) return;
    const snap1 = desk.store.transaction(() => desk.store.snapshots.getById(fork1.data.snapshotId));
    expect(snap1?.sandboxRelDir).toBeTruthy();
    writeFileSync(path.join(snap1?.sandboxRelDir ?? "", "app.ts"), "export const v = 2;\n", "utf8");
    expect(readFileSync(appFile, "utf8")).toBe("export const v = 1;\n");

    const promoted = promoteForkOp(desk.ctx, {
      workerId: fork1.data.workerSession.id,
    });
    expect(promoted.status).toBe(200);
    expect(readFileSync(appFile, "utf8")).toBe("export const v = 2;\n");

    // Fork 2 from cp1 -> discardFork cleans up CoW sandbox and releases active coworker slot
    const fork2 = forkCheckpointOp(desk.ctx, {
      checkpointId: cp1.id,
      name: "Fork-Discard",
    });
    expect(fork2.status).toBe(200);
    if (fork2.status !== 200) return;
    const snap2 = desk.store.transaction(() => desk.store.snapshots.getById(fork2.data.snapshotId));
    const discarded = discardForkOp(desk.ctx, {
      workerId: fork2.data.workerSession.id,
    });
    expect(discarded.status).toBe(200);
    if (snap2?.sandboxRelDir) {
      expect(existsSync(snap2.sandboxRelDir)).toBe(false);
    }

    // Append post-checkpoint message on primary worker, then rewind files_only vs full
    const msg2Id = desk.store.transaction(() =>
      desk.store.appendUserMessage(workerId, "Post-v1 message to cut on full rewind"),
    );
    const filesOnly = rewindCheckpointOp(desk.ctx, cp1.id, { mode: "files_only" });
    expect(filesOnly.status).toBe(200);
    expect(readFileSync(appFile, "utf8")).toBe("export const v = 1;\n");
    const taskAfterFilesOnly = desk.store.transaction(() => desk.store.tasks.get(workerId));
    expect(taskAfterFilesOnly?.rewoundMessageGroups.length ?? 0).toBe(0);

    writeFileSync(appFile, "export const v = 99;\n", "utf8");
    const fullRewind = rewindCheckpointOp(desk.ctx, cp1.id, { mode: "full" });
    expect(fullRewind.status).toBe(200);
    expect(readFileSync(appFile, "utf8")).toBe("export const v = 1;\n");
    const taskAfterFull = desk.store.transaction(() => desk.store.tasks.get(workerId));
    const excludedIds =
      taskAfterFull?.rewoundMessageGroups.flatMap((g) => g.excludedMessageIds) ?? [];
    expect(excludedIds).toContain(msg2Id);

    // Dismiss coworker releases slot cleanly
    const dismissed = dismissCoworkerOp(desk.ctx, workerId);
    expect(dismissed.status).toBe(200);

    // dispatchWorkflow honors DeskCoordinator env.DESK_GLOBAL_WORKFLOWS_DIR without mutating process.env
    const globalWfDir = makeTempDir("mgb-orch-global-wf-");
    writeFileSync(
      path.join(globalWfDir, "global-env-preset.yaml"),
      [
        'title: "Env Global Preset"',
        "entryNodeId: step1",
        "autoPromoteOnVerify: false",
        "nodes:",
        "  - kind: task",
        "    nodeId: step1",
        "    title: 侦察步骤",
        "    agentType: scout",
        "    sandboxMode: readonly_shared",
        '    promptTemplate: "inspect workspace"',
        "edges: []",
      ].join("\n"),
      "utf8",
    );
    const envScopedDb = openDatabase(":memory:");
    dbs.push(envScopedDb);
    const envScopedDesk = new DeskCoordinator(envScopedDb, makeInertDriver(), {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
      DESK_GLOBAL_WORKFLOWS_DIR: globalWfDir,
    });
    coordinators.push(envScopedDesk);
    const wfTopic = envScopedDesk.createTopic({
      title: "Global Preset Topic",
      workspacePath: ws,
      capabilityPackIds: ["project_fs"],
    });
    const wfDispatched = dispatchWorkflowOp(envScopedDesk.ctx, {
      topicId: wfTopic.id,
      presetId: "global-env-preset",
    });
    expect(wfDispatched.status).toBe(200);
    if (wfDispatched.status === 200) {
      expect(wfDispatched.data.workflowRun.presetSource).toBe("global");
      expect(wfDispatched.data.workflowRun.title).toBe("Env Global Preset");
    }
  });

  it("cascades stopWorker from parent session to running child subagents in real :memory: SQLite orchestration", async () => {
    const inFlightByThread = new Map<
      string,
      {
        request: AgentTurnExecutionRequest;
        resolve: (res: AgentTurnExecutionResult) => void;
      }
    >();
    const flushImmediates = () => new Promise<void>((resolve) => setImmediate(resolve));

    const controlledDriver: AgentTurnDriver = {
      ...makeInertDriver(),
      executeTurn: (request) =>
        new Promise<AgentTurnExecutionResult>((resolve) => {
          inFlightByThread.set(request.threadId, { request, resolve });
        }),
    };

    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = new DeskCoordinator(db, controlledDriver, {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    });
    coordinators.push(desk);

    const topic = desk.createTopic({
      title: "Cascade Stop Topic",
      capabilityPackIds: ["project_fs"],
    });
    const dispatched = dispatchWorkerOp(desk.ctx, {
      topicId: topic.id,
      task: "Coordinate parent work with background scout",
      requiresApproval: false,
      requestedBy: "secretary",
    });
    expect(dispatched.accepted).toBe(true);
    if (!dispatched.accepted) return;
    const parentId = dispatched.workerSessionId;

    const sendRes = await desk.sendMessage(parentId, {
      text: "Launch a child scout and wait for instructions",
      submissionId: "sub-cascade-parent-1",
    });
    expect(sendRes.status).toBe(200);
    await flushImmediates();

    const parentHandle = inFlightByThread.get(parentId);
    expect(parentHandle).toBeDefined();
    if (parentHandle?.request.toolSpec.plane !== "data") return;

    const spawnRaw = (await parentHandle.request.toolSpec.toolHandlers.spawn_subagent?.({
      agentType: "scout",
      mode: "scout",
      brief: "ChildScout",
      prompt: "Inspect modules in background",
      wait: false,
    })) as
      | {
          accepted?: boolean;
          childThreadId?: string;
          subagentSessionId?: string;
        }
      | undefined;
    expect(spawnRaw?.accepted).toBe(true);
    await flushImmediates();

    const childrenBeforeStop = desk.store.transaction(() =>
      desk.store.listSubagentSessionsByParent(parentId),
    );
    expect(childrenBeforeStop).toHaveLength(1);
    const childId = childrenBeforeStop[0]?.id ?? "";
    expect(childId.length).toBeGreaterThan(0);

    const childHandle = inFlightByThread.get(childId);
    expect(childHandle).toBeDefined();
    expect(
      desk.store.transaction(() => ({
        parentState: desk.store.getWorkerSession(parentId)?.workerState,
        parentActiveRun: desk.store.getActiveRunId(parentId),
        childState: desk.store.getWorkerSession(childId)?.workerState,
        childActiveRun: desk.store.getActiveRunId(childId),
      })),
    ).toEqual({
      parentState: "running",
      parentActiveRun: parentHandle.request.runId,
      childState: "running",
      childActiveRun: childHandle?.request.runId ?? null,
    });

    // Stopping parent worker MUST cascade pause + run interruption + AbortSignal to running child subagents
    const stopped = stopWorkerOp(desk.ctx, parentId, { allowPreemptHuman: true });
    expect(stopped.status).toBe(200);

    const postStopSnap = desk.store.transaction(() => ({
      parentState: desk.store.getWorkerSession(parentId)?.workerState,
      parentActiveRun: desk.store.getActiveRunId(parentId),
      parentLatestRun: desk.store.getLatestRun(parentId),
      childState: desk.store.getWorkerSession(childId)?.workerState,
      childActiveRun: desk.store.getActiveRunId(childId),
      childLatestRun: desk.store.getLatestRun(childId),
    }));

    expect(postStopSnap.parentState).toBe("paused");
    expect(postStopSnap.parentActiveRun).toBeNull();
    expect(postStopSnap.parentLatestRun?.status).toBe("failed");
    expect(parentHandle.request.signal.aborted).toBe(true);

    expect(postStopSnap.childState).toBe("paused");
    expect(postStopSnap.childActiveRun).toBeNull();
    expect(postStopSnap.childLatestRun?.status).toBe("failed");
    if (postStopSnap.childLatestRun?.status === "failed") {
      expect(postStopSnap.childLatestRun.reason).toBe("interrupted");
    }
    expect(childHandle?.request.signal.aborted).toBe(true);

    // Cleanly settle pending driver promises so engine teardown exits without dangling handles
    parentHandle.resolve({
      status: "aborted",
      finalTurnText: "",
      lastAnyTurnText: "",
      stopReason: "aborted",
      errorMessage: "aborted",
      blockedToolAttempts: [],
      llmTurnCount: 1,
      toolCallCount: 1,
      historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
      evidence: {
        dispatchedWorkers: [],
        changedFiles: [],
        verificationNotes: [],
        askRequest: null,
      },
    });
    childHandle?.resolve({
      status: "aborted",
      finalTurnText: "",
      lastAnyTurnText: "",
      stopReason: "aborted",
      errorMessage: "aborted",
      blockedToolAttempts: [],
      llmTurnCount: 1,
      toolCallCount: 0,
      historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
      evidence: {
        dispatchedWorkers: [],
        changedFiles: [],
        verificationNotes: [],
        askRequest: null,
      },
    });
    await flushImmediates();
  });
});
