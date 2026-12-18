import { randomUUID } from "node:crypto";
import {
  type AttentionItem,
  type AttentionItemType,
  attentionItemTypeSchema,
} from "../../shared/attention-protocol.js";
import type { DeskSendMessageBody, DeskSendMessageResponse } from "../../shared/http.js";
import {
  type RunFailure,
  type SessionKind,
  type Topic,
  type UserMessage,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
} from "../../shared/session-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import { abortLiveHandleFromLifecycle, type ScopedLiveHandles } from "../infra/live-handles.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";

import { teardownSandboxDirsSafe } from "../workspace/snapshot-operations.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import {
  AttentionPolicy,
  DispatchPolicy,
  type ReceiptAttentionPayload,
  sealRoleKind,
} from "./session-policies.js";
import { TurnKernel } from "./session-settlement.js";
import type { SkillAssignmentTracker } from "./session-skills.js";
import type { SessionStore } from "./session-store.js";
import type { OpaqueRoleKind, SessionEnvironment } from "./session-types.js";

type WorkerLifecycleReason =
  | "worker_stop"
  | "coworker_dismiss"
  | "discard_fork"
  | "rewind_files_only"
  | "rewind_context_cut"
  | "rewind_cascade_child"
  | "human_preempt"
  | "startup_orphan"
  | "watchdog_stall"
  | "workflow_cancel"
  | "workflow_startup_abort";

interface WorkerLifecyclePolicy {
  readonly failRunningReason: RunFailure | null;
  readonly nextWorkerState: WorkerState | null;
  readonly resetAutoRetry: boolean;
  readonly clearQueuedHumanTurns: boolean;
  readonly clearTodos: boolean;
  readonly cascadeChildren: boolean;
  readonly dismissAttentionTypes: readonly AttentionItemType[];
  readonly dropOwnedSnapshots: boolean;
  readonly dismissCoworkerRow: boolean;
  readonly releaseSkillSession: boolean;
  readonly abortReason: string | null;
  readonly childAbortReason: string | null;
}

interface WorkerLifecycleEffects {
  readonly fence: EpochFenceToken;
  readonly affectedThreadIds: readonly string[];
  readonly childThreadIds: readonly string[];
  readonly dismissedAttentionCount: number;
  readonly droppedSnapshotIds: readonly string[];
  readonly droppedMemories: number;
  readonly sandboxDirsToCleanup: readonly string[];
  readonly abortTargets: ReadonlyArray<{
    readonly threadId: string;
    readonly reason: string;
  }>;
  readonly skillThreadsToRelease: readonly string[];
}

const ALL_WORKER_ATTENTION_TYPES: readonly AttentionItemType[] = Object.freeze([
  ...attentionItemTypeSchema.options,
]);

const REWIND_AND_SETTLE_ATTENTION_TYPES: readonly AttentionItemType[] = Object.freeze([
  "STALLED_OR_ERROR",
  "READY_FOR_REVIEW",
  "NEED_DECISION",
]);

/**
 * Exhaustive single source of truth for multi-path Worker/Coworker lifecycle transitions.
 * Adding a new lifecycle reason or cleanup dimension forces compile-time review across all entries.
 */
const WORKER_LIFECYCLE_POLICIES = Object.freeze({
  worker_stop: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "paused",
    resetAutoRetry: false,
    clearQueuedHumanTurns: true,
    clearTodos: false,
    cascadeChildren: true,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: "worker_stopped",
    childAbortReason: "parent_worker_stopped",
  }),
  coworker_dismiss: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "paused",
    resetAutoRetry: true,
    clearQueuedHumanTurns: true,
    clearTodos: true,
    cascadeChildren: true,
    dismissAttentionTypes: ALL_WORKER_ATTENTION_TYPES,
    dropOwnedSnapshots: true,
    dismissCoworkerRow: true,
    releaseSkillSession: true,
    abortReason: "coworker_dismissed",
    childAbortReason: "parent_coworker_dismissed",
  }),
  discard_fork: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "paused",
    resetAutoRetry: true,
    clearQueuedHumanTurns: true,
    clearTodos: true,
    cascadeChildren: true,
    dismissAttentionTypes: ALL_WORKER_ATTENTION_TYPES,
    dropOwnedSnapshots: true,
    dismissCoworkerRow: true,
    releaseSkillSession: true,
    abortReason: "fork_discarded",
    childAbortReason: "parent_fork_discarded",
  }),
  rewind_files_only: Object.freeze({
    failRunningReason: null,
    nextWorkerState: null,
    resetAutoRetry: false,
    clearQueuedHumanTurns: false,
    clearTodos: false,
    cascadeChildren: false,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: null,
    childAbortReason: null,
  }),
  rewind_context_cut: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: null,
    resetAutoRetry: true,
    clearQueuedHumanTurns: true,
    clearTodos: true,
    cascadeChildren: false,
    dismissAttentionTypes: REWIND_AND_SETTLE_ATTENTION_TYPES,
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: null,
    childAbortReason: null,
  }),
  rewind_cascade_child: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "paused",
    resetAutoRetry: true,
    clearQueuedHumanTurns: true,
    clearTodos: true,
    cascadeChildren: false,
    dismissAttentionTypes: REWIND_AND_SETTLE_ATTENTION_TYPES,
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: true,
    abortReason: "checkpoint_rewound",
    childAbortReason: null,
  }),
  human_preempt: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "running",
    resetAutoRetry: true,
    clearQueuedHumanTurns: false,
    clearTodos: false,
    cascadeChildren: false,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: "preempted_by_human",
    childAbortReason: null,
  }),
  startup_orphan: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: null,
    resetAutoRetry: false,
    clearQueuedHumanTurns: true,
    clearTodos: false,
    cascadeChildren: false,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: null,
    childAbortReason: null,
  }),
  watchdog_stall: Object.freeze({
    failRunningReason: "timeout",
    nextWorkerState: null,
    resetAutoRetry: false,
    clearQueuedHumanTurns: false,
    clearTodos: false,
    cascadeChildren: false,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: null,
    childAbortReason: null,
  }),
  workflow_cancel: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "paused",
    resetAutoRetry: true,
    clearQueuedHumanTurns: true,
    clearTodos: false,
    cascadeChildren: true,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: true,
    abortReason: "workflow_cancelled",
    childAbortReason: "workflow_cancelled",
  }),
  workflow_startup_abort: Object.freeze({
    failRunningReason: "interrupted",
    nextWorkerState: "paused",
    resetAutoRetry: true,
    clearQueuedHumanTurns: true,
    clearTodos: false,
    cascadeChildren: true,
    dismissAttentionTypes: [],
    dropOwnedSnapshots: false,
    dismissCoworkerRow: false,
    releaseSkillSession: false,
    abortReason: null,
    childAbortReason: null,
  }),
} satisfies Record<WorkerLifecycleReason, WorkerLifecyclePolicy>);

function dismissWorkerAttentionTypesInTx(
  store: Pick<SessionStore, "resolveOpenAttentionForWorker">,
  workerId: string,
  types: readonly AttentionItemType[],
  status: "resolved" | "dismissed" = "dismissed",
): number {
  let count = 0;
  for (const type of types) {
    count += store.resolveOpenAttentionForWorker(workerId, type, status);
  }
  return count;
}

function resetSingleThreadByPolicyInTx(
  store: SessionStore,
  threadId: string,
  policy: WorkerLifecyclePolicy,
): EpochFenceToken {
  return store.resetWorkerExecutionInTx(threadId, {
    ...(policy.failRunningReason ? { failRunningReason: policy.failRunningReason } : {}),
    ...(policy.resetAutoRetry ? { resetAutoRetry: true } : {}),
    ...(policy.nextWorkerState ? { nextWorkerState: policy.nextWorkerState } : {}),
    ...(policy.clearQueuedHumanTurns ? { clearQueuedHumanTurns: true } : {}),
    ...(policy.clearTodos ? { clearTodos: true } : {}),
  });
}

function dropOwnedSnapshotsForThreadsInTx(
  store: SessionStore,
  snapshots: SnapshotStore | undefined,
  topicId: string | null,
  ownedThreadIds: ReadonlySet<string>,
  explicitSnapshotId: string | null | undefined,
): { droppedIds: string[]; sandboxDirs: string[]; droppedMemories: number } {
  if (!snapshots) return { droppedIds: [], sandboxDirs: [], droppedMemories: 0 };
  const candidateIds = new Set<string>();
  if (explicitSnapshotId) candidateIds.add(explicitSnapshotId);
  for (const tid of ownedThreadIds) {
    const activeSnapId = store.getWorkerSession(tid)?.activeSnapshotId;
    if (activeSnapId) candidateIds.add(activeSnapId);
  }
  const parentBySnap = new Map<string, string | null>();
  if (topicId) {
    for (const snap of snapshots.listByTopic(topicId, { limit: 200 })) {
      parentBySnap.set(snap.id, snap.parentSnapshotId);
      if (
        snap.ownerThreadId !== null &&
        ownedThreadIds.has(snap.ownerThreadId) &&
        snap.status !== "promoted" &&
        snap.status !== "dropped"
      ) {
        candidateIds.add(snap.id);
      }
    }
  }
  const droppedSet = new Set<string>();
  const sandboxSet = new Set<string>();
  let droppedMemories = 0;
  for (const sid of candidateIds) {
    const parentId = parentBySnap.get(sid);
    if (parentId && candidateIds.has(parentId)) continue;
    const res = snapshots.dropSubtreeInTx(sid);
    for (const id of res.droppedIds) droppedSet.add(id);
    for (const dir of res.sandboxDirs) sandboxSet.add(dir);
    droppedMemories += res.droppedMemories;
  }
  return {
    droppedIds: [...droppedSet],
    sandboxDirs: [...sandboxSet],
    droppedMemories,
  };
}

function applyWorkerLifecycleInTx(
  store: SessionStore,
  workerId: string,
  reason: WorkerLifecycleReason,
  options?: {
    readonly explicitSnapshotId?: string | null;
    readonly snapshots?: SnapshotStore | undefined;
  },
): WorkerLifecycleEffects {
  const policy = WORKER_LIFECYCLE_POLICIES[reason];
  const target = store.getWorkerSession(workerId);
  const fence = resetSingleThreadByPolicyInTx(store, workerId, policy);
  const childThreadIds = policy.cascadeChildren
    ? store.listSubagentSessionsByParent(workerId).map((child) => child.id)
    : [];
  for (const cid of childThreadIds) {
    resetSingleThreadByPolicyInTx(store, cid, policy);
  }

  const affectedThreadIds = [workerId, ...childThreadIds];
  let dismissedAttentionCount = 0;
  if (policy.dismissAttentionTypes.length > 0) {
    for (const tid of affectedThreadIds) {
      dismissedAttentionCount += dismissWorkerAttentionTypesInTx(
        store,
        tid,
        policy.dismissAttentionTypes,
        "dismissed",
      );
    }
  }

  const snapRes = policy.dropOwnedSnapshots
    ? dropOwnedSnapshotsForThreadsInTx(
        store,
        options?.snapshots,
        target?.topicId ?? null,
        new Set(affectedThreadIds),
        options?.explicitSnapshotId,
      )
    : { droppedIds: [], sandboxDirs: [], droppedMemories: 0 };

  if (policy.dismissCoworkerRow) {
    store.dismissCoworker(workerId);
  }

  const abortTargets: Array<{
    readonly threadId: string;
    readonly reason: string;
  }> = [];
  if (policy.abortReason) {
    abortTargets.push({ threadId: workerId, reason: policy.abortReason });
  }
  const childReason = policy.childAbortReason ?? policy.abortReason;
  if (childReason) {
    for (const cid of childThreadIds) {
      abortTargets.push({ threadId: cid, reason: childReason });
    }
  }

  return {
    fence,
    affectedThreadIds,
    childThreadIds,
    dismissedAttentionCount,
    droppedSnapshotIds: snapRes.droppedIds,
    droppedMemories: snapRes.droppedMemories,
    sandboxDirsToCleanup: snapRes.sandboxDirs,
    abortTargets,
    skillThreadsToRelease: policy.releaseSkillSession ? affectedThreadIds : [],
  };
}

interface WorkerLifecycleFlushDeps {
  readonly store: SessionStore;
  readonly liveHandles: ScopedLiveHandles;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
}

function runWorkerLifecycleSideEffects(
  ctx: Omit<WorkerLifecycleFlushDeps, "store">,
  effects: Pick<
    WorkerLifecycleEffects,
    "abortTargets" | "sandboxDirsToCleanup" | "skillThreadsToRelease"
  >,
): void {
  for (const target of effects.abortTargets) {
    abortLiveHandleFromLifecycle(ctx.liveHandles, target.threadId, new Error(target.reason));
  }
  if (effects.sandboxDirsToCleanup.length > 0) {
    teardownSandboxDirsSafe(effects.sandboxDirsToCleanup);
  }
  for (const tid of effects.skillThreadsToRelease) {
    ctx.skillSessions?.clearThread(tid);
  }
}

function flushWorkerLifecyclePostCommit(
  ctx: WorkerLifecycleFlushDeps,
  effects: Pick<
    WorkerLifecycleEffects,
    "abortTargets" | "sandboxDirsToCleanup" | "skillThreadsToRelease"
  >,
): void {
  ctx.store.afterCommit(() => runWorkerLifecycleSideEffects(ctx, effects));
}

type WorkerLifecycleContext = WorkerLifecycleFlushDeps & {
  readonly snapshots?: SnapshotStore | undefined;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
};

export function dismissCoworkerOp(
  ctx: WorkerLifecycleContext,
  workerId: string,
): { status: 200; workerSession: WorkerSession } | { status: 404; code: "worker_not_found" } {
  const res = teardownCoworkerLifecycleOp(ctx, {
    workerId,
    reason: "coworker_dismiss",
  });
  if (res.status !== 200) return { status: 404, code: "worker_not_found" };
  return { status: 200, workerSession: res.workerSession };
}

export function stopWorkerOp(
  ctx: WorkerLifecycleContext,
  workerId: string,
  options?: { allowPreemptHuman?: boolean },
):
  | { status: 200; workerSession: WorkerSession }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "worker_human_busy" } {
  const stopped = ctx.store.transaction(() => {
    const target = ctx.store.getWorkerSession(workerId);
    if (!target) {
      return {
        ok: false as const,
        status: 404 as const,
        code: "worker_not_found" as const,
      };
    }
    if (!options?.allowPreemptHuman && ctx.store.isHumanRunning(workerId)) {
      return {
        ok: false as const,
        status: 409 as const,
        code: "worker_human_busy" as const,
      };
    }
    const effects = applyWorkerLifecycleInTx(ctx.store, workerId, "worker_stop", {
      snapshots: ctx.snapshots,
    });
    const updated = ctx.store.getWorkerSession(workerId) ?? target;
    return { ok: true as const, effects, worker: updated };
  });
  if (!stopped.ok) {
    return stopped.status === 404
      ? { status: 404, code: "worker_not_found" }
      : { status: 409, code: "worker_human_busy" };
  }
  flushWorkerLifecyclePostCommit(ctx, stopped.effects);
  ctx.store.afterCommit(() => {
    for (const cid of stopped.effects.childThreadIds) {
      ctx.emitUpdate("worker_updated", {
        topicId: stopped.worker.topicId,
        threadId: cid,
        workerSessionId: cid,
      });
    }
    ctx.emitUpdate("worker_updated", {
      topicId: stopped.worker.topicId,
      threadId: stopped.worker.id,
      workerSessionId: stopped.worker.id,
    });
  });
  return { status: 200, workerSession: stopped.worker };
}

export function teardownCoworkerLifecycleOp(
  ctx: WorkerLifecycleContext,
  input: {
    readonly workerId: string;
    readonly reason: "coworker_dismiss" | "discard_fork";
    readonly requireActiveFork?: boolean;
  },
):
  | {
      status: 200;
      workerSession: WorkerSession;
      droppedSnapshotIds: string[];
      droppedMemories: number;
    }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "fork_not_active" } {
  const committed = ctx.store.transaction(() => {
    const target = ctx.store.getWorkerSession(input.workerId);
    if (target?.sessionKind !== "coworker") {
      return {
        ok: false as const,
        status: 404 as const,
        code: "worker_not_found" as const,
      };
    }
    const forkSnapshotId = target.activeSnapshotId;
    if (input.requireActiveFork && !forkSnapshotId) {
      return {
        ok: false as const,
        status: 409 as const,
        code: "fork_not_active" as const,
      };
    }
    const effects = applyWorkerLifecycleInTx(ctx.store, input.workerId, input.reason, {
      explicitSnapshotId: forkSnapshotId,
      snapshots: ctx.snapshots,
    });
    const dismissed = ctx.store.getWorkerSession(input.workerId) ?? target;
    const droppedSnapshotIds =
      effects.droppedSnapshotIds.length > 0
        ? [...effects.droppedSnapshotIds]
        : forkSnapshotId
          ? [forkSnapshotId]
          : [];
    return {
      ok: true as const,
      effects,
      worker: dismissed,
      droppedSnapshotIds,
    };
  });
  if (!committed.ok) {
    return committed.status === 409
      ? { status: 409, code: "fork_not_active" }
      : { status: 404, code: "worker_not_found" };
  }
  flushWorkerLifecyclePostCommit(ctx, committed.effects);
  ctx.store.afterCommit(() => {
    if (committed.effects.dismissedAttentionCount > 0 || input.reason === "coworker_dismiss") {
      ctx.emitUpdate("attention_updated", {
        topicId: committed.worker.topicId,
      });
    }
    ctx.emitUpdate("worker_updated", {
      topicId: committed.worker.topicId,
      threadId: committed.worker.id,
      workerSessionId: committed.worker.id,
    });
  });
  return {
    status: 200,
    workerSession: committed.worker,
    droppedSnapshotIds: committed.droppedSnapshotIds,
    droppedMemories: committed.effects.droppedMemories,
  };
}

function preemptThreadForHumanTurnInTx(
  store: SessionStore,
  threadId: string,
  isStructuredWorker: boolean,
  snapshots?: SnapshotStore,
): WorkerLifecycleEffects {
  if (isStructuredWorker) {
    return applyWorkerLifecycleInTx(store, threadId, "human_preempt", { snapshots });
  }
  store.failAllRunningRuns(threadId, "interrupted");
  store.mailbox.setAutoRetryCount(threadId, 0);
  const fence = store.mailbox.bumpAndMintFence(threadId);
  return {
    fence,
    affectedThreadIds: [threadId],
    childThreadIds: [],
    dismissedAttentionCount: 0,
    droppedSnapshotIds: [],
    droppedMemories: 0,
    sandboxDirsToCleanup: [],
    abortTargets: [{ threadId, reason: "preempted_by_human" }],
    skillThreadsToRelease: [],
  };
}

function reconcileStartupControlPlaneInTx(store: SessionStore): void {
  for (const controlThreadId of store.failOrphanControlRuns()) {
    store.mailbox.bumpThreadEpoch(controlThreadId);
  }
  store.mailbox.clearHumanTurns();
}

function collectDescendantThreadIds(
  allWorkers: readonly WorkerSession[],
  seedThreadIds: ReadonlySet<string>,
  checkpointCreatedAt: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  const descendants = new Set<string>();
  const queue: string[] = [...seedThreadIds];
  for (const w of allWorkers) {
    if (w.parentThreadId) {
      const bucket = childrenByParent.get(w.parentThreadId) ?? [];
      bucket.push(w.id);
      childrenByParent.set(w.parentThreadId, bucket);
    }
    if (w.depth >= 2 && w.workflowRunId === null && w.createdAt >= checkpointCreatedAt) {
      descendants.add(w.id);
      queue.push(w.id);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    for (const childId of childrenByParent.get(queue[head] as string) ?? []) {
      if (!descendants.has(childId)) {
        descendants.add(childId);
        queue.push(childId);
      }
    }
  }
  return [...descendants];
}

function collectCascadingRewindSubtreeInTx(
  store: SessionStore,
  snapshots: SnapshotStore | undefined,
  input: {
    readonly topicId: string;
    readonly checkpointCreatedAt: string;
    readonly rewoundThreadIds: readonly string[];
  },
): {
  droppedIds: string[];
  sandboxDirs: string[];
  droppedMemories: number;
  pausedThreadIds: string[];
} {
  const allWorkers = store.listWorkerSessions(input.topicId, {
    includeSubagents: true,
    includeDismissed: true,
  });
  const seedSet = new Set(input.rewoundThreadIds);
  const pausedThreadIds = collectDescendantThreadIds(
    allWorkers,
    seedSet,
    input.checkpointCreatedAt,
  );
  const descendantSet = new Set(pausedThreadIds);

  for (const tid of pausedThreadIds) {
    applyWorkerLifecycleInTx(store, tid, "rewind_cascade_child", { snapshots });
    store.updateWorkerSnapshotBinding(tid, { activeSnapshotId: null });
    store.tasks.setUndeliveredCompletion(tid, false);
  }

  if (!snapshots) {
    return { droppedIds: [], sandboxDirs: [], droppedMemories: 0, pausedThreadIds };
  }

  const allSnapshots = snapshots.listByTopic(input.topicId, {
    limit: 200,
  });
  const targetSnapshots = allSnapshots.filter((snap) => {
    if (snap.status === "dropped" || snap.status === "promoted") return false;
    if (snap.parentSnapshotId === null || snap.workflowRunId !== null) return false;
    const inTree =
      snap.ownerThreadId !== null &&
      (seedSet.has(snap.ownerThreadId) || descendantSet.has(snap.ownerThreadId));
    return snap.createdAt >= input.checkpointCreatedAt || inTree;
  });
  const targetIds = new Set(targetSnapshots.map((s) => s.id));
  const roots = targetSnapshots.filter((s) => !targetIds.has(s.parentSnapshotId ?? ""));

  const droppedIds: string[] = [];
  const sandboxDirs: string[] = [];
  let droppedMemories = 0;
  for (const root of roots) {
    const res = snapshots.dropSubtreeInTx(root.id);
    droppedIds.push(...res.droppedIds);
    sandboxDirs.push(...res.sandboxDirs);
    droppedMemories += res.droppedMemories;
  }
  return { droppedIds, sandboxDirs, droppedMemories, pausedThreadIds };
}

export function transitionWorkerLifecycle(
  deps: {
    readonly store: SessionStore;
    readonly snapshots?: SnapshotStore | undefined;
    readonly liveHandles?: ScopedLiveHandles | undefined;
    readonly skillSessions?: SkillAssignmentTracker | undefined;
  },
  workerId: string,
  reason:
    | "worker_stop"
    | "workflow_cancel"
    | "workflow_startup_abort"
    | "rewind_files_only"
    | "rewind_context_cut"
    | "watchdog_stall",
): { readonly dismissedAttentionCount: number } {
  return deps.store.transaction(() => {
    if (!deps.store.getWorkerSession(workerId)) {
      if (deps.liveHandles && reason === "workflow_cancel") {
        flushWorkerLifecyclePostCommit(
          {
            store: deps.store,
            liveHandles: deps.liveHandles,
            skillSessions: deps.skillSessions,
          },
          {
            abortTargets: [{ threadId: workerId, reason: "workflow_cancelled" }],
            sandboxDirsToCleanup: [],
            skillThreadsToRelease: [],
          },
        );
      }
      return { dismissedAttentionCount: 0 };
    }
    const effects = applyWorkerLifecycleInTx(deps.store, workerId, reason, {
      snapshots: deps.snapshots,
    });
    if (deps.liveHandles) {
      flushWorkerLifecyclePostCommit(
        {
          store: deps.store,
          liveHandles: deps.liveHandles,
          skillSessions: deps.skillSessions,
        },
        effects,
      );
    }
    return { dismissedAttentionCount: effects.dismissedAttentionCount };
  });
}

export function cascadeRewindSubagents(
  deps: {
    readonly store: SessionStore;
    readonly snapshots?: SnapshotStore | undefined;
    readonly liveHandles: ScopedLiveHandles;
    readonly skillSessions?: SkillAssignmentTracker | undefined;
  },
  input: {
    readonly topicId: string;
    readonly checkpointCreatedAt: string;
    readonly rewoundThreadIds: readonly string[];
  },
): {
  droppedIds: string[];
  sandboxDirs: string[];
  droppedMemories: number;
  pausedThreadIds: string[];
  flushPostRewindCleanup: () => void;
} {
  const dropped = deps.store.transaction(() =>
    collectCascadingRewindSubtreeInTx(deps.store, deps.snapshots, input),
  );
  const effects = {
    abortTargets: dropped.pausedThreadIds.map((threadId) => ({
      threadId,
      reason: "checkpoint_rewound",
    })),
    sandboxDirsToCleanup: dropped.sandboxDirs,
    skillThreadsToRelease: dropped.pausedThreadIds,
  };
  return {
    ...dropped,
    flushPostRewindCleanup: () => runWorkerLifecycleSideEffects(deps, effects),
  };
}

export function recordWorkerReceipt(
  store: SessionStore,
  workerSessionId: string,
  rawReceipt: unknown,
  options: {
    emitAttention?: boolean;
    extraPayload?: Partial<ReceiptAttentionPayload>;
  } = {},
): {
  worker: WorkerSession;
  receipt: WorkerReceipt;
  attentionItem?: AttentionItem;
} | null {
  const receipt = workerReceiptSchema.parse(rawReceipt);
  return store.transaction(() => {
    const nextState: WorkerState =
      receipt.status === "done"
        ? "done"
        : receipt.status === "waiting_user"
          ? "waiting_user"
          : "stalled";
    const worker = store.saveWorkerReceipt(workerSessionId, receipt, nextState);
    if (!worker) return null;

    const payload: ReceiptAttentionPayload = {
      status: receipt.status,
      summary: receipt.summary,
      ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
      ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
      ...(receipt.changedFiles?.length ? { changedFiles: receipt.changedFiles } : {}),
      ...(receipt.verification ? { verification: receipt.verification } : {}),
      ...(receipt.unverified ? { unverified: receipt.unverified } : {}),
      ...options.extraPayload,
    };
    const plan = AttentionPolicy.decideMutations({
      kind: "worker_receipt",
      receiptStatus: receipt.status,
      emitAttention: options.emitAttention,
      payload,
    });
    dismissWorkerAttentionTypesInTx(store, worker.id, plan.dismissTypes, "dismissed");
    if (!plan.create) {
      return { worker, receipt };
    }
    const attentionItem = store.createAttentionItem({
      ...plan.create,
      topicId: worker.topicId,
      workerSessionId: worker.id,
    });
    return { worker, receipt, attentionItem };
  });
}

export function getWorkerReceipt(
  store: SessionStore,
  workerSessionId: string,
): {
  workerSessionId: string;
  topicId: string;
  workerState: WorkerState;
  receipt: WorkerReceipt | null;
} | null {
  return store.transaction(() => {
    const worker = store.getWorkerSession(workerSessionId);
    if (!worker) return null;
    return {
      workerSessionId: worker.id,
      topicId: worker.topicId,
      workerState: worker.workerState,
      receipt: worker.lastReceipt,
    };
  }, "BEGIN");
}

export function touchTopicFocusLease(
  store: SessionStore,
  env: SessionEnvironment | NodeJS.ProcessEnv,
  topicId: string,
  nowMs = Date.now(),
): number {
  const expiresAt =
    nowMs + (parsePositiveIntEnv((env as NodeJS.ProcessEnv).DESK_FOCUS_LEASE_MS) ?? 120_000);
  store.transaction(() => {
    store.setTopicFocusLease(topicId, expiresAt);
  });
  return expiresAt;
}

function stageParentNoticeInTx(
  store: Pick<SessionStore, "mailbox" | "sessions">,
  notice: { targetThreadId?: string; dedupKey: string; update: DeskQueuedUpdate } | null,
): string | null {
  if (!notice) return null;
  const { dedupKey, update } = notice;
  const targetThreadId =
    notice.targetThreadId ?? store.sessions.resolveLiveTargetSessionId(update.targetSessionId);
  const existing = store.mailbox.getParentNoticeMeta(targetThreadId, dedupKey);
  const decision = TurnKernel.decideNoticeCoalescing(targetThreadId, existing, update);
  if (decision.action === "coalesce_noop") return null;
  store.mailbox.upsertParentNotice({
    targetThreadId,
    dedupKey,
    update,
    fingerprint: decision.fingerprint,
    wake: decision.wake,
  });
  return decision.wake ? targetThreadId : null;
}

export function enqueueParentNotice(
  ctx: {
    readonly store: SessionStore;
    isClosed?(): boolean;
    drainMailbox?(targetThreadId?: string): void;
  },
  dedupKey: string,
  update: DeskQueuedUpdate,
  explicitTargetThreadId?: string,
): void {
  if (ctx.isClosed?.() ?? false) return;
  const target = ctx.store.transaction(() =>
    stageParentNoticeInTx(ctx.store, {
      ...(explicitTargetThreadId !== undefined ? { targetThreadId: explicitTargetThreadId } : {}),
      dedupKey,
      update,
    }),
  );
  if (target && ctx.drainMailbox) {
    ctx.store.afterCommit(() => {
      if (!(ctx.isClosed?.() ?? false)) ctx.drainMailbox?.(target);
    });
  }
}

type AdmissionContext = {
  readonly store: SessionStore;
  readonly env?: SessionEnvironment | NodeJS.ProcessEnv | undefined;
  readonly liveHandles: ScopedLiveHandles;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly snapshots?: SnapshotStore | undefined;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  touchTopicFocusLease?(topicId: string, nowMs?: number): number;
};

interface AdmittedHumanTurn {
  threadId: string;
  roleKind: OpaqueRoleKind;
  runId: string;
  epoch: number;
  fence: EpochFenceToken;
  inputMessage: UserMessage;
  worker?: WorkerSession;
  topic?: Topic;
}

type InternalAdmissionOutcome =
  | { kind: "replay"; data: DeskSendMessageResponse }
  | { kind: "steered"; userMessage: UserMessage; worker: WorkerSession | null }
  | { kind: "queued"; userMessage: UserMessage; worker: WorkerSession | null }
  | ({ kind: "admitted" } & AdmittedHumanTurn)
  | {
      kind: "error";
      ok: false;
      status: 404 | 409;
      code: "thread_not_found" | "submission_conflict" | "thread_busy";
    };

export function steerWorkerOp(
  ctx: {
    readonly store: SessionStore;
    readonly liveHandles: ScopedLiveHandles;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  threadId: string,
  text: string,
) {
  return ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(threadId);
    if (!worker) return { ok: false, accepted: false, code: "worker_not_found" } as const;
    const run = ctx.store.getActiveRunInfo(threadId);
    if (run?.ownerKind === "human") {
      return { ok: false, accepted: false, code: "worker_human_busy" } as const;
    }
    if (
      !run ||
      worker.workerState !== "running" ||
      !ctx.liveHandles.trySteer(threadId, run.id, text)
    ) {
      return { ok: false, accepted: false, code: "worker_not_running" } as const;
    }
    const dispatcher = ctx.store.ensureSecretarySession();
    ctx.store.appendUserMessage(threadId, text, dispatcher.sessionKind);
    ctx.store.tasks.touchHeartbeat(threadId);
    ctx.store.touchRunHeartbeat(threadId);
    ctx.store.afterCommit(() => {
      ctx.emitUpdate("message_committed", {
        threadId,
        topicId: worker.topicId,
        workerSessionId: worker.id,
      });
    });
    return {
      ok: true,
      accepted: true,
      delivered: "steered",
      workerSessionId: threadId,
      workerState: worker.workerState,
    } as const;
  });
}

function applySteerOrQueueInTx(
  ctx: AdmissionContext,
  params: {
    threadId: string;
    submissionId: string;
    text: string;
    topicId?: string | undefined;
    steerRunId: string | undefined;
    workerBefore: WorkerSession | null;
  },
): InternalAdmissionOutcome {
  const { threadId, submissionId, text, topicId, workerBefore } = params;
  if (params.steerRunId && ctx.liveHandles.trySteer(threadId, params.steerRunId, text)) {
    const msgId = ctx.store.appendUserMessage(threadId, text, "user");
    const userMessage: UserMessage = {
      author: "user",
      senderKind: "user",
      id: msgId,
      text,
      createdAt: new Date().toISOString(),
    };
    if (workerBefore) ctx.store.tasks.touchHeartbeat(threadId);
    ctx.store.touchRunHeartbeat(threadId);
    ctx.store.mailbox.saveSteeredReceipt(threadId, submissionId, text, {
      userMessage,
      assistantMessage: null,
      workerSession: workerBefore,
      attentionItem: null,
      blockedToolAttempts: [],
    });
    return { kind: "steered", userMessage, worker: workerBefore };
  }
  const queuedMessage: UserMessage = {
    author: "user",
    senderKind: "user",
    id: `queued-${randomUUID()}`,
    text,
    createdAt: new Date().toISOString(),
  };
  ctx.store.mailbox.enqueueHumanTurn({
    threadId,
    submissionId,
    text,
    ...(topicId ? { topicId } : {}),
    message: queuedMessage,
  });
  ctx.store.mailbox.saveSteeredReceipt(threadId, submissionId, text, {
    userMessage: queuedMessage,
    assistantMessage: null,
    workerSession: workerBefore,
    attentionItem: null,
    blockedToolAttempts: [],
  });
  return { kind: "queued", userMessage: queuedMessage, worker: workerBefore };
}

function startAdmittedHumanTurnInTx(
  ctx: AdmissionContext,
  threadId: string,
  kind: SessionKind,
  submissionId: string,
  text: string,
): InternalAdmissionOutcome {
  const caps = DispatchPolicy.resolveCapabilities(kind);
  const lifecycle = preemptThreadForHumanTurnInTx(
    ctx.store,
    threadId,
    caps.recordStructuredReceipt,
    ctx.snapshots,
  );
  flushWorkerLifecyclePostCommit(ctx, lifecycle);
  const worker = caps.recordStructuredReceipt ? ctx.store.getWorkerSession(threadId) : null;
  const topic = worker ? ctx.store.getTopic(worker.topicId) : null;
  if (caps.recordStructuredReceipt) {
    if (!worker || !topic)
      return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
    ctx.store.tasks.touchHeartbeat(threadId);
  }
  const started = ctx.store.startRun({
    threadId,
    submissionId,
    userText: text,
    ownerKind: "human",
  });
  return {
    kind: "admitted",
    threadId,
    roleKind: sealRoleKind(kind),
    runId: started.runId,
    epoch: lifecycle.fence.expectedEpoch,
    fence: lifecycle.fence,
    inputMessage: started.inputMessage,
    ...(worker && topic ? { worker, topic } : {}),
  };
}

function resolveAdmissibleThreadKind(store: SessionStore, threadId: string): SessionKind | null {
  if (threadId === "secretary") store.ensureSecretarySession();
  const kind = store.getThreadKind(threadId);
  if (!kind) return null;
  if (kind === "coworker") {
    const worker = store.getWorkerSession(threadId);
    if (!worker || worker.dismissedAt !== null) return null;
  }
  return kind;
}

function evaluateHumanAdmissionInTx(
  ctx: AdmissionContext,
  threadId: string,
  options: DeskSendMessageBody,
): InternalAdmissionOutcome {
  const { submissionId, text } = options;
  const kind = resolveAdmissibleThreadKind(ctx.store, threadId);
  if (!kind) return { kind: "error", ok: false, status: 404, code: "thread_not_found" };
  const caps = DispatchPolicy.resolveCapabilities(kind);

  const existingRun = ctx.store.findRunBySubmission(threadId, submissionId);
  const steeredPrev = ctx.store.mailbox.getSteeredReceipt(threadId, submissionId);
  const existingText = existingRun?.inputMessage.text ?? steeredPrev?.text ?? null;
  const activeRun = ctx.store.getActiveRunInfo(threadId);
  const liveEntry = ctx.liveHandles.get(threadId);
  const liveActive = Boolean(
    liveEntry && liveEntry.runId === activeRun?.id && !liveEntry.signal.aborted,
  );
  const workerBefore = caps.recordStructuredReceipt ? ctx.store.getWorkerSession(threadId) : null;

  const decision = TurnKernel.decideHumanAdmission(
    {
      threadExists: true,
      threadId,
      sessionKind: kind,
      topicId: workerBefore?.topicId ?? options.topicId ?? null,
      currentEpoch: ctx.store.mailbox.getThreadEpoch(threadId),
      activeRun: activeRun ? { runId: activeRun.id, ownerKind: activeRun.ownerKind } : null,
      hasLiveHandle: liveActive,
      canSteerLive: Boolean(liveActive && liveEntry?.canSteer),
      existingSubmissionText: existingText,
    },
    {
      submissionId,
      text,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.topicId ? { preferredTopicId: options.topicId } : {}),
    },
  );

  if (decision.kind === "not_found" || decision.kind === "conflict" || decision.kind === "busy") {
    return { kind: "error", ok: false, status: decision.status, code: decision.code };
  }
  if (decision.kind === "replay") {
    if (existingRun) {
      return {
        kind: "replay",
        data: {
          userMessage: existingRun.inputMessage,
          assistantMessage: existingRun.assistantMessage,
          workerSession: workerBefore,
          attentionItem: null,
          blockedToolAttempts: [],
        },
      };
    }
    if (steeredPrev) return { kind: "replay", data: steeredPrev.response };
    return { kind: "error", ok: false, status: 409, code: "submission_conflict" };
  }
  if (decision.kind === "steered_live" || decision.kind === "queued_turn") {
    return applySteerOrQueueInTx(ctx, {
      threadId,
      submissionId,
      text,
      topicId: options.topicId,
      steerRunId: decision.kind === "steered_live" ? activeRun?.id : undefined,
      workerBefore,
    });
  }
  return startAdmittedHumanTurnInTx(ctx, threadId, kind, submissionId, text);
}

export function admitHumanMessage(
  ctx: AdmissionContext,
  threadId: string,
  body: DeskSendMessageBody,
) {
  const admission = ctx.store.transaction(() => evaluateHumanAdmissionInTx(ctx, threadId, body));
  if (admission.kind === "error") return admission;
  if (admission.kind === "replay") {
    return { ok: true, delivered: "replay", response: admission.data } as const;
  }
  const { worker } = admission;
  ctx.store.afterCommit(() => {
    if (worker) {
      if (ctx.touchTopicFocusLease) ctx.touchTopicFocusLease(worker.topicId);
      else touchTopicFocusLease(ctx.store, ctx.env ?? {}, worker.topicId);
    }
    if (admission.kind === "steered") {
      ctx.emitUpdate("message_committed", {
        threadId,
        ...(worker ? { topicId: worker.topicId, workerSessionId: worker.id } : {}),
      });
    }
  });
  const response: DeskSendMessageResponse = {
    userMessage: admission.kind === "admitted" ? admission.inputMessage : admission.userMessage,
    assistantMessage: null,
    workerSession: worker ?? null,
    attentionItem: null,
    blockedToolAttempts: [],
  };
  return admission.kind === "admitted"
    ? ({ ok: true, delivered: "started", response, admitted: admission } as const)
    : ({ ok: true, delivered: admission.kind, response } as const);
}

export function reconcileOrphansOnStartupOp(ctx: {
  readonly store: SessionStore;
  readonly workspace?:
    | {
        reconcileStartup(
          workspacePaths: readonly (string | null)[],
          sandboxDirsToCleanup: readonly (string | null | undefined)[],
        ): void;
      }
    | undefined;
  readonly workflows?:
    | {
        reconcileOnStartupInTx(
          store: SessionStore,
          snapshots?: SnapshotStore,
        ): {
          readonly handledWorkerIds: ReadonlySet<string>;
          readonly sandboxDirs: readonly string[];
        };
      }
    | undefined;
  readonly snapshots?: SnapshotStore | undefined;
}): void {
  let workspacePaths: Array<string | null> = [];
  let workflowSandboxDirs: readonly string[] = [];
  ctx.store.transaction(() => {
    reconcileStartupControlPlaneInTx(ctx.store);
    const wfReconciled = ctx.workflows
      ? ctx.workflows.reconcileOnStartupInTx(ctx.store, ctx.snapshots)
      : { handledWorkerIds: new Set<string>(), sandboxDirs: [] as string[] };
    workflowSandboxDirs = wfReconciled.sandboxDirs;
    workspacePaths = ctx.store.listTopics().map((t) => t.workspacePath);
    const orphans = ctx.store
      .listOrphanRunningWorkers()
      .filter((o) => !wfReconciled.handledWorkerIds.has(o.worker.id));
    if (orphans.length === 0) return;
    for (const orphan of orphans) {
      applyWorkerLifecycleInTx(ctx.store, orphan.worker.id, "startup_orphan", {
        snapshots: ctx.snapshots,
      });
      const summary = `服务重启导致「${orphan.topicTitle}」后台任务中断，已安全收口，请确认是否重派。`;
      const receipt = workerReceiptSchema.parse({
        status: "interrupted",
        summary,
        blocker: "restart_interrupted",
      });
      ctx.store.saveWorkerReceipt(orphan.worker.id, receipt, "stalled");
      const existingOpen = ctx.store.findOpenAttentionForWorker(
        orphan.worker.id,
        "STALLED_OR_ERROR",
        "restart_interrupted",
      );
      if (!existingOpen) {
        ctx.store.createAttentionItem({
          type: "STALLED_OR_ERROR",
          topicId: orphan.worker.topicId,
          workerSessionId: orphan.worker.id,
          payload: {
            status: "interrupted",
            summary,
            blocker: "restart_interrupted",
            ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
          },
        });
      }
      stageParentNoticeInTx(ctx.store, {
        dedupKey: `worker:${orphan.worker.id}`,
        update: {
          kind: "worker_interrupted",
          wakeSecretary: true,
          targetSessionId: orphan.worker.parentThreadId ?? "secretary",
          topicId: orphan.worker.topicId,
          topicTitle: orphan.topicTitle,
          workerSessionId: orphan.worker.id,
          workerName: orphan.worker.name,
          summary,
          blocker: "restart_interrupted",
          retryBudget: 0,
          ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
          timestamp: new Date().toISOString(),
        },
      });
    }
  });
  if (ctx.workspace) {
    ctx.workspace.reconcileStartup(workspacePaths, workflowSandboxDirs);
  } else if (workflowSandboxDirs.length > 0) {
    teardownSandboxDirsSafe(workflowSandboxDirs);
  }
}
