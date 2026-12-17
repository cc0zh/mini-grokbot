import type { DatabaseSync } from "node:sqlite";
import type { CapabilityPackId } from "../../shared/agent-primitives.js";
import {
  attentionItemStatusSchema,
  attentionItemTypeSchema,
} from "../../shared/attention-protocol.js";
import {
  MESSAGE_SENDER_KINDS,
  RUN_FAILURES,
  RUN_OWNER_KINDS,
  RUN_STATUSES,
  type RunFailure,
  runStatusSchema,
  SESSION_KINDS,
  WORKER_STATES,
  type WorkerState,
} from "../../shared/session-protocol.js";
import { AGENT_TYPE_IDS } from "../infra/agent-catalog.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import { sqlEnumList, stmt } from "../infra/sql-primitives.js";
import {
  getSqliteExecutor,
  registerSchemaDdl,
  type SqliteExecutor,
} from "../infra/sqlite-executor.js";
import * as MailboxMod from "./mailbox-store.js";
import { collectInheritedReadSlices } from "./receipt-read-seeding.js";
import { ReceiptStore } from "./receipt-store.js";
import { RunStore } from "./run-store.js";
import { MAILBOX_SIGNAL_KINDS, WORKER_ASK_RELAY_STATUSES } from "./session-types.js";
import * as StandaloneSessions from "./standalone-sessions.js";
import * as TaskMetaMod from "./task-meta.js";
import { ThreadStore } from "./thread-store.js";
import { TopicStore } from "./topic-store.js";

const runStatuses = sqlEnumList(RUN_STATUSES);
const runFailures = sqlEnumList(RUN_FAILURES);
const runOwnerKinds = sqlEnumList(RUN_OWNER_KINDS);
const sessionKinds = sqlEnumList(SESSION_KINDS);
const agentTypes = sqlEnumList(AGENT_TYPE_IDS);
const messageSenderKinds = sqlEnumList(MESSAGE_SENDER_KINDS);
const workerStates = sqlEnumList(WORKER_STATES);
const attentionTypes = sqlEnumList(attentionItemTypeSchema.options);
const attentionStatuses = sqlEnumList(attentionItemStatusSchema.options);
const mailboxKinds = sqlEnumList(MAILBOX_SIGNAL_KINDS);
const askRelayStatuses = sqlEnumList(WORKER_ASK_RELAY_STATUSES);
const { running, completed, failed } = runStatusSchema.enum;

export const SESSION_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND instr(title, char(0)) = 0),
    capability_pack_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_type(capability_pack_ids) = 'array'),
    auto_dispatch INTEGER NOT NULL DEFAULT 0 CHECK (auto_dispatch IN (0, 1)),
    workspace_path TEXT CHECK (workspace_path IS NULL OR instr(workspace_path, char(0)) = 0),
    focus_expires_at_ms INTEGER,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    session_kind TEXT NOT NULL DEFAULT 'coworker' CHECK (session_kind IN (${sessionKinds})),
    agent_type TEXT NOT NULL DEFAULT 'general' CHECK (agent_type IN (${agentTypes})),
    topic_id TEXT REFERENCES topics(id),
    parent_thread_id TEXT REFERENCES threads(id),
    workflow_run_id TEXT,
    workflow_node_id TEXT,
    dismissed_at INTEGER,
    worker_state TEXT CHECK (worker_state IN (${workerStates})),
    last_receipt_json TEXT CHECK (last_receipt_json IS NULL OR json_type(last_receipt_json) = 'object'),
    handoff_summary TEXT,
    handoff_boundary_msg_id TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(meta_json) = 'object'),
    last_heartbeat_at TEXT,
    undelivered_completion INTEGER NOT NULL DEFAULT 0 CHECK (undelivered_completion IN (0, 1)),
    auto_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (auto_retry_count >= 0),
    run_epoch INTEGER NOT NULL DEFAULT 0 CHECK (run_epoch >= 0),
    depth INTEGER NOT NULL DEFAULT 1 CHECK (depth BETWEEN 0 AND 2),
    active_snapshot_id TEXT,
    allowed_packs_json TEXT CHECK (allowed_packs_json IS NULL OR json_type(allowed_packs_json) = 'array'),
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (session_kind = 'secretary' AND topic_id IS NULL AND parent_thread_id IS NULL AND worker_state IS NULL AND workflow_run_id IS NULL AND workflow_node_id IS NULL AND dismissed_at IS NULL)
      OR (session_kind = 'coworker' AND topic_id IS NOT NULL AND worker_state IS NOT NULL AND workflow_run_id IS NULL AND workflow_node_id IS NULL)
      OR (session_kind = 'subagent' AND topic_id IS NOT NULL AND worker_state IS NOT NULL AND dismissed_at IS NULL AND (
        (workflow_run_id IS NOT NULL AND workflow_node_id IS NOT NULL)
        OR (workflow_run_id IS NULL AND workflow_node_id IS NULL AND parent_thread_id IS NOT NULL)
      ))
    )
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS one_secretary_session
    ON threads(session_kind) WHERE session_kind = 'secretary';
  CREATE INDEX IF NOT EXISTS threads_by_topic_state
    ON threads(topic_id, worker_state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS threads_by_topic_roster
    ON threads(topic_id, session_kind, dismissed_at);
  CREATE INDEX IF NOT EXISTS threads_by_workflow_run
    ON threads(workflow_run_id, workflow_node_id);
  CREATE INDEX IF NOT EXISTS threads_by_parent ON threads(parent_thread_id);
  CREATE INDEX IF NOT EXISTS threads_by_heartbeat ON threads(last_heartbeat_at);

  CREATE TABLE IF NOT EXISTS runs (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    submission_id TEXT,
    input_message_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL DEFAULT 'system' CHECK (owner_kind IN (${runOwnerKinds})),
    active_exec_count INTEGER NOT NULL DEFAULT 0 CHECK (active_exec_count >= 0),
    last_heartbeat_at TEXT,
    status TEXT NOT NULL CHECK (status IN (${runStatuses})),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    failure_code TEXT CHECK (failure_code IN (${runFailures})),
    failure_detail TEXT,
    input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
    cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
    cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
    PRIMARY KEY (thread_id, id),
    UNIQUE (thread_id, submission_id),
    CHECK (
      (status = '${running}' AND ended_at IS NULL AND failure_code IS NULL)
      OR (status = '${completed}' AND ended_at IS NOT NULL AND failure_code IS NULL)
      OR (status = '${failed}' AND ended_at IS NOT NULL AND failure_code IS NOT NULL)
    )
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_thread
    ON runs(thread_id) WHERE status = '${running}';
  CREATE INDEX IF NOT EXISTS runs_by_thread_started_at ON runs(thread_id, started_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS messages (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position > 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    sender_kind TEXT NOT NULL DEFAULT 'user' CHECK (sender_kind IN (${messageSenderKinds})),
    text TEXT NOT NULL,
    thinking_text TEXT,
    created_at TEXT NOT NULL,
    run_id TEXT,
    PRIMARY KEY (thread_id, id),
    UNIQUE (thread_id, position),
    UNIQUE (thread_id, run_id),
    FOREIGN KEY (thread_id, run_id) REFERENCES runs(thread_id, id),
    CHECK ((role = 'assistant') = (run_id IS NOT NULL))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS session_mailbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_thread_id TEXT NOT NULL REFERENCES threads(id),
    signal_kind TEXT NOT NULL CHECK (signal_kind IN (${mailboxKinds})),
    dedup_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL DEFAULT '',
    wake INTEGER NOT NULL DEFAULT 1 CHECK (wake IN (0, 1)),
    priority INTEGER NOT NULL DEFAULT 10,
    text TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(payload_json) = 'object'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (target_thread_id, signal_kind, dedup_key)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS session_mailbox_by_target_wake
    ON session_mailbox(target_thread_id, signal_kind, wake, priority DESC, id ASC);

  CREATE TABLE IF NOT EXISTS worker_ask_relays (
    ask_id TEXT PRIMARY KEY NOT NULL,
    target_thread_id TEXT NOT NULL REFERENCES threads(id),
    worker_session_id TEXT NOT NULL REFERENCES threads(id),
    topic_id TEXT NOT NULL REFERENCES topics(id),
    worker_epoch INTEGER NOT NULL DEFAULT 0 CHECK (worker_epoch >= 0),
    status TEXT NOT NULL CHECK (status IN (${askRelayStatuses})),
    question TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(options_json) = 'array'),
    receipt_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(receipt_ids_json) = 'array'),
    recommended_index INTEGER CHECK (recommended_index IS NULL OR recommended_index >= 0),
    answer TEXT NOT NULL DEFAULT '',
    attention_item_id TEXT REFERENCES attention_items(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS worker_ask_relays_by_worker_status
    ON worker_ask_relays(worker_session_id, status, created_at ASC);

  CREATE TABLE IF NOT EXISTS attention_items (
    id TEXT PRIMARY KEY NOT NULL,
    type TEXT NOT NULL CHECK (type IN (${attentionTypes})),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${attentionStatuses})),
    topic_id TEXT NOT NULL REFERENCES topics(id),
    worker_session_id TEXT REFERENCES threads(id),
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(payload_json) = 'object'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    resolved_at TEXT,
    CHECK (
      (status = 'open' AND resolved_at IS NULL)
      OR (status IN ('resolved', 'dismissed') AND resolved_at IS NOT NULL)
    )
  ) STRICT;

  CREATE INDEX IF NOT EXISTS attention_items_open_by_created
    ON attention_items(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS attention_items_by_topic
    ON attention_items(topic_id, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS tool_receipts (
    receipt_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq > 0),
    llm_turn_index INTEGER NOT NULL DEFAULT 0 CHECK (llm_turn_index >= 0),
    tool_name TEXT NOT NULL,
    args_summary TEXT NOT NULL DEFAULT '',
    ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
    duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    byte_len INTEGER NOT NULL DEFAULT 0 CHECK (byte_len >= 0),
    line_count INTEGER NOT NULL DEFAULT 0 CHECK (line_count >= 0),
    output_blob_id TEXT NOT NULL DEFAULT '',
    target_path TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    is_read_tool INTEGER NOT NULL DEFAULT 0 CHECK (is_read_tool IN (0, 1)),
    tool_call_id TEXT NOT NULL DEFAULT '',
    args_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(args_json) = 'object'),
    replay_text TEXT NOT NULL DEFAULT '',
    folded INTEGER NOT NULL DEFAULT 0 CHECK (folded IN (0, 1)),
    created_at TEXT NOT NULL,
    FOREIGN KEY (thread_id, run_id) REFERENCES runs(thread_id, id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS tool_receipts_by_thread_created
    ON tool_receipts(thread_id, created_at ASC, seq ASC);
  CREATE INDEX IF NOT EXISTS tool_receipts_by_run_seq
    ON tool_receipts(thread_id, run_id, seq ASC);
`;

registerSchemaDdl("sessions", SESSION_SCHEMA_DDL);

type BoundDbModule<M> = {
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

const TASK_META_METHODS = {
  get: TaskMetaMod.getTaskMeta,
  ensure: TaskMetaMod.ensureTaskMeta,
  update: TaskMetaMod.updateTaskMeta,
  touchHeartbeat: TaskMetaMod.touchTaskHeartbeat,
  setUndeliveredCompletion: TaskMetaMod.setTaskUndeliveredCompletion,
  listStalledCandidates: TaskMetaMod.listStalledTaskCandidates,
  listUndeliveredCompleted: TaskMetaMod.listUndeliveredCompletedTasks,
};

const THREAD_SESSION_METHODS = {
  setHandoffBoundary: StandaloneSessions.setThreadHandoffBoundary,
  clearHandoffBoundary: StandaloneSessions.clearThreadHandoffBoundary,
  getHandoffContext: StandaloneSessions.getThreadHandoffContext,
  getExecutionConfig: StandaloneSessions.getThreadExecutionConfig,
  setExecutionConfig: StandaloneSessions.setThreadExecutionConfig,
  getInheritedFileReads: StandaloneSessions.getThreadInheritedFileReads,
  mergeInheritedFileReads: StandaloneSessions.mergeThreadInheritedFileReads,
  getFrozenL1Memory: StandaloneSessions.getThreadFrozenL1Memory,
  setFrozenL1Memory: StandaloneSessions.setThreadFrozenL1Memory,
  resolveLiveTargetSessionId: StandaloneSessions.resolveLiveTargetSessionId,
  listMessagesSinceHandoffBoundary: StandaloneSessions.listMessagesSinceHandoffBoundary,
  getTraceSeedThread: StandaloneSessions.getTraceSeedThread,
};

const EPOCH_AND_RETRY_METHODS = {
  getThreadEpoch: MailboxMod.getThreadEpoch,
  bumpThreadEpoch: MailboxMod.bumpThreadEpoch,
  isThreadEpochCurrent: MailboxMod.isThreadEpochCurrent,
  getAutoRetryCount: MailboxMod.getAutoRetryCount,
  setAutoRetryCount: MailboxMod.setAutoRetryCount,
  resetAllAutoRetryCounts: MailboxMod.resetAllAutoRetryCounts,
};

export interface ResetWorkerExecutionOptions {
  readonly failRunningReason?: RunFailure;
  readonly resetAutoRetry?: boolean;
  readonly nextWorkerState?: WorkerState;
  readonly clearQueuedHumanTurns?: boolean;
  readonly clearTodos?: boolean;
}

export type FencedCommitResult<T> =
  | { committed: true; value: T }
  | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number };

type PublicMethods<T> = { readonly [K in keyof T]: T[K] };

const SessionDelegatesBase = class {
  constructor(db: DatabaseSync) {
    for (const delegate of [new TopicStore(db), new ThreadStore(db), new RunStore(db)]) {
      const proto = Object.getPrototypeOf(delegate) as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key !== "constructor" && typeof proto[key] === "function") {
          Object.defineProperty(this, key, {
            value: (proto[key] as (...args: unknown[]) => unknown).bind(delegate),
            enumerable: true,
          });
        }
      }
    }
  }
} as unknown as new (
  db: DatabaseSync,
) => PublicMethods<TopicStore> & PublicMethods<ThreadStore> & PublicMethods<RunStore>;

export class SessionStore extends SessionDelegatesBase {
  readonly executor: SqliteExecutor;
  readonly mailbox;
  readonly tasks;
  readonly sessions;
  readonly receipts;

  constructor(
    private readonly db: DatabaseSync,
    traceDir: string | null = null,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    super(db);
    this.executor = getSqliteExecutor(db);
    this.executor.ensureModuleDdl("sessions", SESSION_SCHEMA_DDL);

    this.mailbox = Object.freeze({
      ...bindDbMethods(db, MailboxMod.MailboxStore),
      ...bindDbMethods(db, EPOCH_AND_RETRY_METHODS),
      bumpAndMintFence: (threadId: string): EpochFenceToken =>
        mintEpochFenceToken(threadId, MailboxMod.bumpThreadEpoch(db, threadId)),
      isFenceCurrent: (fence: EpochFenceToken): boolean =>
        MailboxMod.isThreadEpochCurrent(db, fence.threadId, fence.expectedEpoch),
    });
    this.tasks = bindDbMethods(db, TASK_META_METHODS);
    this.sessions = bindDbMethods(db, THREAD_SESSION_METHODS);

    const fallbackBlobDir = traceDir ?? env.DESK_WORKSPACES_DIR ?? null;
    type OmitFallback<F extends (d: DatabaseSync, i: never) => unknown> = Omit<
      Parameters<F>[1],
      "fallbackBlobDir"
    >;
    this.receipts = Object.freeze({
      ...bindDbMethods(db, {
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
        listExecForThread: ReceiptStore.listExecReceiptsForThread,
      }),
      listTurnReceipts: (input: OmitFallback<typeof ReceiptStore.listTurnReceipts>) =>
        ReceiptStore.listTurnReceipts(db, { ...input, fallbackBlobDir }),
      recordTurnExecutions: (input: OmitFallback<typeof ReceiptStore.recordTurnExecutions>) =>
        ReceiptStore.recordTurnExecutions(db, { ...input, fallbackBlobDir }),
      inspect: (
        input: Parameters<typeof ReceiptStore.inspectReceipt>[1],
        workspacePath: string | null,
      ) => ReceiptStore.inspectReceipt(db, input, workspacePath, fallbackBlobDir),
      extractReadSetForThreads: (
        input: OmitFallback<typeof ReceiptStore.extractReadSetForThreads>,
      ) => ReceiptStore.extractReadSetForThreads(db, { ...input, fallbackBlobDir }),
      collectInheritedReadSlices: (input: OmitFallback<typeof collectInheritedReadSlices>) =>
        collectInheritedReadSlices(db, { ...input, fallbackBlobDir }),
    });
  }

  getTopicCapabilityPackIds(topicId: string): readonly CapabilityPackId[] {
    return this.getTopic(topicId)?.capabilityPackIds ?? [];
  }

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
