import type {
  DeskSseDataMap,
  DeskSseEventName,
  RunOwnerKind,
} from "../../shared/session-protocol.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import { TraceStore } from "../infra/trace-store.js";
import type { MemoryStore } from "../memory/memory.js";
import { createScheduleRunner, type ScheduleStore } from "../schedule/schedule-runner.js";
import { createWorkflowRunner } from "../workflow/workflow-runner.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import type { SnapshotStore } from "../workspace/snapshots.js";
import { createDeskOperations } from "./desk-operations.js";
import { createInertTurnDriver } from "./driver-test-fixture.js";
import { createSessionCheckpointOperations } from "./session-checkpoints.js";
import { sessionEnvironment } from "./session-policies.js";
import { applySessionCompactionRoll } from "./session-prompts.js";
import { createSessionRoleFactory } from "./session-runtime.js";
import {
  createInMemorySkillAssignmentTracker,
  type SkillAssignmentTracker,
} from "./session-skills.js";
import { getSnapshotFileDiffOp } from "./session-snapshots.js";
import { createSessionStore } from "./session-store.js";
import type { SessionTurnEngineHooks } from "./session-turn-engine.js";
import type { AgentTurnDriver } from "./session-types.js";
import { createSubagentOperations } from "./subagent-operations.js";
import { admitHumanMessage, touchTopicFocusLease } from "./worker-lifecycle.js";

type DelegatedSpawnOptions = Parameters<SessionTurnEngineHooks["spawnDelegatedTurn"]>[3];

export interface NarrowRuntimeFixtureOptions {
  readonly dbPath?: string;
  readonly db?: SqliteDatabase;
  readonly ownsDb?: boolean;
  readonly driver?: AgentTurnDriver;
  readonly env?: NodeJS.ProcessEnv;
  readonly globalMemoryDir?: string | null;
  readonly defaultWorkspacesDir?: string | null;
  readonly traceDir?: string | null;
  readonly skillSessions?: SkillAssignmentTracker;
  readonly snapshots?: SnapshotStore;
  readonly workflows?: WorkflowStore;
  readonly memory?: MemoryStore;
  readonly schedules?: ScheduleStore;
  readonly attachments?: { has(sha256: string): boolean };
  readonly onDrainMailbox?: (targetThreadId?: string) => void;
  readonly onSpawnDelegatedTurn?: (
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
    options?: DelegatedSpawnOptions,
  ) => Promise<void>;
  readonly onTurnSettled?: (threadId: string, status: string) => Promise<void> | void;
}

export function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  const env: NodeJS.ProcessEnv = options.env ?? {};
  const cleanEnv = sessionEnvironment(env);
  const engineEnv: NodeJS.ProcessEnv = {
    ...cleanEnv,
    ...(env.DESK_WORKER_IDLE_MS !== undefined
      ? { DESK_WORKER_IDLE_MS: env.DESK_WORKER_IDLE_MS }
      : {}),
    ...(env.DESK_WORKER_HARD_TIMEOUT_MS !== undefined
      ? { DESK_WORKER_HARD_TIMEOUT_MS: env.DESK_WORKER_HARD_TIMEOUT_MS }
      : {}),
  };
  const store = createSessionStore(db, options.traceDir ?? null, env);
  const events = new DeskEventBus();
  const liveHandles = new LiveHandleRegistry();
  const driver = options.driver ?? createInertTurnDriver();
  const skillSessions = options.skillSessions ?? createInMemorySkillAssignmentTracker();
  const snapshots = options.snapshots;
  const globalMemoryDir = options.globalMemoryDir ?? env.DESK_GLOBAL_MEMORY_DIR?.trim() ?? null;
  const defaultWorkspacesDir =
    options.defaultWorkspacesDir ?? env.DESK_WORKSPACES_DIR?.trim() ?? null;
  const traces = options.traceDir ? new TraceStore(options.traceDir, env) : undefined;
  const hasAttachment = options.attachments?.has.bind(options.attachments);
  const delegatedSpawns: Array<{
    workerSessionId: string;
    task: string;
    ownerKind: RunOwnerKind | undefined;
  }> = [];
  const backgroundTasks: Promise<unknown>[] = [];
  let closed = false;

  const isClosed = () => closed;
  const drainMailbox = (targetThreadId?: string) => {
    options.onDrainMailbox?.(targetThreadId);
  };
  const runGuarded = (_label: string, fn: () => Promise<unknown>) => {
    const p = fn().catch(() => {});
    backgroundTasks.push(p);
  };
  const spawnDelegatedTurn = async (
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
    spawnOptions?: DelegatedSpawnOptions,
  ) => {
    delegatedSpawns.push({ workerSessionId, task, ownerKind });
    if (options.onSpawnDelegatedTurn) {
      await options.onSpawnDelegatedTurn(workerSessionId, task, ownerKind, spawnOptions);
    }
  };

  const workflowRunner = createWorkflowRunner({
    store,
    workflows: options.workflows,
    snapshots,
    liveHandles,
    emitUpdate: events.emitUpdate,
    env: cleanEnv,
    skillSessions,
    isClosed,
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
  });

  const scheduleRunner = createScheduleRunner({
    store,
    schedules: options.schedules,
    memory: options.memory,
    emitUpdate: events.emitUpdate,
    isClosed,
    dispatchWorkflow: workflowRunner.dispatch,
    spawnScheduledWorkerTurn: (wid, prompt) =>
      runGuarded("schedule_worker_dispatch", () => spawnDelegatedTurn(wid, prompt, "schedule")),
  });

  const deskOps = createDeskOperations({
    store,
    events,
    emitUpdate: events.emitUpdate,
    env: cleanEnv,
    defaultWorkspacesDir,
    memory: options.memory,
    workflows: options.workflows,
    schedules: options.schedules,
    snapshots,
    skillSessions,
    isClosed,
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
  });

  const checkpointOps = createSessionCheckpointOperations({
    store,
    emitUpdate: events.emitUpdate,
    env: cleanEnv,
    globalMemoryDir,
    liveHandles,
    memory: options.memory,
    getWorkflowController: () => workflowRunner,
    snapshots,
    skillSessions,
    isClosed,
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
  });

  const subagentOps = createSubagentOperations({
    store,
    env: cleanEnv,
    liveHandles,
    emitUpdate: events.emitUpdate,
    snapshots,
    skillSessions,
    workflows: options.workflows,
    isClosed,
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
  });

  const createRoles = createSessionRoleFactory({
    store,
    env,
    liveHandles,
    emitUpdate: events.emitUpdate,
    globalMemoryDir,
    defaultWorkspacesDir,
    snapshots,
    workflows: options.workflows,
    createWorkflowController: () => workflowRunner,
    memory: options.memory,
    schedules: options.schedules,
    skillSessions,
    hasAttachment,
  });

  const ctx = {
    store,
    driver,
    createRoles,
    events,
    env: engineEnv,
    globalMemoryDir,
    defaultWorkspacesDir,
    traces,
    liveHandles,
    skillSessions,
    workflowRunner,
    scheduleRunner,
    ...(snapshots ? { snapshots } : {}),
    ...(options.workflows ? { workflows: options.workflows } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.schedules ? { schedules: options.schedules } : {}),
    hasAttachment,
    admitHuman: (
      threadId: string,
      body: Parameters<typeof admitHumanMessage>[2],
    ): ReturnType<typeof admitHumanMessage> =>
      admitHumanMessage(
        {
          store,
          env,
          liveHandles,
          emitUpdate: events.emitUpdate,
          snapshots,
          skillSessions,
        },
        threadId,
        body,
      ),
    readTraceMemories: () => options.memory?.list({ status: "active" }) ?? [],
    onSyncMemoryMirror: (scope: "global" | "topic", topicId: string | null) => {
      if (!options.memory) return;
      if (scope === "global") options.memory.syncGlobalMirrors(globalMemoryDir);
      else if (topicId) {
        const topic = store.transaction(() => store.getTopic(topicId), "BEGIN");
        if (topic) options.memory.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
      }
    },
    onRollCompaction: (threadId: string, epoch: number, forceOverflow?: boolean) =>
      applySessionCompactionRoll(
        {
          store,
          env: cleanEnv,
          memory: options.memory,
          emitUpdate: events.emitUpdate,
        },
        threadId,
        epoch,
        forceOverflow,
      ),
    createTopic: deskOps.createTopic,
    updateTopic: deskOps.updateTopic,
    updateTaskMeta: deskOps.updateTaskMeta,
    createCoworkerSession: deskOps.createCoworkerSession,
    resolveAttentionItem: deskOps.resolveAttentionItem,
    getDeskSnapshot: deskOps.getDeskSnapshot,
    getSessionSnapshot: deskOps.getSessionSnapshot,
    getStageLoopView: deskOps.getStageLoopView,
    listCheckpoints: checkpointOps.listCheckpoints,
    explainFile: checkpointOps.explainFile,
    getSnapshotFileDiff: (input: Parameters<typeof getSnapshotFileDiffOp>[1]) =>
      getSnapshotFileDiffOp({ store, snapshots }, input),
    rewindCheckpoint: checkpointOps.rewindCheckpoint,
    forkCheckpoint: checkpointOps.forkCheckpoint,
    promoteFork: checkpointOps.promoteFork,
    discardFork: checkpointOps.discardFork,
    collectSessionContext: deskOps.collectSessionContext,
    listTopicsSummary: deskOps.listTopicsSummary,
    buildSituationSnapshot: deskOps.buildSituationSnapshot,
    handoffSession: (
      threadIdOrInput: string | { readonly threadId: string; readonly reason?: string | undefined },
      reason?: string,
    ) =>
      typeof threadIdOrInput === "string"
        ? deskOps.handoffSession({ threadId: threadIdOrInput, reason })
        : deskOps.handoffSession(threadIdOrInput),
    spawnSubagent: subagentOps.spawnSubagent,
    settleSubagentTurn: subagentOps.settleSubagentTurn,
    isClosed,
    touchTopicFocusLease: (topicId: string, nowMs?: number) =>
      touchTopicFocusLease(store, env, topicId, nowMs),
    emitUpdate: events.emitUpdate,
    emitStreamEvent: <Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]) => {
      if (!closed) events.publish(event, data);
    },
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
    ...(options.onTurnSettled ? { onTurnSettled: options.onTurnSettled } : {}),
  };

  return {
    db,
    store,
    events,
    liveHandles,
    driver,
    workflowRunner,
    scheduleRunner,
    deskOps,
    subagentOps,
    ctx,
    delegatedSpawns,
    buildTopicView(topicId: string) {
      const view = deskOps.getDeskSnapshot().topics.find((t) => t.id === topicId);
      if (!view) throw new Error(`Topic not found: ${topicId}`);
      return view;
    },
    flushBackground: async () => {
      await Promise.allSettled(backgroundTasks.splice(0));
    },
    close: () => {
      closed = true;
      scheduleRunner.stop();
      workflowRunner.close();
      liveHandles.abortAll(new Error("fixture_closed"));
      if (ownsDb) db.close();
    },
  };
}
