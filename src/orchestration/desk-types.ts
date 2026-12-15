import type {
  AgentTurnDriver,
  AttachmentCasPort,
  CreateTopicBody,
  DeskQueuedUpdate,
  DeskSseEventName,
  DeskTopicView,
  DeskUpdateReason,
  RunOwnerKind,
  ScheduleExternalProbePort,
  SkillRuntimePort,
  WorkspaceToolHooks,
} from "../contracts/index.js";
import type { DeskStore } from "../state/desk-store.js";
import type { DeskEventBus, DeskSseDataMap } from "./desk-events.js";
import type { LiveHandleRegistry } from "./live-handles.js";
import type { RunWatchdogLimits } from "./run-watchdog.js";
import type { SkillSessionManager } from "./skill-sessions.js";

export const MAX_CALLBACK_AUTO_RETRIES = 1;

export function resolveMaxCallbackAutoRetries(env: NodeJS.ProcessEnv): number {
  return parsePositiveIntEnv(env.DESK_MAX_AUTO_RETRIES) ?? MAX_CALLBACK_AUTO_RETRIES;
}

export function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveWatchdogLimitsFromEnv(
  env: NodeJS.ProcessEnv,
): RunWatchdogLimits | undefined {
  const idleMs = parsePositiveIntEnv(env.DESK_WORKER_IDLE_MS);
  const hardMs = parsePositiveIntEnv(env.DESK_WORKER_HARD_TIMEOUT_MS);
  return {
    idleWindowMs: {
      ...(idleMs !== undefined
        ? { idle_model: idleMs, idle_text: idleMs, idle_tool: idleMs }
        : { idle_tool: 25_000 }),
    },
    ...(hardMs !== undefined
      ? {
          runTimeoutMs: hardMs,
          maxRunTimeoutMs: hardMs,
          chainTimeoutMs: hardMs,
        }
      : {}),
  };
}

export interface DeskRuntimeContext {
  readonly store: DeskStore;
  readonly driver: AgentTurnDriver;
  readonly events: DeskEventBus;
  readonly env: NodeJS.ProcessEnv;
  readonly globalMemoryDir: string | null;
  readonly defaultWorkspacesDir: string | null;
  readonly liveHandles: LiveHandleRegistry;
  readonly workspaceHooks?: WorkspaceToolHooks | undefined;
  readonly skillRuntime?: SkillRuntimePort | undefined;
  readonly skillSessions?: SkillSessionManager | undefined;
  readonly attachments?: AttachmentCasPort | undefined;
  readonly externalProbe?: ScheduleExternalProbePort | undefined;
  createTopic(input: CreateTopicBody): DeskTopicView;
  isClosed(): boolean;
  readWatchdogLimits(): RunWatchdogLimits | undefined;
  touchTopicFocusLease(topicId: string, nowMs?: number): number;
  emitUpdate(
    reason: DeskUpdateReason,
    refs?: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
    },
  ): void;
  emitStreamEvent<Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]): void;
  enqueueParentNotice(dedupKey: string, update: DeskQueuedUpdate): void;
  drainMailbox(targetThreadId?: string): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
    options?: {
      readonly empiricalFollowUpAttempt?: number | undefined;
      readonly carriedChangedFiles?: readonly string[] | undefined;
      readonly carriedCheckpointId?: string | null | undefined;
    },
  ): Promise<void>;
  onTurnFinishedSync?(threadId: string, status: string): void;
  onTurnSettled?(threadId: string, status: string): Promise<void> | void;
}
