import type { DatabaseSync } from "node:sqlite";
import { type EpochFenceToken, mintEpochFenceToken, type SessionKind } from "../contracts/index.js";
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

/**
 * Encapsulated state gateway ("Information Hiding" & "Poka-Yoke").
 * Keeps the raw `DatabaseSync` handle strictly private inside `src/state/` so orchestration
 * modules can never bypass `SessionStore` transactions, epoch fences, or single-writer invariants.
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

    this.mailbox = Object.freeze({
      enqueueHumanTurn: (input: Parameters<typeof MailboxStore.enqueueHumanTurn>[1]) =>
        MailboxStore.enqueueHumanTurn(this.rawDb, input),
      shiftHumanTurn: (threadId: string) => MailboxStore.shiftHumanTurn(this.rawDb, threadId),
      clearHumanTurns: (threadId?: string) => MailboxStore.clearHumanTurns(this.rawDb, threadId),
      getSteeredReceipt: (threadId: string, submissionId: string) =>
        MailboxStore.getSteeredReceipt(this.rawDb, threadId, submissionId),
      saveSteeredReceipt: (
        threadId: string,
        submissionId: string,
        text: string,
        response: Parameters<typeof MailboxStore.saveSteeredReceipt>[4],
      ) => MailboxStore.saveSteeredReceipt(this.rawDb, threadId, submissionId, text, response),
      getParentNoticeMeta: (targetThreadId: string, dedupKey: string) =>
        MailboxStore.getParentNoticeMeta(this.rawDb, targetThreadId, dedupKey),
      upsertParentNotice: (input: Parameters<typeof MailboxStore.upsertParentNotice>[1]) =>
        MailboxStore.upsertParentNotice(this.rawDb, input),
      hasWakeParentNotices: (targetThreadId?: string) =>
        MailboxStore.hasWakeParentNotices(this.rawDb, targetThreadId),
      listParentNotices: (targetThreadId?: string) =>
        MailboxStore.listParentNotices(this.rawDb, targetThreadId),
      deleteParentNotice: (targetThreadId: string, dedupKey: string) =>
        MailboxStore.deleteParentNotice(this.rawDb, targetThreadId, dedupKey),
      markParentNoticeClaimed: (id: number) => MailboxStore.markParentNoticeClaimed(this.rawDb, id),
      deleteParentNoticeIfFingerprint: (id: number, fingerprint: string) =>
        MailboxStore.deleteParentNoticeIfFingerprint(this.rawDb, id, fingerprint),
      clearParentNoticesForTarget: (targetThreadId: string) =>
        MailboxStore.clearParentNoticesForTarget(this.rawDb, targetThreadId),
      claimSilentParentNotices: (targetThreadId: string) =>
        MailboxStore.claimSilentParentNotices(this.rawDb, targetThreadId),
      upsertWorkerAskRelay: (input: Parameters<typeof MailboxStore.upsertWorkerAskRelay>[1]) =>
        MailboxStore.upsertWorkerAskRelay(this.rawDb, input),
      stampWorkerAskRelayEpoch: (workerSessionId: string, askId: string, workerEpoch: number) =>
        MailboxStore.stampWorkerAskRelayEpoch(this.rawDb, workerSessionId, askId, workerEpoch),
      cancelPendingWorkerAskRelays: (workerSessionId: string) =>
        MailboxStore.cancelPendingWorkerAskRelays(this.rawDb, workerSessionId),
      listWorkerAskRelays: (workerSessionId?: string, onlyOpen?: boolean) =>
        MailboxStore.listWorkerAskRelays(this.rawDb, workerSessionId, onlyOpen),
      getThreadEpoch: (threadId: string) => getThreadEpoch(this.rawDb, threadId),
      bumpThreadEpoch: (threadId: string) => bumpThreadEpoch(this.rawDb, threadId),
      bumpAndMintFence: (threadId: string): EpochFenceToken =>
        mintEpochFenceToken(threadId, bumpThreadEpoch(this.rawDb, threadId)),
      isThreadEpochCurrent: (threadId: string, expectedEpoch: number) =>
        isThreadEpochCurrent(this.rawDb, threadId, expectedEpoch),
      isFenceCurrent: (fence: EpochFenceToken) =>
        isThreadEpochCurrent(this.rawDb, fence.threadId, fence.expectedEpoch),
      getAutoRetryCount: (workerSessionId: string) =>
        getAutoRetryCount(this.rawDb, workerSessionId),
      setAutoRetryCount: (workerSessionId: string, count: number) =>
        setAutoRetryCount(this.rawDb, workerSessionId, count),
      resetAllAutoRetryCounts: () => resetAllAutoRetryCounts(this.rawDb),
    });

    this.tasks = Object.freeze({
      get: (taskId: string) => getTaskMeta(this.rawDb, taskId),
      ensure: (input: Parameters<typeof ensureTaskMeta>[1]) => ensureTaskMeta(this.rawDb, input),
      update: (
        topicStages: readonly string[],
        taskId: string,
        patch: Parameters<typeof updateTaskMeta>[3],
      ) => updateTaskMeta(this.rawDb, topicStages, taskId, patch),
      touchHeartbeat: (taskId: string) => touchTaskHeartbeat(this.rawDb, taskId),
      setUndeliveredCompletion: (taskId: string, undelivered: boolean) =>
        setTaskUndeliveredCompletion(this.rawDb, taskId, undelivered),
      listStalledCandidates: (staleBeforeIso: string) =>
        listStalledTaskCandidates(this.rawDb, staleBeforeIso),
      listUndeliveredCompleted: () => listUndeliveredCompletedTasks(this.rawDb),
      buildStageLoopView: (topicId: string) => buildStageLoopView(this.rawDb, topicId),
    });

    this.sessions = Object.freeze({
      createStandalone: (input: Parameters<typeof createStandaloneSessionRow>[1]) =>
        createStandaloneSessionRow(this.rawDb, input),
      getStandalone: (threadId: string) => getStandaloneSessionRow(this.rawDb, threadId),
      listStandalone: () => listStandaloneSessionRows(this.rawDb),
      setHandoffBoundary: (
        threadId: string,
        handoffSummary: string,
        boundaryMsgId: string | null,
      ) => setThreadHandoffBoundary(this.rawDb, threadId, handoffSummary, boundaryMsgId),
      clearHandoffBoundary: (threadId: string) => clearThreadHandoffBoundary(this.rawDb, threadId),
      archiveStandalone: (threadId: string) => archiveStandaloneSessionRow(this.rawDb, threadId),
      getHandoffContext: (threadId: string) => getThreadHandoffContext(this.rawDb, threadId),
      resolveLiveTargetSessionId: (targetSessionId: string | null | undefined) =>
        resolveLiveTargetSessionId(this.rawDb, targetSessionId),
      listMessagesSinceHandoffBoundary: (threadId: string) =>
        listMessagesSinceHandoffBoundary(this.rawDb, threadId),
    });

    this.memory = Object.freeze({
      getById: (id: string) => getMemoryItemById(this.rawDb, id),
      list: (filter?: Parameters<typeof listMemoryItems>[1]) => listMemoryItems(this.rawDb, filter),
      search: (input: Parameters<typeof searchMemoryItems>[1]) =>
        searchMemoryItems(this.rawDb, input),
      readForActor: (input: Parameters<typeof readMemoryItemForActor>[1]) =>
        readMemoryItemForActor(this.rawDb, input),
      upsertAgent: (input: Parameters<typeof upsertAgentMemoryItem>[1]) =>
        upsertAgentMemoryItem(this.rawDb, input),
      bindToCheckpoint: (memoryIds: readonly string[], checkpointId: string) =>
        bindMemoriesToCheckpoint(this.rawDb, memoryIds, checkpointId),
      createOwner: (input: Parameters<typeof createOwnerMemoryItem>[1]) =>
        createOwnerMemoryItem(this.rawDb, input),
      updateOwner: (memoryId: string, patch: Parameters<typeof updateOwnerMemoryItem>[2]) =>
        updateOwnerMemoryItem(this.rawDb, memoryId, patch),
      deleteOwner: (memoryId: string) => deleteOwnerMemoryItem(this.rawDb, memoryId),
      revertAgent: (memoryId: string, options?: Parameters<typeof revertAgentMemoryItem>[2]) =>
        revertAgentMemoryItem(this.rawDb, memoryId, options),
      listActiveRulesForPrompt: (topicId?: string | null) =>
        listActiveRulesForPrompt(this.rawDb, topicId),
      listActiveExperienceIndexForPrompt: (topicId: string, limit?: number) =>
        listActiveExperienceIndexForPrompt(this.rawDb, topicId, limit),
      syncGlobalMirrors: (globalMemoryDir: string | null) =>
        syncGlobalMemoryMirrors(this.rawDb, globalMemoryDir),
      syncTopicMirrors: (
        topicId: string,
        topicTitle: string,
        workspacePath: string | null | undefined,
      ) => syncTopicMemoryMirrors(this.rawDb, topicId, topicTitle, workspacePath),
    });

    this.checkpoints = Object.freeze({
      commitPrepared: (cp: Parameters<typeof commitPreparedCheckpoint>[1]) =>
        commitPreparedCheckpoint(this.rawDb, cp),
      getById: (checkpointId: string) => getCheckpointById(this.rawDb, checkpointId),
      listForProject: (topicId: string, limit?: number) =>
        listProjectCheckpoints(this.rawDb, topicId, limit),
      listRecentSummariesForRelay: (topicId: string, limit?: number) =>
        listRecentCheckpointSummariesForRelay(this.rawDb, topicId, limit),
      explainFile: (topicId: string, rawRelPath: string) =>
        explainProjectFile(this.rawDb, topicId, rawRelPath),
      recordRewindJournal: (entry: Parameters<typeof recordRewindJournal>[1]) =>
        recordRewindJournal(this.rawDb, entry),
      deleteRewindJournal: (id: string) => deleteRewindJournal(this.rawDb, id),
      rollForwardRewindJournals: () => rollForwardRewindJournals(this.rawDb),
      previewRewind: (
        workspacePath: string | null | undefined,
        checkpointId: string,
        precomputedManifest?: Parameters<typeof previewCheckpointRewind>[3],
      ) => previewCheckpointRewind(this.rawDb, workspacePath, checkpointId, precomputedManifest),
    });

    const fallbackBlobDir = traceDir ?? env.DESK_WORKSPACES_DIR ?? null;
    this.receipts = Object.freeze({
      recordTurnExecutions: (
        input: Omit<Parameters<typeof ReceiptStore.recordTurnExecutions>[1], "fallbackBlobDir">,
      ) => ReceiptStore.recordTurnExecutions(this.rawDb, { ...input, fallbackBlobDir }),
      listReplayReceipts: (threadId: string) =>
        ReceiptStore.listReplayReceipts(this.rawDb, threadId),
      getById: (receiptId: string) => ReceiptStore.getReceiptById(this.rawDb, receiptId),
      inspect: (
        input: Parameters<typeof ReceiptStore.inspectReceipt>[1],
        workspacePath: string | null,
      ) => ReceiptStore.inspectReceipt(this.rawDb, input, workspacePath, fallbackBlobDir),
      detectStaleReads: (threadId: string, workspacePath: string | null) =>
        ReceiptStore.detectStaleReads(this.rawDb, threadId, workspacePath),
      listActivity: (threadId: string, limit?: number) =>
        ReceiptStore.listActivity(this.rawDb, threadId, limit),
      computeSessionStats: (threadId: string, nowMs?: number) =>
        ReceiptStore.computeSessionStats(this.rawDb, threadId, nowMs),
    });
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
