import { randomUUID } from "node:crypto";
import type { DeskTopicView } from "../contracts/desk-views.js";
import type { CreateTopicBody, DeskQueuedUpdate, DeskSseEventName } from "../contracts/domain.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  MemoryCompactionDistillRequest,
  MemoryCompactionDistillResult,
} from "../contracts/driver-port.js";
import type { DeskUpdateReason, RunOwnerKind } from "../contracts/session-state.js";
import { CAPABILITY_PACK_IDS } from "../contracts/tool-catalog.js";
import { TurnKernel } from "../governance/turn-kernel.js";
import { openDatabase, type SqliteDatabase } from "../state/db.js";
import { DeskStore } from "../state/desk-store.js";
import { provisionManagedWorkspaceDir } from "../state/workspace-fs.js";
import { DeskEventBus, type DeskSseDataMap } from "./desk-events.js";
import {
  type DeskRuntimeContext,
  parsePositiveIntEnv,
  resolveWatchdogLimitsFromEnv,
} from "./desk-types.js";
import { LiveHandleRegistry } from "./live-handles.js";

const NOOP_DISTILL_RESULT: MemoryCompactionDistillResult = Object.freeze({
  ok: true,
  rawText: '{"noop":true,"candidates":[]}',
  noop: true,
  candidates: [],
});

export function makeCompletedTurnResult(
  text = "ok",
  extraEvidence?: Partial<AgentTurnExecutionResult["evidence"]>,
): AgentTurnExecutionResult {
  return {
    status: "completed",
    finalTurnText: text,
    lastAnyTurnText: text,
    stopReason: "stop",
    errorMessage: null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: {
      dispatchedWorkers: [],
      changedFiles: [],
      verificationNotes: [],
      askRequest: null,
      ...extraEvidence,
    },
  };
}

export function createInertTurnDriver(options?: {
  readonly paidLlmCallCount?: number;
  readonly distillTopicMemory?: (
    request: MemoryCompactionDistillRequest,
  ) => Promise<MemoryCompactionDistillResult>;
}): AgentTurnDriver {
  return {
    getPaidLlmCallCount: () => options?.paidLlmCallCount ?? 0,
    formatDeskUpdates: () => "<desk-updates></desk-updates>",
    formatDeskDispatch: () => "",
    distillTopicMemory: options?.distillTopicMemory ?? (async () => NOOP_DISTILL_RESULT),
    executeTurn: async () => makeCompletedTurnResult("ok"),
  };
}

export interface ControlledPendingTurn {
  readonly request: AgentTurnExecutionRequest;
  readonly resolve: (result: AgentTurnExecutionResult) => void;
  readonly reject: (err: unknown) => void;
}

export function createControlledTurnDriver() {
  const byRunId = new Map<string, ControlledPendingTurn>();
  const ordered: ControlledPendingTurn[] = [];
  const driver: AgentTurnDriver = {
    getPaidLlmCallCount: () => ordered.length,
    formatDeskUpdates: (updates) => updates.map((u) => `[${u.kind}:${u.summary}]`).join("\n"),
    formatDeskDispatch: (info) => `[dispatch:${info.workerSessionId}:${info.brief}]`,
    distillTopicMemory: async () => NOOP_DISTILL_RESULT,
    executeTurn: (request) =>
      new Promise<AgentTurnExecutionResult>((resolve, reject) => {
        const entry: ControlledPendingTurn = { request, resolve, reject };
        byRunId.set(request.runId, entry);
        ordered.push(entry);
      }),
  };
  return { driver, byRunId, ordered };
}

export interface NarrowRuntimeFixtureOptions {
  readonly dbPath?: string;
  readonly db?: SqliteDatabase;
  readonly driver?: AgentTurnDriver;
  readonly env?: NodeJS.ProcessEnv;
  readonly globalMemoryDir?: string | null;
  readonly defaultWorkspacesDir?: string | null;
  readonly traceDir?: string | null;
  readonly onDrainMailbox?: (targetThreadId?: string) => void;
  readonly onSpawnDelegatedTurn?: (
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ) => Promise<void>;
}

export function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  const env: NodeJS.ProcessEnv = options.env ?? {};
  const store = new DeskStore(db, options.traceDir ?? null, env);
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
    const workflowRuns = store.workflows.listSummariesByTopic(topic.id);
    return { ...topic, workers, workflowRuns };
  };

  const ctx: DeskRuntimeContext = {
    store,
    driver,
    events,
    env,
    globalMemoryDir: options.globalMemoryDir ?? env.DESK_GLOBAL_MEMORY_DIR?.trim() ?? null,
    defaultWorkspacesDir: options.defaultWorkspacesDir ?? env.DESK_WORKSPACES_DIR?.trim() ?? null,
    liveHandles,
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
        return buildTopicView(topic.id);
      });
      if (view.workspacePath)
        store.memory.syncTopicMirrors(view.id, view.title, view.workspacePath);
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
      refs: {
        topicId?: string | null;
        threadId?: string | null;
        workerSessionId?: string | null;
        attentionItemId?: string | null;
      } = {},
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
    spawnDelegatedTurn: async (workerSessionId, task, ownerKind) => {
      delegatedSpawns.push({ workerSessionId, task, ownerKind });
      if (options.onSpawnDelegatedTurn) {
        await options.onSpawnDelegatedTurn(workerSessionId, task, ownerKind);
      }
    },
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
