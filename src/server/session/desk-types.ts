import type { CreateTopicBody, DeskTopicView } from "../../shared/http.js";
import type {
  DeskSseEventName,
  DeskUpdateReason,
  RunOwnerKind,
  SessionKind,
} from "../../shared/session-protocol.js";
import type { PublicSkillMeta } from "../../shared/skill-protocol.js";
import type { DeskEventBus, DeskSseDataMap } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import type { ScopedLiveHandles } from "../infra/live-handles.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type { MemoryStore } from "../memory/memory.js";
import type { ScheduleStore } from "../schedule/schedule-store.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import type { WorkspaceEngine } from "../workspace/workspace-engine.js";
import type { AgentTurnDriver } from "./driver-port.js";
import type { RunWatchdogLimits } from "./run-watchdog.js";
import type { SessionStore } from "./session-store.js";
import {
  type ActivateSkillResult,
  type DiscoveredSkillMeta,
  type FrozenSkillCatalog,
  SkillPolicy,
} from "./skill-policy.js";
export interface TurnToolBindingTurnMeta {
  readonly threadId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly turnFence: EpochFenceToken;
  readonly inputText: string;
  readonly inputMessageId: string | null;
}

declare const OPAQUE_ROLE_BRAND: unique symbol;

/**
 * Compile-time opaque role token hiding SessionKind string literals from SessionTurnEngine
 * so engine execution cannot branch on "secretary" | "coworker" | "subagent".
 */
export interface OpaqueRoleKind {
  readonly [OPAQUE_ROLE_BRAND]: unknown;
}

export function sealRoleKind(kind: SessionKind): OpaqueRoleKind {
  return kind as unknown as OpaqueRoleKind;
}

export function unsealRoleKind(roleKind: OpaqueRoleKind): SessionKind {
  return roleKind as unknown as SessionKind;
}

export interface SkillAssignmentTracker {
  assignSkills(threadId: string, skills: readonly string[] | undefined): readonly string[];
  getAssignedSkills(threadId: string): readonly string[];
  clearThread(threadId: string): void;
  prepareControlTurn?(input: {
    readonly threadId: string;
    readonly workspaceRoots: readonly string[];
  }): {
    readonly availableSkillsXml?: string;
    readonly loadedSkills?: readonly DiscoveredSkillMeta[];
  };
  prepareDataTurn?(input: {
    readonly threadId: string;
    readonly executionRootDir: string | null;
    readonly topicWorkspacePath: string | null;
    readonly explicitSkills: readonly string[] | null;
  }): {
    readonly skillCatalog: FrozenSkillCatalog | undefined;
    readonly activatedGlobalSkillDirs: Set<string>;
    readonly promptFields: {
      readonly availableSkillsXml?: string;
      readonly loadedSkills?: readonly DiscoveredSkillMeta[];
      readonly activatedGlobalSkillDirs: Set<string>;
    };
  };
  activateSkill?(input: {
    readonly catalog?: FrozenSkillCatalog | undefined;
    readonly name: string;
    readonly resourcePath?: string | undefined;
    readonly activatedGlobalSkillDirs?: Set<string> | undefined;
  }): ActivateSkillResult;
  listSessionSkills?(input: {
    readonly plane: "control" | "data";
    readonly workspaceRoot: string | null;
  }): readonly PublicSkillMeta[];
}

export function createInMemorySkillAssignmentTracker(): SkillAssignmentTracker {
  const assignedByThread = new Map<string, readonly string[]>();
  return {
    assignSkills(threadId, skills) {
      const existing = assignedByThread.get(threadId);
      if (!skills || skills.length === 0) return existing ?? [];
      const merged = SkillPolicy.mergeSkillNames(existing, skills);
      if (merged.length > 0) assignedByThread.set(threadId, merged);
      return merged;
    },
    getAssignedSkills(threadId) {
      return assignedByThread.get(threadId) ?? [];
    },
    clearThread(threadId) {
      assignedByThread.delete(threadId);
    },
  };
}

export const MAX_CALLBACK_AUTO_RETRIES = 1;

export function resolveMaxCallbackAutoRetries(env: NodeJS.ProcessEnv): number {
  return parsePositiveIntEnv(env.DESK_MAX_AUTO_RETRIES) ?? MAX_CALLBACK_AUTO_RETRIES;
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
  readonly store: SessionStore;
  readonly driver: AgentTurnDriver;
  readonly events: DeskEventBus;
  readonly env: NodeJS.ProcessEnv;
  readonly globalMemoryDir: string | null;
  readonly defaultWorkspacesDir: string | null;
  readonly traceDir?: string | null | undefined;
  readonly liveHandles: ScopedLiveHandles;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  readonly workspace?: WorkspaceEngine | undefined;
  readonly snapshots?: SnapshotStore | undefined;
  readonly workflows?: WorkflowStore | undefined;
  readonly memory?: MemoryStore | undefined;
  readonly schedules?: ScheduleStore | undefined;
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
  onTurnSettled?(threadId: string, status: string): Promise<void> | void;
}
