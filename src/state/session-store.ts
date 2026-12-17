import type { DatabaseSync } from "node:sqlite";
import type { CapabilityPackId } from "../contracts/agent-primitives.js";
import type {
  AttentionItem,
  AttentionItemType,
  EpochFenceToken,
  Topic,
} from "../contracts/domain.js";
import { RunStore } from "./run-store.js";
import { stmt } from "./sql-primitives.js";
import { getSqliteExecutor, type SqliteExecutor } from "./sqlite-executor.js";
import { ThreadStore } from "./thread-store.js";
import { TopicStore } from "./topic-store.js";

export type FencedCommitResult<T> =
  | { committed: true; value: T }
  | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number };

export class SessionStore {
  readonly executor: SqliteExecutor;
  private readonly topics: TopicStore;

  readonly ensureSecretarySession;
  readonly getSecretarySession;
  readonly countActiveCoworkers;
  readonly createWorkerSession;
  readonly dismissCoworker;
  readonly updateWorkerSnapshotBinding;
  readonly clearSnapshotBindings;
  readonly getWorkerSession;
  readonly listWorkerSessions;
  readonly listSubagentSessionsByParent;
  readonly listWorkflowNodeSessions;
  readonly updateWorkerState;
  readonly saveWorkerReceipt;
  readonly hasThread;
  readonly getThreadKind;
  readonly getThreadTopicId;
  readonly hasRunningWorkerOrExecOnTopic;

  readonly listMessages;
  readonly listRuns;
  readonly getActiveRunId;
  readonly getLatestRun;
  readonly findRunBySubmission;
  readonly startRun;
  readonly completeRun;
  readonly failRun;
  readonly failAllRunningRuns;
  readonly failOrphanControlRuns;
  readonly getActiveRunInfo;
  readonly isHumanRunning;
  readonly listActiveHumanWorkerIds;
  readonly listActiveRunThreadIds;
  readonly touchRunHeartbeat;
  readonly adjustRunActiveExecCount;
  readonly listOrphanRunningWorkers;
  readonly cloneThreadHistorySlice;
  readonly appendUserMessage;

  constructor(private readonly db: DatabaseSync) {
    this.executor = getSqliteExecutor(db);
    this.topics = new TopicStore(db);

    const threads = new ThreadStore(db);
    this.ensureSecretarySession = threads.ensureSecretarySession.bind(threads);
    this.getSecretarySession = threads.getSecretarySession.bind(threads);
    this.countActiveCoworkers = threads.countActiveCoworkers.bind(threads);
    this.createWorkerSession = threads.createWorkerSession.bind(threads);
    this.dismissCoworker = threads.dismissCoworker.bind(threads);
    this.updateWorkerSnapshotBinding = threads.updateWorkerSnapshotBinding.bind(threads);
    this.clearSnapshotBindings = threads.clearSnapshotBindings.bind(threads);
    this.getWorkerSession = threads.getWorkerSession.bind(threads);
    this.listWorkerSessions = threads.listWorkerSessions.bind(threads);
    this.listSubagentSessionsByParent = threads.listSubagentSessionsByParent.bind(threads);
    this.listWorkflowNodeSessions = threads.listWorkflowNodeSessions.bind(threads);
    this.updateWorkerState = threads.updateWorkerState.bind(threads);
    this.saveWorkerReceipt = threads.saveWorkerReceipt.bind(threads);
    this.hasThread = threads.hasThread.bind(threads);
    this.getThreadKind = threads.getThreadKind.bind(threads);
    this.getThreadTopicId = threads.getThreadTopicId.bind(threads);
    this.hasRunningWorkerOrExecOnTopic = threads.hasRunningWorkerOrExecOnTopic.bind(threads);

    const runs = new RunStore(db);
    this.listMessages = runs.listMessages.bind(runs);
    this.listRuns = runs.listRuns.bind(runs);
    this.getActiveRunId = runs.getActiveRunId.bind(runs);
    this.getLatestRun = runs.getLatestRun.bind(runs);
    this.findRunBySubmission = runs.findRunBySubmission.bind(runs);
    this.startRun = runs.startRun.bind(runs);
    this.completeRun = runs.completeRun.bind(runs);
    this.failRun = runs.failRun.bind(runs);
    this.failAllRunningRuns = runs.failAllRunningRuns.bind(runs);
    this.failOrphanControlRuns = runs.failOrphanControlRuns.bind(runs);
    this.getActiveRunInfo = runs.getActiveRunInfo.bind(runs);
    this.isHumanRunning = runs.isHumanRunning.bind(runs);
    this.listActiveHumanWorkerIds = runs.listActiveHumanWorkerIds.bind(runs);
    this.listActiveRunThreadIds = runs.listActiveRunThreadIds.bind(runs);
    this.touchRunHeartbeat = runs.touchRunHeartbeat.bind(runs);
    this.adjustRunActiveExecCount = runs.adjustRunActiveExecCount.bind(runs);
    this.listOrphanRunningWorkers = runs.listOrphanRunningWorkers.bind(runs);
    this.cloneThreadHistorySlice = runs.cloneThreadHistorySlice.bind(runs);
    this.appendUserMessage = runs.appendUserMessage.bind(runs);
  }

  createTopic = (input: Parameters<TopicStore["createTopic"]>[0]): Topic =>
    this.topics.createTopic(input);
  getTopic = (topicId: string): Topic | null => this.topics.getTopic(topicId);
  listTopics = (): Topic[] => this.topics.listTopics();
  updateTopic = (topicId: string, patch: Parameters<TopicStore["updateTopic"]>[1]): Topic | null =>
    this.topics.updateTopic(topicId, patch);
  getTopicFocusLease = (topicId: string): number | null => this.topics.getTopicFocusLease(topicId);
  setTopicFocusLease = (topicId: string, expiresAtMs: number): void =>
    this.topics.setTopicFocusLease(topicId, expiresAtMs);
  deleteTopicFocusLease = (topicId: string): void => this.topics.deleteTopicFocusLease(topicId);

  getTopicCapabilityPackIds(topicId: string): readonly CapabilityPackId[] {
    return this.topics.getTopic(topicId)?.capabilityPackIds ?? [];
  }

  getAttentionItem = (id: string): AttentionItem | null => this.topics.getAttentionItem(id);
  createAttentionItem = (input: Parameters<TopicStore["createAttentionItem"]>[0]) =>
    this.topics.createAttentionItem(input);
  listAttentionItems = (filter?: Parameters<TopicStore["listAttentionItems"]>[0]) =>
    this.topics.listAttentionItems(filter);
  resolveAttentionItem = (id: string, status: "resolved" | "dismissed") =>
    this.topics.resolveAttentionItem(id, status);
  findOpenAttentionForWorker = (
    workerSessionId: string,
    type: AttentionItemType,
    blocker?: string,
  ): AttentionItem | null => this.topics.findOpenAttentionForWorker(workerSessionId, type, blocker);
  resolveOpenAttentionForWorker = (
    workerSessionId: string,
    type: AttentionItemType,
    status: "resolved" | "dismissed",
  ): number => this.topics.resolveOpenAttentionForWorker(workerSessionId, type, status);

  fencedTransaction<T>(fence: EpochFenceToken, operation: () => T): FencedCommitResult<T>;
  fencedTransaction<T>(
    threadId: string,
    expectedEpoch: number,
    operation: () => T,
  ): FencedCommitResult<T>;
  fencedTransaction<T>(
    threadOrFence: string | EpochFenceToken,
    epochOrOp: number | (() => T),
    maybeOp?: () => T,
  ): FencedCommitResult<T> {
    const threadId = typeof threadOrFence === "string" ? threadOrFence : threadOrFence.threadId;
    const expectedEpoch =
      typeof threadOrFence === "string" ? (epochOrOp as number) : threadOrFence.expectedEpoch;
    const operation = typeof epochOrOp === "function" ? epochOrOp : (maybeOp as () => T);
    return this.transaction(() => {
      const row = stmt(this.db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
      const actualEpoch = row ? Number(row.run_epoch ?? 0) : -1;
      if (actualEpoch !== expectedEpoch) {
        return { committed: false, code: "stale_epoch", expectedEpoch, actualEpoch } as const;
      }
      return { committed: true, value: operation() } as const;
    });
  }

  afterCommit(effect: () => void): void {
    this.executor.afterCommit(effect);
  }

  transaction<T>(operation: () => T, begin = "BEGIN IMMEDIATE"): T {
    return this.executor.transaction(operation, begin);
  }
}
