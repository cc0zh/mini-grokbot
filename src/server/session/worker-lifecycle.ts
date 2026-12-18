import {
  type AttentionItem,
  type AttentionItemType,
  attentionItemTypeSchema,
  type DeskResolveAttentionDecision,
} from "../../shared/attention-protocol.js";
import type { RunFailure, WorkerSession, WorkerState } from "../../shared/session-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import { abortLiveHandleFromLifecycle } from "../infra/live-handles.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { SessionStore } from "./session-store.js";

export type WorkerLifecycleReason =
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
export const WORKER_LIFECYCLE_POLICIES = Object.freeze({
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

export function dismissWorkerAttentionTypesInTx(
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

export function applyWorkerLifecycleInTx(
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

export function flushWorkerLifecyclePostCommit(
  ctx: Pick<
    DeskRuntimeContext,
    "store" | "liveHandles" | "skillSessions" | "workspace" | "snapshots"
  >,
  effects: Pick<
    WorkerLifecycleEffects,
    "abortTargets" | "sandboxDirsToCleanup" | "skillThreadsToRelease"
  >,
): void {
  ctx.store.afterCommit(() => {
    for (const target of effects.abortTargets) {
      abortLiveHandleFromLifecycle(ctx.liveHandles, target.threadId, new Error(target.reason));
    }
    if (effects.sandboxDirsToCleanup.length > 0) {
      if (ctx.workspace) {
        ctx.workspace.teardownSandboxDirs(effects.sandboxDirsToCleanup);
      } else {
        ctx.snapshots?.teardownSandboxDirs(effects.sandboxDirsToCleanup);
      }
    }
    for (const tid of effects.skillThreadsToRelease) {
      ctx.skillSessions?.clearThread(tid);
    }
  });
}

type WorkerLifecycleContext = Pick<
  DeskRuntimeContext,
  "store" | "liveHandles" | "skillSessions" | "workspace" | "snapshots" | "emitUpdate"
>;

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

export function cancelFailedTurnAsksInTx(
  store: SessionStore,
  workerId: string,
  epoch: number,
): void {
  store.mailbox.cancelPendingWorkerAskRelays(workerId, epoch);
}

export function settleHumanAttentionAskRelayInTx(
  store: SessionStore,
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  resolvedAnswer?: string,
): number {
  if (item.type !== "NEED_DECISION") return 0;
  const answered = decision === "resolve";
  return store.mailbox.settleWorkerAskRelayByAttentionItem({
    attentionItemId: item.id,
    workerSessionId: item.workerSessionId,
    status: answered ? "answered" : "canceled",
    ...(answered && resolvedAnswer ? { answer: resolvedAnswer } : {}),
  });
}

export function resolveActiveParentForSubagentSettle(
  store: SessionStore,
  parentThreadId: string | null,
  fallbackParent: WorkerSession | null,
): WorkerSession | null {
  const liveParent =
    store.transaction(
      () => (parentThreadId ? store.getWorkerSession(parentThreadId) : null),
      "BEGIN",
    ) ?? fallbackParent;
  if (!liveParent || liveParent.dismissedAt !== null || liveParent.workerState === "paused") {
    return null;
  }
  return liveParent;
}

export function settleEphemeralSubagentInTx(store: SessionStore, childThreadId: string): void {
  store.mailbox.cancelPendingWorkerAskRelays(childThreadId);
  store.mailbox.clearHumanTurns(childThreadId);
  dismissWorkerAttentionTypesInTx(
    store,
    childThreadId,
    REWIND_AND_SETTLE_ATTENTION_TYPES,
    "dismissed",
  );
}

export function preemptThreadForHumanTurnInTx(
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

export function reconcileStartupControlPlaneInTx(store: SessionStore): void {
  for (const controlThreadId of store.failOrphanControlRuns()) {
    store.mailbox.bumpThreadEpoch(controlThreadId);
  }
  store.mailbox.clearHumanTurns();
}
