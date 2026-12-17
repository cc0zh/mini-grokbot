import { randomUUID } from "node:crypto";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type { CreateTopicBody, DeskTopicView } from "../../shared/http.js";
import type {
  DeskSseEventName,
  DeskUpdateReason,
  RunOwnerKind,
} from "../../shared/session-protocol.js";
import { DeskEventBus, type DeskSseDataMap } from "../infra/desk-events.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import type { MemoryStore } from "../memory/memory.js";
import type { ScheduleStore } from "../schedule/schedule-store.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import type { WorkspaceEngine } from "../workspace/workspace-engine.js";
import { provisionManagedWorkspaceDir } from "../workspace/workspace-fs.js";
import {
  type DeskRuntimeContext,
  resolveWatchdogLimitsFromEnv,
  type SkillAssignmentTracker,
} from "./desk-types.js";
import type { AgentTurnDriver } from "./driver-port.js";
import { createInertTurnDriver } from "./driver-test-fixture.js";
import { SessionStore } from "./session-store.js";
import { TurnKernel } from "./turn-kernel.js";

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
  readonly workspaceHooks?: unknown;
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
  const store = new SessionStore(db, options.traceDir ?? null, env);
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

  const buildTopicView = (topicId: string): DeskTopicView => {
    const topic = store.getTopic(topicId);
    if (!topic) throw new Error(`Topic not found: ${topicId}`);
    const workers = store
      .listWorkerSessions(topic.id)
      .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null)
      .map((w) => ({ ...w, activeRunId: store.getActiveRunId(w.id) }));
    const workflowRuns = options.workflows?.listSummariesByTopic(topic.id) ?? [];
    return { ...topic, workers, workflowRuns };
  };

  let ctx!: DeskRuntimeContext;
  ctx = {
    store,
    driver,
    events,
    env,
    globalMemoryDir: options.globalMemoryDir ?? env.DESK_GLOBAL_MEMORY_DIR?.trim() ?? null,
    defaultWorkspacesDir: options.defaultWorkspacesDir ?? env.DESK_WORKSPACES_DIR?.trim() ?? null,
    traceDir: options.traceDir ?? null,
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
    ...(options.attachments ? { attachments: options.attachments } : {}),
    createTopic: (input: CreateTopicBody) => {
      const topicId = randomUUID();
      const explicitWs = input.workspacePath?.trim();
      const resolvedWs = explicitWs
        ? explicitWs
        : ctx.defaultWorkspacesDir
          ? provisionManagedWorkspaceDir(ctx.defaultWorkspacesDir, topicId, input.title)
          : null;
      const view = store.transaction(() => {
        store.ensureSecretarySession();
        const topic = store.createTopic({
          id: topicId,
          title: input.title,
          capabilityPackIds: input.capabilityPackIds ?? [...CAPABILITY_PACK_IDS],
          autoDispatch: input.autoDispatch ?? true,
          memoryDoc: input.memoryDoc ?? "",
          workspacePath: resolvedWs,
        });
        if (input.memoryDoc?.trim()) {
          ctx.memory?.seedInitialTopicMemory({
            topicId: topic.id,
            memoryDoc: input.memoryDoc,
            createdAt: topic.createdAt,
          });
        }
        return buildTopicView(topic.id);
      });
      if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
      ctx.emitUpdate("topic_created", { topicId: view.id });
      return view;
    },
    isClosed: () => closed,
    readWatchdogLimits: () => resolveWatchdogLimitsFromEnv(env),
    touchTopicFocusLease: (topicId: string, nowMs = Date.now()) => {
      const leaseMs = parsePositiveIntEnv(env.DESK_FOCUS_LEASE_MS) ?? 120_000;
      const expiresAt = nowMs + leaseMs;
      store.transaction(() => store.setTopicFocusLease(topicId, expiresAt));
      return expiresAt;
    },
    emitUpdate: (
      reason: DeskUpdateReason,
      refs: Record<string, string | null | undefined> = {},
    ) => {
      events.publish("desk.updated", {
        reason,
        topicId: refs.topicId ?? null,
        threadId: refs.threadId ?? null,
        workerSessionId: refs.workerSessionId ?? null,
        attentionItemId: refs.attentionItemId ?? null,
      });
    },
    emitStreamEvent: <Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]) => {
      if (!closed) events.publish(event, data);
    },
    enqueueParentNotice: (dedupKey: string, update: DeskQueuedUpdate) => {
      if (closed) return;
      const wakeTarget = store.transaction(() => {
        const targetThreadId = store.sessions.resolveLiveTargetSessionId(update.targetSessionId);
        const existing = store.mailbox.getParentNoticeMeta(targetThreadId, dedupKey);
        const decision = TurnKernel.decideNoticeCoalescing(targetThreadId, existing, update);
        if (decision.action === "coalesce_noop") return null;
        store.mailbox.upsertParentNotice({
          targetThreadId,
          dedupKey,
          fingerprint: decision.fingerprint,
          wake: decision.wake,
          update,
        });
        return decision.wake ? targetThreadId : null;
      });
      if (wakeTarget) options.onDrainMailbox?.(wakeTarget);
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
    buildTopicView,
    flushBackground: async () => {
      await Promise.allSettled(backgroundTasks.splice(0));
    },
    close: () => {
      closed = true;
      liveHandles.abortAll(new Error("fixture_closed"));
      if (ownsDb) db.close();
    },
  };
}
