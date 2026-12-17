import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type EpochFenceToken, mintEpochFenceToken } from "../contracts/domain.js";
import type { RunFailure, SessionKind, WorkerState } from "../contracts/session-state.js";
import type { Checkpoint, CheckpointKind } from "../contracts/workspace-schemas.js";
import {
  readCheckpointTreeManifest,
  resolveCheckpointKeptMessageIds,
} from "./checkpoint-rewind-cut.js";
import {
  commitPreparedCheckpoint,
  deleteRewindJournal,
  explainProjectFile,
  getCheckpointById,
  listPendingRewindStageDirs,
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
  createOwnerMemoryItem,
  deleteOwnerMemoryItem,
  getMemoryItemById,
  listActiveRulesForPrompt,
  listMemoryItems,
  MemoryRecordOps,
  readMemoryItemForActor,
  recordCommittedExperienceItem,
  searchMemoryItems,
  updateOwnerMemoryItem,
} from "./memory.js";
import {
  clearMemoryTombstone,
  getMemoryFunnelStats,
  incrementMemoryFunnelStats,
  isMemoryTombstoned,
  listMemoryTombstones,
  MemoryCompactionLedger,
  recordMemoryTombstone,
} from "./memory-ledger.js";
import { syncGlobalMemoryMirrors, syncTopicMemoryMirrors } from "./memory-mirror.js";
import { collectInheritedReadSlices } from "./receipt-read-seeding.js";
import { ReceiptStore } from "./receipt-store.js";
import { SessionStore } from "./session-store.js";
import { listSnapshotFiles, readSnapshotFileDiff, readSnapshotFileRange } from "./snapshot-diff.js";
import { SnapshotStore } from "./snapshot-store.js";
import { buildStageLoopView, buildSubagentSummariesForParent } from "./stage-loop-view.js";
import {
  clearThreadHandoffBoundary,
  getThreadExecutionConfig,
  getThreadFrozenL1Memory,
  getThreadHandoffContext,
  getThreadInheritedFileReads,
  listMessagesSinceHandoffBoundary,
  mergeThreadInheritedFileReads,
  resolveLiveTargetSessionId,
  setThreadExecutionConfig,
  setThreadFrozenL1Memory,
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

const THREAD_SESSION_METHODS = Object.freeze({
  setHandoffBoundary: setThreadHandoffBoundary,
  clearHandoffBoundary: clearThreadHandoffBoundary,
  getHandoffContext: getThreadHandoffContext,
  getExecutionConfig: getThreadExecutionConfig,
  setExecutionConfig: setThreadExecutionConfig,
  getInheritedFileReads: getThreadInheritedFileReads,
  mergeInheritedFileReads: mergeThreadInheritedFileReads,
  getFrozenL1Memory: getThreadFrozenL1Memory,
  setFrozenL1Memory: setThreadFrozenL1Memory,
  resolveLiveTargetSessionId,
  listMessagesSinceHandoffBoundary,
});

const MEMORY_METHODS = Object.freeze({
  getById: getMemoryItemById,
  getRecordById: MemoryRecordOps.getRecordById,
  list: listMemoryItems,
  queryFtsCandidates: MemoryRecordOps.queryFtsCandidates,
  search: searchMemoryItems,
  readForActor: readMemoryItemForActor,
  createOwner: createOwnerMemoryItem,
  recordExperience: recordCommittedExperienceItem,
  updateOwner: updateOwnerMemoryItem,
  deleteOwner: deleteOwnerMemoryItem,
  setDirtyReason: MemoryRecordOps.setDirtyReason,
  incrementAppearances: MemoryRecordOps.incrementAppearances,
  incrementHitCount: MemoryRecordOps.incrementHitCount,
  listActiveRulesForPrompt,
  listActiveTopicExperiences: MemoryRecordOps.listActiveTopicExperiences,
  listAllActiveForCompaction: MemoryRecordOps.listAllActiveForCompaction,
  countDirtyTopicExperiences: MemoryRecordOps.countDirtyTopicExperiences,
  applyCompactionBatchMutations: MemoryRecordOps.applyCompactionBatchMutations,
  rollbackCompactionBatchMutations: MemoryRecordOps.rollbackCompactionBatchMutations,
  recordTombstone: recordMemoryTombstone,
  clearTombstone: clearMemoryTombstone,
  isTombstoned: isMemoryTombstoned,
  listTombstones: listMemoryTombstones,
  incrementFunnel: incrementMemoryFunnelStats,
  getFunnelStats: getMemoryFunnelStats,
  getFunnelReport: MemoryCompactionLedger.getFunnelReport,
  getWatermark: MemoryCompactionLedger.getWatermark,
  saveWatermark: MemoryCompactionLedger.saveWatermark,
  collectSettledMainlineTurns: MemoryCompactionLedger.collectSettledMainlineTurns,
  recordCompactionBatch: MemoryCompactionLedger.recordBatch,
  getCompactionBatchById: MemoryCompactionLedger.getBatchById,
  listCompactionBatches: MemoryCompactionLedger.listBatches,
  markCompactionBatchRolledBack: MemoryCompactionLedger.markBatchRolledBack,
  recordCompactionDeadLetter: MemoryCompactionLedger.recordDeadLetter,
  listCompactionDeadLetters: MemoryCompactionLedger.listDeadLetters,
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
  listPendingRewindStageDirs,
  rollForwardRewindJournals,
  previewRewind: previewCheckpointRewind,
  resolveKeptMessageIds: resolveCheckpointKeptMessageIds,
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
  readonly clearQueuedHumanTurns?: boolean;
  readonly clearTodos?: boolean;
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
  | {
      readonly ok: false;
      readonly code: "workspace_not_bound" | "manifest_missing";
    };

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
  private readonly fallbackBlobDir: string | null;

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
    this.sessions = bindDbMethods(db, THREAD_SESSION_METHODS);
    this.memory = bindDbMethods(db, MEMORY_METHODS);
    const baseCheckpoints = bindDbMethods(db, CHECKPOINT_METHODS);
    this.checkpoints = Object.freeze({
      ...baseCheckpoints,
      readTreeManifest: readCheckpointTreeManifest,
    });
    const fallbackBlobDir = traceDir ?? env.DESK_WORKSPACES_DIR ?? null;
    this.fallbackBlobDir = fallbackBlobDir;
    const baseSnapshots = bindDbMethods(db, SnapshotStore);
    this.snapshots = Object.freeze({
      ...baseSnapshots,
      readFileDiff: (input: Omit<Parameters<typeof readSnapshotFileDiff>[1], "fallbackBlobDir">) =>
        readSnapshotFileDiff(db, { ...input, fallbackBlobDir }),
      listFiles: (input: Parameters<typeof listSnapshotFiles>[1]) => listSnapshotFiles(db, input),
      readFileRange: (input: Parameters<typeof readSnapshotFileRange>[1]) =>
        readSnapshotFileRange(db, input),
    });
    this.workflows = bindDbMethods(db, WorkflowStore);
    const baseReceipts = bindDbMethods(db, {
      listReplayReceipts: ReceiptStore.listReplayReceipts,
      cloneForRunMap: ReceiptStore.cloneReceiptsForRunMap,
      getById: ReceiptStore.getReceiptById,
      detectStaleReads: ReceiptStore.detectStaleReads,
      checkFileWriteFreshness: ReceiptStore.checkFileWriteFreshness,
      snapshotVerifiedReadBaselines: ReceiptStore.snapshotVerifiedReadBaselines,
      advanceScriptMutatedReadBaselines: ReceiptStore.advanceScriptMutatedReadBaselines,
      propagateVerifiedFileReads: ReceiptStore.propagateVerifiedFileReads,
      rollbackFileBaselinesForRewind: ReceiptStore.rollbackFileBaselinesForRewind,
      listActivity: ReceiptStore.listActivity,
      computeSessionStats: ReceiptStore.computeSessionStats,
    });
    this.receipts = Object.freeze({
      ...baseReceipts,
      listTurnReceipts: (input: {
        threadId: string;
        workspacePath: string | null;
        limit?: number;
      }) => ReceiptStore.listTurnReceipts(db, { ...input, fallbackBlobDir }),
      recordTurnExecutions: (
        input: Omit<Parameters<typeof ReceiptStore.recordTurnExecutions>[1], "fallbackBlobDir">,
      ) => ReceiptStore.recordTurnExecutions(db, { ...input, fallbackBlobDir }),
      inspect: (
        input: Parameters<typeof ReceiptStore.inspectReceipt>[1],
        workspacePath: string | null,
      ) => ReceiptStore.inspectReceipt(db, input, workspacePath, fallbackBlobDir),
      extractReadSetForThreads: (
        input: Omit<Parameters<typeof ReceiptStore.extractReadSetForThreads>[1], "fallbackBlobDir">,
      ) =>
        ReceiptStore.extractReadSetForThreads(db, {
          ...input,
          fallbackBlobDir,
        }),
      collectInheritedReadSlices: (
        input: Omit<Parameters<typeof collectInheritedReadSlices>[1], "fallbackBlobDir">,
      ) => collectInheritedReadSlices(db, { ...input, fallbackBlobDir }),
    });
  }

  listSubagentSummariesForParent(parentThreadId: string, workspacePath: string | null = null) {
    return buildSubagentSummariesForParent(
      this.rawDb,
      parentThreadId,
      workspacePath,
      this.fallbackBlobDir,
    );
  }

  /**
   * Single canonical transactional reset for any Worker interruption, human takeover,
   * checkpoint rewind, startup crash recovery, or watchdog stall.
   */
  resetWorkerExecutionInTx(
    workerId: string,
    options: ResetWorkerExecutionOptions = {},
  ): EpochFenceToken {
    const fence = this.mailbox.bumpAndMintFence(workerId);
    this.mailbox.cancelPendingWorkerAskRelays(workerId);
    if (options.clearQueuedHumanTurns) {
      this.mailbox.clearHumanTurns(workerId);
    }
    if (options.failRunningReason) {
      this.failAllRunningRuns(workerId, options.failRunningReason);
    }
    if (options.resetAutoRetry) {
      this.mailbox.setAutoRetryCount(workerId, 0);
    }
    if (options.clearTodos && (this.tasks.get(workerId)?.todos.length ?? 0) > 0) {
      this.tasks.update([], workerId, { todos: [] });
    }
    if (options.nextWorkerState) {
      this.updateWorkerState(workerId, options.nextWorkerState);
    }
    return fence;
  }

  dropSnapshotSubtreeInTx(
    rootSnapshotId: string,
    options?: { readonly scopeWorkflowRunId?: string | null | undefined },
  ): {
    droppedIds: string[];
    sandboxDirs: string[];
    droppedMemories: number;
  } {
    return this.transaction(() => {
      const { droppedIds, sandboxDirs } = SnapshotStore.markSubtreeDropped(
        this.rawDb,
        rootSnapshotId,
        options,
      );
      this.clearSnapshotBindings(droppedIds);
      return { droppedIds, sandboxDirs, droppedMemories: 0 };
    });
  }

  private collectPromotionSources(input: PromoteSnapshotWithWalInput) {
    const promotionWritePaths = new Set<string>();
    const dirs = new Set<string>();
    if (input.sourceSandboxDir) dirs.add(input.sourceSandboxDir);
    for (const dir of input.sourceSandboxDirs ?? []) {
      if (dir) dirs.add(dir);
    }
    for (const sid of input.snapshotIds) {
      const snap = SnapshotStore.getById(this.rawDb, sid);
      if (!snap || snap.topicId !== input.topicId) return null;
      const { unpromotedChain } = SnapshotStore.resolveLineageOrigin(this.rawDb, sid);
      for (const anc of unpromotedChain) {
        if (anc.sandboxRelDir) dirs.add(anc.sandboxRelDir);
        for (const change of anc.writeSet) promotionWritePaths.add(change.path);
      }
    }
    return { sourceSandboxDirs: [...dirs], promotionWritePaths };
  }

  promoteSnapshotWithWal(input: PromoteSnapshotWithWalInput): PromoteSnapshotWithWalResult {
    const sources = this.collectPromotionSources(input);
    if (!sources) return { ok: false, code: "manifest_missing" };
    const staged = prepareManifestTreeStage({
      workspacePath: input.workspacePath,
      targetTree: input.targetTree,
      ...(input.currentManifest ? { currentManifest: input.currentManifest } : {}),
      ...sources,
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
            operation: "promote",
            workspacePath: input.workspacePath,
            blobsDir: plan.blobsDir,
            stagedWrites: plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
              sha256: w.entry.sha256,
            })),
            toDelete: plan.toDelete,
          },
        });
        for (const sid of input.snapshotIds) {
          const existing = SnapshotStore.getById(this.rawDb, sid);
          if (existing?.sandboxRelDir) sandboxDirsToCleanup.push(existing.sandboxRelDir);
          SnapshotStore.markStatus(this.rawDb, sid, "promoted", {
            clearSandboxRelDir: true,
          });
        }
        promotedMemoryIds = [];
        supersededMemoryIds = [];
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
    if (kind === "coworker") {
      const worker = this.getWorkerSession(threadId);
      if (!worker || worker.dismissedAt !== null) return null;
    }
    return kind;
  }

  isNoticeTargetClaimable(threadId: string): boolean {
    if (this.getActiveRunId(threadId)) return false;
    if (threadId === "secretary") {
      this.ensureSecretarySession();
      return true;
    }
    const kind = this.getThreadKind(threadId);
    if (!kind) return false;
    if (kind === "secretary") return true;
    const worker = this.getWorkerSession(threadId);
    if (!worker || worker.workerState === "paused" || worker.dismissedAt !== null) return false;
    return this.mailbox.listWorkerAskRelays(threadId, true).length === 0;
  }

  isSnapshotPromotionReadonlyBlocked(snapshot: {
    readonly id: string;
    readonly sandboxMode: string;
    readonly ownerThreadId: string | null;
  }): boolean {
    if (snapshot.sandboxMode === "readonly_shared") return true;
    for (const anc of this.snapshots.listAncestorChain(snapshot.id)) {
      if (anc.id === snapshot.id || anc.parentSnapshotId === null || anc.workflowRunId !== null) {
        continue;
      }
      if (anc.sandboxMode === "readonly_shared") return true;
    }
    const visited = new Set<string>();
    let curId = snapshot.ownerThreadId;
    let step = 0;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const worker = this.getWorkerSession(curId);
      if (!worker) break;
      const isReusedWorkflowSlotOwner = step === 0 && worker.workflowRunId !== null;
      if (
        !isReusedWorkflowSlotOwner &&
        (worker.agentType === "scout" || worker.agentType === "reviewer")
      ) {
        return true;
      }
      if (step > 0 && worker.activeSnapshotId) {
        const parentSnap = this.snapshots.getById(worker.activeSnapshotId);
        if (parentSnap?.sandboxMode === "readonly_shared") return true;
      }
      curId = worker.parentThreadId;
      step += 1;
    }
    return false;
  }
}
