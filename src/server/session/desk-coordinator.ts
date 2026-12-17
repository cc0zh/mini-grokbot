import type { CreateTopicBody, DeskSendMessageBody, DeskTopicView } from "../../shared/http.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type { SqliteDatabase } from "../infra/sqlite-executor.js";
import type { TraceStore } from "../infra/trace-store.js";
import { settleForkedCoworkerTurnOp } from "../workspace/checkpoint-fork-operations.js";
import { touchTopicFocusLease } from "./desk-actions.js";
import {
  createInMemorySkillAssignmentTracker,
  type DeskRuntimeContext,
  resolveWatchdogLimitsFromEnv,
  type SkillAssignmentTracker,
  sessionEnvironment,
} from "./desk-types.js";
import type { AgentTurnDriver } from "./driver-port.js";
import { createTopicOp } from "./project-operations.js";
import { createSessionStore, type SessionStore } from "./session-store.js";
import { createSessionTurnEngine, type SessionTurnEngine } from "./session-turn-engine.js";
import { reconcileOrphansOnStartupOp } from "./startup-recovery.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import { TaskWatchdog } from "./task-watchdog.js";

type DeskOptions = Pick<
  DeskRuntimeContext,
  | "workspace"
  | "snapshots"
  | "workflows"
  | "memory"
  | "schedules"
  | "workspaceHooks"
  | "skillSessions"
  | "hasAttachment"
> & {
  readonly globalMemoryDir?: string | null;
  readonly defaultWorkspacesDir?: string | null;
  readonly traces?: TraceStore;
};

export class DeskCoordinator {
  readonly store: SessionStore;
  readonly events = new DeskEventBus();
  readonly ctx: DeskRuntimeContext & {
    readonly skillSessions: SkillAssignmentTracker;
  };
  private readonly liveHandles = new LiveHandleRegistry();
  private closed = false;
  private readonly taskWatchdog: TaskWatchdog;
  private readonly engine: SessionTurnEngine;

  constructor(
    db: SqliteDatabase,
    driver: AgentTurnDriver,
    env: NodeJS.ProcessEnv = process.env,
    options: DeskOptions = {},
  ) {
    const {
      globalMemoryDir = env.DESK_GLOBAL_MEMORY_DIR?.trim() || null,
      defaultWorkspacesDir = env.DESK_WORKSPACES_DIR?.trim() || null,
      workspace,
      snapshots = workspace?.snapshots,
      workflows,
      memory,
      schedules,
      skillSessions = createInMemorySkillAssignmentTracker(),
      hasAttachment,
      workspaceHooks,
      traces,
    } = options;
    this.store = createSessionStore(db, traces?.getTraceDir(), env);
    this.ctx = {
      store: this.store,
      driver,
      events: this.events,
      env: sessionEnvironment(env),
      globalMemoryDir,
      defaultWorkspacesDir,
      traces,
      liveHandles: this.liveHandles,
      workspaceHooks,
      hasAttachment,
      skillSessions,
      workspace,
      snapshots,
      workflows,
      memory,
      schedules,
      createTopic: (input) => this.createTopic(input),
      isClosed: () => this.closed,
      readWatchdogLimits: () => resolveWatchdogLimitsFromEnv(env),
      touchTopicFocusLease: (topicId, nowMs) =>
        touchTopicFocusLease(this.store, env, topicId, nowMs),
      emitUpdate: this.events.emitUpdate,
      emitStreamEvent: (event, data) => {
        if (!this.closed) this.events.publish(event, data);
      },
      drainMailbox: (targetThreadId) => this.engine.drainMailbox(targetThreadId),
      runGuarded: (label, fn) => this.runGuarded(label, fn),
      spawnDelegatedTurn: (workerSessionId, task, ownerKind, options) =>
        this.engine.spawnDelegatedTurn(workerSessionId, task, ownerKind, options),
      onTurnSettled: async (threadId, status) => {
        const handledBySubagent = await settleSubagentTurnOp(this.ctx, threadId, status);
        if (!handledBySubagent) {
          if (this.ctx.workspace) settleForkedCoworkerTurnOp(this.ctx, threadId);
          await this.ctx.workflows?.handleWorkerTurnSettled(this.ctx, threadId, status);
        }
      },
    };
    this.engine = createSessionTurnEngine(this.ctx);
    this.taskWatchdog = new TaskWatchdog(this.ctx, {
      pollIntervalMs: parsePositiveIntEnv(env.DESK_WATCHDOG_POLL_MS) ?? 15_000,
      stallThresholdMs: parsePositiveIntEnv(env.DESK_TASK_STALL_MS) ?? 120_000,
    });
    reconcileOrphansOnStartupOp(this.ctx);
    if (env.DESK_DISABLE_WATCHDOG !== "1") this.taskWatchdog.start();
    this.engine.drainMailbox();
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
      const { hasAttachment } = this.ctx;
      if (!hasAttachment || !rawAttachments.every(hasAttachment)) {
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
    this.ctx.workflows?.queue.close();
    this.liveHandles.abortAll(new Error("coordinator_stopped"));
  }
}
