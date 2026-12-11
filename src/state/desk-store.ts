import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type Checkpoint,
  type CheckpointKind,
  type EpochFenceToken,
  mintEpochFenceToken,
  type RunFailure,
  type SessionKind,
  type WorkerState,
} from "../contracts/index.js";
import {
  commitPreparedCheckpoint,
  deleteRewindJournal,
  explainProjectFile,
  getCheckpointById,
  listProjectCheckpoints,
  listRecentCheckpointSummariesForRelay,
  prepareCheckpointDiffAssets,
  previewCheckpointRewind,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "./checkpoints.js";
import {
  bumpThreadEpoch,
  getAutoRetryCount,
  getThreadEpoch,
  isThreadEpochCurrent,
  MailboxStore,
  resetAllAutoRetryCounts,
  setAutoRetryCount,
} from "./mailbox-store.js";
import {
  bindMemoriesToCheckpoint,
  createOwnerMemoryItem,
  deleteOwnerMemoryItem,
  getMemoryItemById,
  listActiveExperienceIndexForPrompt,
  listActiveRulesForPrompt,
  listMemoryItems,
  readMemoryItemForActor,
  revertAgentMemoryItem,
  SnapshotMemoryOps,
  searchMemoryItems,
  updateOwnerMemoryItem,
  upsertAgentMemoryItem,
} from "./memory.js";
import { syncGlobalMemoryMirrors, syncTopicMemoryMirrors } from "./memory-mirror.js";
import {
  listVisibleExperienceIndexForSnapshot,
  listVisibleMemoryItemsForSnapshot,
  readMemoryItemForSnapshot,
  searchMemoryItemsForSnapshot,
} from "./memory-visibility.js";
import { ReceiptStore } from "./receipt-store.js";
import { SessionStore } from "./session-store.js";
import { readSnapshotFileDiff } from "./snapshot-diff.js";
import { SnapshotStore } from "./snapshot-store.js";
import { buildStageLoopView } from "./stage-loop-view.js";
import {
  archiveStandaloneSessionRow,
  clearThreadHandoffBoundary,
  createStandaloneSessionRow,
  getStandaloneSessionRow,
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
  listStandaloneSessionRows,
  resolveLiveTargetSessionId,
  setThreadHandoffBoundary,
} from "./standalone-sessions.js";
import {
  ensureTaskMeta,
  getTaskMeta,
  listStalledTaskCandidates,
  listUndeliveredCompletedTasks,
  setTaskUndeliveredCompletion,
  touchTaskHeartbeat,
  updateTaskMeta,
} from "./task-meta.js";
import { TraceStore } from "./trace-store.js";
import { WorkflowStore } from "./workflow-store.js";
import type { WorkspaceManifestEntry } from "./workspace-fs.js";
import { applyStagedTreeFs, cleanupStageDir, prepareManifestTreeStage } from "./workspace-stage.js";

export type BoundDbModule<M> = {
  readonly [K in keyof M]: M[K] extends (db: DatabaseSync, ...args: infer A) => infer R
    ? (...args: A) => R
    : never;
};

function bindDbMethods<M extends object>(db: DatabaseSync, methods: M): Readonly<BoundDbModule<M>> {
  const bound: Record<string, (...args: unknown[]) => unknown> = {};
  for (const [key, fn] of Object.entries(methods)) {
    if (typeof fn !== "function") continue;
    const target = fn as (dbArg: DatabaseSync, ...rest: unknown[]) => unknown;
    bound[key] = (...args: unknown[]) => target(db, ...args);
  }
  return Object.freeze(bound) as unknown as Readonly<BoundDbModule<M>>;
}

const TASK_META_METHODS = Object.freeze({
  get: getTaskMeta,
  ensure: ensureTaskMeta,
  update: updateTaskMeta,
  touchHeartbeat: touchTaskHeartbeat,
  setUndeliveredCompletion: setTaskUndeliveredCompletion,
  listStalledCandidates: listStalledTaskCandidates,
  listUndeliveredCompleted: listUndeliveredCompletedTasks,
  buildStageLoopView,
});

const STANDALONE_SESSION_METHODS = Object.freeze({
  createStandalone: createStandaloneSessionRow,
  getStandalone: getStandaloneSessionRow,
  listStandalone: listStandaloneSessionRows,
  setHandoffBoundary: setThreadHandoffBoundary,
  clearHandoffBoundary: clearThreadHandoffBoundary,
  archiveStandalone: archiveStandaloneSessionRow,
  getHandoffContext: getThreadHandoffContext,
  resolveLiveTargetSessionId,
  listMessagesSinceHandoffBoundary,
});

const MEMORY_METHODS = Object.freeze({
  getById: getMemoryItemById,
  list: listMemoryItems,
  search: searchMemoryItems,
  readForActor: readMemoryItemForActor,
  listVisibleForSnapshot: listVisibleMemoryItemsForSnapshot,
  searchForSnapshot: searchMemoryItemsForSnapshot,
  readForSnapshot: readMemoryItemForSnapshot,
  listVisibleExperienceIndexForSnapshot,
  promoteForSnapshot: SnapshotMemoryOps.promoteForSnapshot,
  promoteForSnapshots: SnapshotMemoryOps.promoteForSnapshots,
  reparentForSnapshot: SnapshotMemoryOps.reparentForSnapshot,
  dropForSnapshots: SnapshotMemoryOps.dropForSnapshots,
  upsertAgent: upsertAgentMemoryItem,
  bindToCheckpoint: bindMemoriesToCheckpoint,
  createOwner: createOwnerMemoryItem,
  updateOwner: updateOwnerMemoryItem,
  deleteOwner: deleteOwnerMemoryItem,
  revertAgent: revertAgentMemoryItem,
  listActiveRulesForPrompt,
  listActiveExperienceIndexForPrompt,
  syncGlobalMirrors: syncGlobalMemoryMirrors,
  syncTopicMirrors: syncTopicMemoryMirrors,
});

const CHECKPOINT_METHODS = Object.freeze({
  commitPrepared: commitPreparedCheckpoint,
  getById: getCheckpointById,
  listForProject: listProjectCheckpoints,
  listRecentSummariesForRelay: listRecentCheckpointSummariesForRelay,
  explainFile: explainProjectFile,
  recordRewindJournal,
  deleteRewindJournal,
  rollForwardRewindJournals,
  previewRewind: previewCheckpointRewind,
});

const EPOCH_AND_RETRY_METHODS = Object.freeze({
  getThreadEpoch,
  bumpThreadEpoch,
  isThreadEpochCurrent,
  getAutoRetryCount,
  setAutoRetryCount,
  resetAllAutoRetryCounts,
});

export interface ResetWorkerExecutionOptions {
  readonly failRunningReason?: RunFailure;
  readonly resetAutoRetry?: boolean;
  readonly nextWorkerState?: WorkerState;
}

export interface PromoteSnapshotWithWalInput {
  readonly snapshotIds: readonly string[];
  readonly topicId: string;
  readonly workspacePath: string;
  readonly targetTree: Record<string, WorkspaceManifestEntry>;
  readonly currentManifest?: Record<string, WorkspaceManifestEntry>;
  readonly sourceSandboxDir?: string | null;
  readonly sourceSandboxDirs?: readonly string[];
  readonly checkpoint: {
    readonly taskId?: string | null;
    readonly parentSessionId?: string | null;
    readonly originMessageId?: string | null;
    readonly stage?: string | null;
    readonly kind?: CheckpointKind;
    readonly intentSummary: string;
    readonly decisionNotes?: string;
    readonly transcript?: unknown;
  };
}

export type PromoteSnapshotWithWalResult =
  | {
      readonly ok: true;
      readonly checkpoint: Checkpoint;
      readonly restoredFiles: string[];
      readonly postApplyManifest: Record<string, WorkspaceManifestEntry>;
      readonly promotedMemoryIds: string[];
      readonly supersededMemoryIds: string[];
      readonly sandboxDirsToCleanup: string[];
    }
  | { readonly ok: false; readonly code: "workspace_not_bound" | "manifest_missing" };

/**
 * Encapsulated state gateway ("Information Hiding" & "Poka-Yoke").
 * Keeps the raw `DatabaseSync` handle strictly private inside `src/state/` while auto-binding
 * sub-store modules without manual per-method forwarding boilerplate.
 */
export class DeskStore extends SessionStore {
  readonly mailbox;
  readonly tasks;
  readonly sessions;
  readonly memory;
  readonly checkpoints;
  readonly snapshots;
  readonly workflows;
  readonly receipts;
  readonly traces: TraceStore;
  private readonly rawDb: DatabaseSync;

  constructor(
    db: DatabaseSync,
    traceDir: string | null = null,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    super(db);
    this.rawDb = db;
    this.traces = new TraceStore(db, traceDir, env);

    const boundMailbox = bindDbMethods(db, MailboxStore);
    const boundEpochs = bindDbMethods(db, EPOCH_AND_RETRY_METHODS);
    this.mailbox = Object.freeze({
      ...boundMailbox,
      ...boundEpochs,
      bumpAndMintFence: (threadId: string): EpochFenceToken =>
        mintEpochFenceToken(threadId, bumpThreadEpoch(db, threadId)),
      isFenceCurrent: (fence: EpochFenceToken): boolean =>
        isThreadEpochCurrent(db, fence.threadId, fence.expectedEpoch),
    });

    this.tasks = bindDbMethods(db, TASK_META_METHODS);
    this.sessions = bindDbMethods(db, STANDALONE_SESSION_METHODS);
    this.memory = bindDbMethods(db, MEMORY_METHODS);
    this.checkpoints = bindDbMethods(db, CHECKPOINT_METHODS);
    const fallbackBlobDir = traceDir ?? env.DESK_WORKSPACES_DIR ?? null;
    const baseSnapshots = bindDbMethods(db, SnapshotStore);
    this.snapshots = Object.freeze({
      ...baseSnapshots,
      readFileDiff: (input: Omit<Parameters<typeof readSnapshotFileDiff>[1], "fallbackBlobDir">) =>
        readSnapshotFileDiff(db, { ...input, fallbackBlobDir }),
    });
    this.workflows = bindDbMethods(db, WorkflowStore);
    const baseReceipts = bindDbMethods(db, {
      listReplayReceipts: ReceiptStore.listReplayReceipts,
      getById: ReceiptStore.getReceiptById,
      detectStaleReads: ReceiptStore.detectStaleReads,
      listActivity: ReceiptStore.listActivity,
      computeSessionStats: ReceiptStore.computeSessionStats,
    });
    this.receipts = Object.freeze({
      ...baseReceipts,
      recordTurnExecutions: (
        input: Omit<Parameters<typeof ReceiptStore.recordTurnExecutions>[1], "fallbackBlobDir">,
      ) => ReceiptStore.recordTurnExecutions(db, { ...input, fallbackBlobDir }),
      inspect: (
        input: Parameters<typeof ReceiptStore.inspectReceipt>[1],
        workspacePath: string | null,
      ) => ReceiptStore.inspectReceipt(db, input, workspacePath, fallbackBlobDir),
      extractReadSetForThreads: (
        input: Omit<Parameters<typeof ReceiptStore.extractReadSetForThreads>[1], "fallbackBlobDir">,
      ) => ReceiptStore.extractReadSetForThreads(db, { ...input, fallbackBlobDir }),
    });
  }

  /**
   * Single canonical transactional reset for any Worker interruption, human takeover,
   * checkpoint rewind, startup crash recovery, or watchdog stall.
   * Ensures epoch fencing, pending ask-relay cancellation, active run settlement, and
   * retry counter cleanup never diverge across orchestration call sites.
   */
  resetWorkerExecutionInTx(
    workerId: string,
    options: ResetWorkerExecutionOptions = {},
  ): EpochFenceToken {
    const fence = this.mailbox.bumpAndMintFence(workerId);
    this.mailbox.cancelPendingWorkerAskRelays(workerId);
    if (options.failRunningReason) {
      this.failAllRunningRuns(workerId, options.failRunningReason);
    }
    if (options.resetAutoRetry) {
      this.mailbox.setAutoRetryCount(workerId, 0);
    }
    if (options.nextWorkerState) {
      this.updateWorkerState(workerId, options.nextWorkerState);
    }
    return fence;
  }

  dropSnapshotSubtreeInTx(rootSnapshotId: string): {
    droppedIds: string[];
    sandboxDirs: string[];
    droppedMemories: number;
  } {
    return this.transaction(() => {
      const { droppedIds, sandboxDirs } = SnapshotStore.markSubtreeDropped(
        this.rawDb,
        rootSnapshotId,
      );
      const droppedMemories = SnapshotMemoryOps.dropForSnapshots(this.rawDb, droppedIds);
      this.clearSnapshotBindings(droppedIds);
      return { droppedIds, sandboxDirs, droppedMemories };
    });
  }

  reparentSnapshotMemoryInTx(childSnapshotId: string, parentSnapshotId: string): number {
    return this.transaction(() =>
      SnapshotMemoryOps.reparentForSnapshot(this.rawDb, childSnapshotId, parentSnapshotId),
    );
  }

  private collectPromotionSandboxDirs(input: PromoteSnapshotWithWalInput): string[] {
    const dirs = new Set<string>();
    if (input.sourceSandboxDir) dirs.add(input.sourceSandboxDir);
    for (const dir of input.sourceSandboxDirs ?? []) {
      if (dir) dirs.add(dir);
    }
    for (const sid of input.snapshotIds) {
      const snap = SnapshotStore.getById(this.rawDb, sid);
      if (snap?.sandboxRelDir) dirs.add(snap.sandboxRelDir);
    }
    return [...dirs];
  }

  promoteSnapshotWithWal(input: PromoteSnapshotWithWalInput): PromoteSnapshotWithWalResult {
    const sourceSandboxDirs = this.collectPromotionSandboxDirs(input);
    const staged = prepareManifestTreeStage({
      workspacePath: input.workspacePath,
      targetTree: input.targetTree,
      ...(input.currentManifest ? { currentManifest: input.currentManifest } : {}),
      sourceSandboxDirs,
    });
    if (!staged.ok) return staged;
    const { plan } = staged;
    const journalId = randomUUID();
    const preparedCp = prepareCheckpointDiffAssets({
      topicId: input.topicId,
      workspacePath: input.workspacePath,
      blobSourceDir: input.workspacePath,
      baselineManifest: plan.currentManifest,
      currentManifest: plan.targetTree,
      taskId: input.checkpoint.taskId ?? null,
      parentSessionId: input.checkpoint.parentSessionId ?? null,
      originMessageId: input.checkpoint.originMessageId ?? null,
      stage: input.checkpoint.stage ?? null,
      kind: input.checkpoint.kind ?? "task_complete",
      intentSummary: input.checkpoint.intentSummary,
      ...(input.checkpoint.decisionNotes !== undefined
        ? { decisionNotes: input.checkpoint.decisionNotes }
        : {}),
      ...(input.checkpoint.transcript !== undefined
        ? { transcript: input.checkpoint.transcript }
        : {}),
    });

    const sandboxDirsToCleanup: string[] = [];
    let promotedMemoryIds: string[] = [];
    let supersededMemoryIds: string[] = [];
    try {
      this.transaction(() => {
        commitPreparedCheckpoint(this.rawDb, preparedCp);
        recordRewindJournal(this.rawDb, {
          id: journalId,
          topicId: input.topicId,
          checkpointId: preparedCp.id,
          stageDir: plan.stageDir,
          payload: {
            stagedWrites: plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
            })),
            toDelete: plan.toDelete,
          },
        });
        for (const sid of input.snapshotIds) {
          const existing = SnapshotStore.getById(this.rawDb, sid);
          if (existing?.sandboxRelDir) sandboxDirsToCleanup.push(existing.sandboxRelDir);
          SnapshotStore.markStatus(this.rawDb, sid, "promoted", { clearSandboxRelDir: true });
        }
        const mem = SnapshotMemoryOps.promoteForSnapshots(
          this.rawDb,
          input.snapshotIds,
          preparedCp.id,
        );
        promotedMemoryIds = mem.promotedIds;
        supersededMemoryIds = mem.supersededIds;
        this.clearSnapshotBindings(input.snapshotIds);
      });
    } catch (err) {
      cleanupStageDir(plan.stageDir);
      throw err;
    }

    const applied = applyStagedTreeFs(plan);
    deleteRewindJournal(this.rawDb, journalId);
    return {
      ok: true,
      checkpoint: preparedCp,
      restoredFiles: applied.restoredFiles,
      postApplyManifest: applied.postApplyManifest,
      promotedMemoryIds,
      supersededMemoryIds,
      sandboxDirsToCleanup,
    };
  }

  /**
   * Resolves the admissible `SessionKind` for an incoming signal without leaking role-literal
   * checks into role-colorblind session-engine modules.
   */
  resolveAdmissibleThreadKind(threadId: string): SessionKind | null {
    if (threadId === "secretary") {
      this.ensureSecretarySession();
    }
    const kind = this.getThreadKind(threadId);
    if (!kind) return null;
    if (kind === "standalone") {
      const standalone = getStandaloneSessionRow(this.rawDb, threadId);
      if (!standalone || standalone.archivedAt) return null;
    }
    return kind;
  }
}
