import type { DatabaseSync } from "node:sqlite";
import {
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
  searchMemoryItems,
  updateOwnerMemoryItem,
  upsertAgentMemoryItem,
} from "./memory.js";
import { syncGlobalMemoryMirrors, syncTopicMemoryMirrors } from "./memory-mirror.js";
import { ReceiptStore } from "./receipt-store.js";
import { SessionStore } from "./session-store.js";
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
