import type { RunOwnerKind } from "../../shared/session-protocol.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import { TraceStore } from "../infra/trace-store.js";
import type { MemoryStore } from "../memory/memory.js";
import type { ScheduleStore } from "../schedule/schedule-store.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import type { WorkspaceEngine } from "../workspace/workspace-engine.js";
import { touchTopicFocusLease } from "./desk-actions.js";
import {
  type DeskRuntimeContext,
  resolveWatchdogLimitsFromEnv,
  type SkillAssignmentTracker,
  sessionEnvironment,
} from "./desk-types.js";
import type { AgentTurnDriver } from "./driver-port.js";
import { createInertTurnDriver } from "./driver-test-fixture.js";
import { buildTopicView, createTopicOp } from "./project-operations.js";
import { createSessionStore } from "./session-store.js";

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
  readonly workspace?: WorkspaceEngine;
  readonly snapshots?: SnapshotStore;
  readonly workflows?: WorkflowStore;
  readonly memory?: MemoryStore;
  readonly schedules?: ScheduleStore;
  readonly workspaceHooks?: DeskRuntimeContext["workspaceHooks"];
  readonly attachments?: { has(sha256: string): boolean };
  readonly onDrainMailbox?: (targetThreadId?: string) => void;
  readonly onSpawnDelegatedTurn?: (
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
    options?: Parameters<DeskRuntimeContext["spawnDelegatedTurn"]>[3],
  ) => Promise<void>;
  readonly onTurnSettled?: (threadId: string, status: string) => Promise<void> | void;
}

export function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  const env: NodeJS.ProcessEnv = options.env ?? {};
  const store = createSessionStore(db, options.traceDir ?? null, env);
  const events = new DeskEventBus();
  const liveHandles = new LiveHandleRegistry();
  const driver = options.driver ?? createInertTurnDriver();
  const delegatedSpawns: Array<{
    workerSessionId: string;
    task: string;
    ownerKind: RunOwnerKind | undefined;
  }> = [];
  const backgroundTasks: Promise<unknown>[] = [];
  let closed = false;

  const ctx: DeskRuntimeContext = {
    store,
    driver,
    events,
    env: sessionEnvironment(env),
    globalMemoryDir: options.globalMemoryDir ?? env.DESK_GLOBAL_MEMORY_DIR?.trim() ?? null,
    defaultWorkspacesDir: options.defaultWorkspacesDir ?? env.DESK_WORKSPACES_DIR?.trim() ?? null,
    traces: options.traceDir ? new TraceStore(options.traceDir, env) : undefined,
    liveHandles,
    ...(options.skillSessions ? { skillSessions: options.skillSessions } : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...((options.snapshots ?? options.workspace?.snapshots)
      ? { snapshots: options.snapshots ?? options.workspace?.snapshots }
      : {}),
    ...(options.workflows ? { workflows: options.workflows } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.schedules ? { schedules: options.schedules } : {}),
    ...(options.workspaceHooks ? { workspaceHooks: options.workspaceHooks } : {}),
    hasAttachment: options.attachments?.has.bind(options.attachments),
    createTopic: (input) => createTopicOp(ctx, input),
    isClosed: () => closed,
    readWatchdogLimits: () => resolveWatchdogLimitsFromEnv(env),
    touchTopicFocusLease: (topicId, nowMs) => touchTopicFocusLease(store, env, topicId, nowMs),
    emitUpdate: events.emitUpdate,
    emitStreamEvent: (event, data) => {
      if (!closed) events.publish(event, data);
    },
    drainMailbox: (targetThreadId?: string) => {
      options.onDrainMailbox?.(targetThreadId);
    },
    runGuarded: (_label: string, fn: () => Promise<unknown>) => {
      const p = fn().catch(() => {});
      backgroundTasks.push(p);
    },
    spawnDelegatedTurn: async (workerSessionId, task, ownerKind, spawnOptions) => {
      delegatedSpawns.push({ workerSessionId, task, ownerKind });
      if (options.onSpawnDelegatedTurn) {
        await options.onSpawnDelegatedTurn(workerSessionId, task, ownerKind, spawnOptions);
      }
    },
    ...(options.onTurnSettled ? { onTurnSettled: options.onTurnSettled } : {}),
  };

  return {
    db,
    store,
    events,
    liveHandles,
    driver,
    ctx,
    delegatedSpawns,
    buildTopicView(topicId: string) {
      const topic = store.getTopic(topicId);
      if (!topic) throw new Error(`Topic not found: ${topicId}`);
      return buildTopicView(store, topic, options.workflows);
    },
    flushBackground: async () => {
      await Promise.allSettled(backgroundTasks.splice(0));
    },
    close: () => {
      closed = true;
      options.workflows?.queue.close();
      liveHandles.abortAll(new Error("fixture_closed"));
      if (ownsDb) db.close();
    },
  };
}
