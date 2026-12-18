import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTickImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import {
  createDeterministicVirtualClock,
  type DeterministicVirtualClock,
} from "../infra/virtual-clock.js";
import { commitPreparedCheckpoint, prepareCheckpointDiffAssets } from "../workspace/checkpoints.js";
import { getWorkspaceEngine, rewindCheckpointOp } from "../workspace/workspace-engine.js";
import { dispatchWorker } from "./desk-operations.js";
import {
  createControlledTurnDriver,
  createInertTurnDriver,
  makeCompletedTurnResult,
} from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { RunWatchdog } from "./session-policies.js";
import { createSessionRuntime, type SessionRuntime } from "./session-runtime.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
} from "./session-types.js";
import {
  reconcileOrphansOnStartupOp,
  steerWorkerOp,
  transitionWorkerLifecycle,
} from "./worker-lifecycle.js";

type TimeoutCause = Parameters<ConstructorParameters<typeof RunWatchdog>[2]>[0];

describe("worker-lifecycle, mailbox steering/fencing, startup recovery & cascading stop/rewind", () => {
  const tempDirs: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const dbs: Array<{ close(): void }> = [];
  const clocks: DeterministicVirtualClock[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (clocks.length > 0) clocks.pop()?.uninstall();
    while (runtimes.length > 0) runtimes.pop()?.shutdown();
    while (dbs.length > 0) dbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces RunWatchdog idle timeout, extendLease clamping, chain_hard ceiling, and rewind_files_only vs rewind_context_cut todo semantics", () => {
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
    dog.setIdle(undefined);
    const extended = dog.extendLease(performance.now());
    expect(extended).toBeGreaterThan(now0 + 5_000);
    expect(extended).toBeLessThanOrEqual(now0 + 8_000);

    clock.advanceByMs(8_500);
    expect(causes).toEqual(["run_hard"]);
    dog.dispose();

    const fx = createNarrowRuntimeContextFixture();
    try {
      const topic = fx.ctx.createTopic({ title: "Todo Lifecycle Policy" });
      const created = fx.deskOps.createCoworkerSession({ topicId: topic.id, name: "TodoWorker" });
      expect(created.status).toBe(201);
      if (created.status !== 201) return;
      const wid = created.data.id;
      fx.store.transaction(() => {
        fx.store.tasks.update([], wid, {
          todos: [{ id: "t1", text: "Keep on files_only", status: "in_progress" }],
        });
      });

      transitionWorkerLifecycle({ store: fx.store }, wid, "rewind_files_only");
      expect(fx.store.tasks.get(wid)?.todos).toHaveLength(1);

      transitionWorkerLifecycle({ store: fx.store }, wid, "rewind_context_cut");
      expect(fx.store.tasks.get(wid)?.todos).toEqual([]);
    } finally {
      fx.close();
    }
  });

  it("executes rewindCheckpoint files_only vs full cut and dismissCoworker slot release", () => {
    const ws = makeTempDir("mgb-orch-fork-");
    const appFile = path.join(ws, "app.ts");
    writeFileSync(appFile, "export const v = 1;\n", "utf8");

    const db = openDatabase(":memory:");
    dbs.push(db);
    const liveHandles = new LiveHandleRegistry();
    const wsEngine = getWorkspaceEngine(db);
    const desk = createSessionRuntime({
      db,
      driver: createInertTurnDriver(),
      liveHandles,
      env: {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
      globalMemoryDir: null,
      defaultWorkspacesDir: null,
      workspace: wsEngine,
    });
    runtimes.push(desk);

    const topic = desk.createTopic({
      title: "Lifecycle Topic",
      workspacePath: ws,
      capabilityPackIds: ["project_fs"],
    });
    const createdWorkerRes = desk.createCoworkerSession({
      topicId: topic.id,
      name: "Primary",
      agentType: "general",
    });
    expect(createdWorkerRes.status).toBe(201);
    if (createdWorkerRes.status !== 201) return;
    const workerId = createdWorkerRes.data.id;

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
    desk.store.transaction(() => commitPreparedCheckpoint(db, cp1));
    writeFileSync(appFile, "export const v = 2;\n", "utf8");

    const rewindDeps = {
      store: desk.store,
      liveHandles,
      emitUpdate: desk.events.emitUpdate,
      snapshots: wsEngine.snapshots,
      isClosed: desk.isClosed,
      drainMailbox: desk.drainMailbox,
    };

    const msg2Id = desk.store.transaction(() =>
      desk.store.appendUserMessage(workerId, "Post-v1 message to cut on full rewind"),
    );
    const filesOnly = rewindCheckpointOp(rewindDeps, cp1.id, { mode: "files_only" });
    expect(filesOnly.status).toBe(200);
    expect(readFileSync(appFile, "utf8")).toBe("export const v = 1;\n");
    const taskAfterFilesOnly = desk.store.transaction(() => desk.store.tasks.get(workerId));
    expect(taskAfterFilesOnly?.rewoundMessageGroups.length ?? 0).toBe(0);

    writeFileSync(appFile, "export const v = 99;\n", "utf8");
    const fullRewind = rewindCheckpointOp(rewindDeps, cp1.id, { mode: "full" });
    expect(fullRewind.status).toBe(200);
    expect(readFileSync(appFile, "utf8")).toBe("export const v = 1;\n");
    const taskAfterFull = desk.store.transaction(() => desk.store.tasks.get(workerId));
    const excludedIds =
      taskAfterFull?.rewoundMessageGroups.flatMap((g) => g.excludedMessageIds) ?? [];
    expect(excludedIds).toContain(msg2Id);

    const dismissed = desk.dismissCoworker({ workerId });
    expect(dismissed.status).toBe(200);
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
      ...createInertTurnDriver(),
      executeTurn: (request) =>
        new Promise<AgentTurnExecutionResult>((resolve) => {
          inFlightByThread.set(request.threadId, { request, resolve });
        }),
    };

    const db = openDatabase(":memory:");
    dbs.push(db);
    const desk = createSessionRuntime({
      db,
      driver: controlledDriver,
      env: {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    runtimes.push(desk);

    const topic = desk.createTopic({
      title: "Cascade Stop Topic",
      capabilityPackIds: ["project_fs"],
    });
    const dispatched = desk.store.transaction(() =>
      dispatchWorker(desk.store, {
        topicId: topic.id,
        task: "Coordinate parent work with background scout",
        requiresApproval: false,
        requestedBy: "secretary",
      }),
    );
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

    const stopped = desk.stopWorker({ workerId: parentId, allowPreemptHuman: true });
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

    parentHandle.resolve({
      ...makeCompletedTurnResult(""),
      status: "aborted",
      stopReason: "aborted",
      errorMessage: "aborted",
      toolCallCount: 1,
    });
    childHandle?.resolve({
      ...makeCompletedTurnResult(""),
      status: "aborted",
      stopReason: "aborted",
      errorMessage: "aborted",
    });
    await flushImmediates();
  });

  it("does not steer an obsolete in-memory handle when SQLite owns a different run", () => {
    const fx = createNarrowRuntimeContextFixture();
    try {
      const topic = fx.ctx.createTopic({
        title: "steer",
        autoDispatch: false,
        capabilityPackIds: [],
      });
      const worker = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "w",
        parentThreadId: "secretary",
        workerState: "running",
      });
      const { runId } = fx.store.startRun({
        threadId: worker.id,
        ownerKind: "system",
        submissionId: "start",
        userText: "original",
      });
      const received: string[] = [];
      function attach(id: string) {
        fx.liveHandles.register({
          threadId: worker.id,
          runId: id,
          epoch: 0,
          controller: new AbortController(),
          steerFn: (text) => {
            received.push(text);
            return true;
          },
        });
      }
      attach("previous");
      expect(steerWorkerOp(fx.ctx, worker.id, "stale")).toMatchObject({
        accepted: false,
        code: "worker_not_running",
      });
      expect(received).toEqual([]);
      attach(runId);
      expect(steerWorkerOp(fx.ctx, worker.id, "valid")).toMatchObject({ accepted: true });
      expect(received).toEqual(["valid"]);
      expect(fx.store.listMessages(worker.id).map((m) => m.text)).toEqual(["original", "valid"]);
    } finally {
      fx.close();
    }
  });

  it("fences a deferred foreground launch when superseded before the first driver call", async () => {
    const { driver, ordered } = createControlledTurnDriver();
    const fx = createNarrowRuntimeContextFixture({ driver });
    const engine = createSessionTurnEngine(fx.ctx);
    try {
      for (const text of ["first", "second"]) {
        const result = await engine.sendMessage("secretary", { submissionId: text, text });
        expect(result.status).toBe(200);
      }
      await nextTickImmediate();
      expect(ordered.map((turn) => turn.request.runId)).toEqual([
        fx.store.getActiveRunId("secretary"),
      ]);
    } finally {
      for (const turn of ordered) turn.resolve(makeCompletedTurnResult());
      await fx.flushBackground();
      fx.close();
    }
  });

  it("preserves run_epoch, auto_retry_count, and parent_notice across DB reopen while clearing stale human_turn and reconciling orphan running workers", () => {
    const tmpDir = makeTempDir("mgb-startup-rec-");
    const dbPath = path.join(tmpDir, "desk.sqlite");

    const fx1 = createNarrowRuntimeContextFixture({ dbPath });
    let topicId = "";
    let idleWorkerId = "";
    let orphanWorkerId = "";
    try {
      fx1.store.ensureSecretarySession();
      const topic = fx1.ctx.createTopic({
        title: "重构后主题 📌",
        capabilityPackIds: [],
        autoDispatch: false,
        memoryDoc: "",
        workspacePath: null,
      });
      topicId = topic.id;

      const idleWorker = fx1.store.createWorkerSession({
        topicId,
        name: "持久测试-Worker",
        workerState: "idle",
      });
      idleWorkerId = idleWorker.id;
      fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
      fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
      fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
      fx1.store.mailbox.setAutoRetryCount(idleWorkerId, 1);

      const now = new Date().toISOString();
      fx1.store.mailbox.upsertParentNotice({
        targetThreadId: "secretary",
        dedupKey: "worker:test-1",
        fingerprint: "fp-persist-1",
        wake: false,
        update: {
          kind: "worker_done",
          wakeSecretary: false,
          targetSessionId: "secretary",
          topicId,
          topicTitle: "重构后主题 📌",
          workerSessionId: idleWorkerId,
          workerName: "持久测试-Worker",
          summary: "持久化回调",
          blocker: null,
          retryBudget: 0,
          timestamp: now,
        },
      });

      fx1.store.mailbox.enqueueHumanTurn({
        threadId: idleWorkerId,
        submissionId: "sub-q-1",
        text: "排队中的追问 📌",
        message: {
          author: "user",
          senderKind: "user",
          id: "q-msg-1",
          text: "排队中的追问 📌",
          createdAt: now,
        },
      });

      const orphan = fx1.store.createWorkerSession({
        topicId,
        name: "孤儿运行中-Worker",
        workerState: "running",
      });
      orphanWorkerId = orphan.id;
      fx1.store.startRun({
        threadId: orphanWorkerId,
        submissionId: "sub-orphan-1",
        userText: "重启前正在执行的任务",
        ownerKind: "secretary",
      });
    } finally {
      fx1.close();
    }

    const interrupted = createNarrowRuntimeContextFixture({ dbPath });
    try {
      interrupted.db.exec(`CREATE TEMP TRIGGER reject_notice BEFORE INSERT ON session_mailbox
        WHEN NEW.signal_kind = 'parent_notice'
        BEGIN SELECT RAISE(ABORT, 'notice failed'); END`);
      expect(() => reconcileOrphansOnStartupOp(interrupted.ctx)).toThrow("notice failed");
      expect(interrupted.store.getWorkerSession(orphanWorkerId)?.workerState).toBe("running");
      expect(interrupted.store.getActiveRunId(orphanWorkerId)).not.toBeNull();
      expect(interrupted.store.listAttentionItems({ status: "open", topicId })).toHaveLength(0);
    } finally {
      interrupted.close();
    }

    const fx2 = createNarrowRuntimeContextFixture({ dbPath });
    try {
      reconcileOrphansOnStartupOp(fx2.ctx);
      reconcileOrphansOnStartupOp(fx2.ctx);
      const persistedIdle = fx2.store.getWorkerSession(idleWorkerId);
      expect(persistedIdle).not.toBeNull();
      expect(fx2.store.mailbox.getThreadEpoch(idleWorkerId)).toBe(3);
      expect(fx2.store.mailbox.getAutoRetryCount(idleWorkerId)).toBe(1);
      expect(fx2.store.mailbox.shiftHumanTurn(idleWorkerId)).toBeNull();

      const notices = fx2.store.mailbox.listParentNotices("secretary");
      const recovered = notices.filter((n) => n.update.workerSessionId === orphanWorkerId);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.wake).toBe(true);
      expect(recovered[0]?.update.kind).toBe("worker_interrupted");
      const keptNotice = notices.find((n) => n.dedupKey === "worker:test-1");
      expect(keptNotice?.update.summary).toBe("持久化回调");

      const recoveredOrphan = fx2.store.getWorkerSession(orphanWorkerId);
      expect(recoveredOrphan?.workerState).toBe("stalled");
      expect(recoveredOrphan?.lastReceipt?.blocker).toBe("restart_interrupted");
      expect(fx2.store.getActiveRunId(orphanWorkerId)).toBeNull();
      const attn = fx2.store.listAttentionItems({ status: "open", topicId });
      expect(attn).toHaveLength(1);
      expect(
        attn.some((a) => a.workerSessionId === orphanWorkerId && a.type === "STALLED_OR_ERROR"),
      ).toBe(true);
    } finally {
      fx2.close();
    }
  });
});
