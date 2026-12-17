import type { DeskTopicView } from "../contracts/desk-views.js";
import type {
  CreateTopicBody,
  DeskQueuedUpdate,
  DeskSendMessageBody,
  DeskSseEventName,
} from "../contracts/domain.js";
import type { AgentTurnDriver } from "../contracts/driver-port.js";
import type { DeskUpdateReason } from "../contracts/session-state.js";
import { ImagePolicy } from "../governance/image-policy.js";
import { TurnKernel } from "../governance/turn-kernel.js";
import type { MemoryStore } from "../state/memory.js";
import type { ScheduleStore } from "../state/schedule-store.js";
import { SessionStore } from "../state/session-store.js";
import type { SnapshotStore } from "../state/snapshot-store.js";
import type { SqliteDatabase } from "../state/sqlite-executor.js";
import type { WorkflowStore } from "../state/workflow-store.js";
import { settleForkedCoworkerTurnOp } from "./checkpoint-fork-operations.js";
import { touchTopicFocusLease } from "./desk-actions.js";
import { DeskEventBus, type DeskSseDataMap } from "./desk-events.js";
import {
  createInMemorySkillAssignmentTracker,
  type DeskRuntimeContext,
  parsePositiveIntEnv,
  resolveWatchdogLimitsFromEnv,
  type SkillAssignmentTracker,
} from "./desk-types.js";
import { LiveHandleRegistry } from "./live-handles.js";
import { createTopicOp } from "./project-operations.js";
import { createSessionTurnEngine, type SessionTurnEngine } from "./session-turn-engine.js";
import { reconcileOrphansOnStartupOp } from "./startup-recovery.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import { TaskWatchdog } from "./task-watchdog.js";
import type { VerifyGateWorkspaceHooks } from "./verify-gate-runner.js";
import { handleWorkerTurnSettledOp } from "./workflow-runner.js";

export * from "./desk-types.js";

export interface DeskCoordinatorDomainStores {
  readonly snapshots?: SnapshotStore;
  readonly workflows?: WorkflowStore;
  readonly memory?: MemoryStore;
  readonly schedules?: ScheduleStore;
}

export class DeskCoordinator {
  readonly store: SessionStore;
  readonly events = new DeskEventBus();
  readonly ctx: DeskRuntimeContext & {
    readonly workspaceHooks?: VerifyGateWorkspaceHooks | undefined;
    readonly attachments?: { has(sha256: string): boolean } | undefined;
    readonly skillSessions: SkillAssignmentTracker;
  };
  private readonly liveHandles = new LiveHandleRegistry();
  private closed = false;
  private readonly taskWatchdog: TaskWatchdog;
  private readonly engine: SessionTurnEngine;

  constructor(
    db: SqliteDatabase,
    driver: AgentTurnDriver,
    private readonly env: NodeJS.ProcessEnv = process.env,
    globalMemoryDir: string | null = env.DESK_GLOBAL_MEMORY_DIR?.trim() || null,
    defaultWorkspacesDir: string | null = env.DESK_WORKSPACES_DIR?.trim() || null,
    traceDir: string | null = null,
    workspaceHooks?: VerifyGateWorkspaceHooks,
    skillSessions?: SkillAssignmentTracker,
    private readonly attachments?: { has(sha256: string): boolean },
    domainStores?: DeskCoordinatorDomainStores,
  ) {
    this.store = new SessionStore(db, traceDir, env);
    const resolvedSkills = skillSessions ?? createInMemorySkillAssignmentTracker();
    this.ctx = {
      store: this.store,
      driver,
      events: this.events,
      env: this.env,
      globalMemoryDir,
      defaultWorkspacesDir,
      traceDir,
      liveHandles: this.liveHandles,
      ...(workspaceHooks ? { workspaceHooks } : {}),
      ...(attachments ? { attachments } : {}),
      skillSessions: resolvedSkills,
      ...(domainStores?.snapshots ? { snapshots: domainStores.snapshots } : {}),
      ...(domainStores?.workflows ? { workflows: domainStores.workflows } : {}),
      ...(domainStores?.memory ? { memory: domainStores.memory } : {}),
      ...(domainStores?.schedules ? { schedules: domainStores.schedules } : {}),
      createTopic: (input) => this.createTopic(input),
      isClosed: () => this.closed,
      readWatchdogLimits: () => resolveWatchdogLimitsFromEnv(this.env),
      touchTopicFocusLease: (topicId, nowMs) =>
        touchTopicFocusLease(this.store, this.env, topicId, nowMs),
      emitUpdate: (reason, refs) => this.emitUpdate(reason, refs),
      emitStreamEvent: (event, data) => this.emitStreamEvent(event, data),
      enqueueParentNotice: (dedupKey, update) => this.enqueueParentNotice(dedupKey, update),
      drainMailbox: (targetThreadId) => this.engine.drainMailbox(targetThreadId),
      runGuarded: (label, fn) => this.runGuarded(label, fn),
      spawnDelegatedTurn: (workerSessionId, task, ownerKind, options) =>
        this.engine.spawnDelegatedTurn(workerSessionId, task, ownerKind, options),
      onTurnSettled: async (threadId, status) => {
        const handledBySubagent = await settleSubagentTurnOp(this.ctx, threadId, status);
        if (!handledBySubagent) {
          settleForkedCoworkerTurnOp(this.ctx, threadId);
          await handleWorkerTurnSettledOp(this.ctx, threadId, status);
        }
      },
    };
    this.engine = createSessionTurnEngine(this.ctx);
    this.taskWatchdog = new TaskWatchdog(this.ctx, {
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_WATCHDOG_POLL_MS) ?? 15_000,
      stallThresholdMs: parsePositiveIntEnv(this.env.DESK_TASK_STALL_MS) ?? 120_000,
    });
    reconcileOrphansOnStartupOp(this.ctx);
    if (this.env.DESK_DISABLE_WATCHDOG !== "1") this.taskWatchdog.start();
    this.engine.drainMailbox();
  }

  private emitUpdate(
    reason: DeskUpdateReason,
    refs: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
    } = {},
  ): void {
    this.events.publish("desk.updated", {
      reason,
      topicId: refs.topicId ?? null,
      threadId: refs.threadId ?? null,
      workerSessionId: refs.workerSessionId ?? null,
      attentionItemId: refs.attentionItemId ?? null,
    });
  }

  private emitStreamEvent<Name extends DeskSseEventName>(
    event: Name,
    data: DeskSseDataMap[Name],
  ): void {
    if (!this.closed) this.events.publish(event, data);
  }

  private enqueueParentNotice(dedupKey: string, update: DeskQueuedUpdate): void {
    if (this.closed) return;
    const shouldWake = this.store.transaction(() => {
      const targetThreadId = this.store.sessions.resolveLiveTargetSessionId(update.targetSessionId);
      const existing = this.store.mailbox.getParentNoticeMeta(targetThreadId, dedupKey);
      const decision = TurnKernel.decideNoticeCoalescing(targetThreadId, existing, update);
      if (decision.action === "coalesce_noop") return null;
      this.store.mailbox.upsertParentNotice({
        targetThreadId,
        dedupKey,
        fingerprint: decision.fingerprint,
        wake: decision.wake,
        update,
      });
      return decision.wake ? targetThreadId : null;
    });
    if (shouldWake) this.engine.drainMailbox(shouldWake);
  }

  createTopic(input: CreateTopicBody): DeskTopicView {
    return createTopicOp(this.ctx, input);
  }

  sendMessage = async (
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | Awaited<ReturnType<SessionTurnEngine["sendMessage"]>>
    | { status: 400; code: "invalid_request" | "attachment_not_found" }
  > => {
    const rawAttachments = body.attachments;
    if (rawAttachments && rawAttachments.length > 0) {
      if (!this.attachments || rawAttachments.some((sha) => !this.attachments?.has(sha))) {
        return { status: 400, code: "attachment_not_found" };
      }
      const composedText = ImagePolicy.composeTextWithAttachments(body.text, rawAttachments);
      return this.engine.sendMessage(threadId, { ...body, text: composedText });
    }
    if (body.text.trim().length === 0) return { status: 400, code: "invalid_request" };
    return this.engine.sendMessage(threadId, body);
  };

  private runGuarded(label: string, fn: () => Promise<unknown>): void {
    fn().catch((error: unknown) => {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      console.error(JSON.stringify({ type: "desk_background_error", label, message }));
    });
  }

  stop(): void {
    this.closed = true;
    this.taskWatchdog.stop();
    this.liveHandles.abortAll(new Error("coordinator_stopped"));
  }
}
