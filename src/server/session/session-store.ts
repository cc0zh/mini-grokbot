import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AgentType,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
} from "../../shared/agent-primitives.js";
import {
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  attentionItemSchema,
  attentionItemStatusSchema,
  attentionItemTypeSchema,
} from "../../shared/attention-protocol.js";
import type { DeskSendMessageResponse } from "../../shared/http.js";
import {
  type AssistantMessage,
  assistantMessageSchema,
  MESSAGE_SENDER_KINDS,
  type Message,
  type MessageSenderKind,
  messageSchema,
  type RawLlmUsage,
  RUN_FAILURES,
  RUN_OWNER_KINDS,
  RUN_STATUSES,
  type Run,
  type RunFailure,
  type RunOwnerKind,
  runSchema,
  runStatusSchema,
  SESSION_KINDS,
  type SecretarySession,
  type SessionKind,
  secretarySessionSchema,
  sessionKindSchema,
  type TaskLifecycleMode,
  type TaskMeta,
  type TaskRewoundMessageGroup,
  type TaskStageVisit,
  type TaskTodo,
  type Topic,
  taskMetaSchema,
  topicSchema,
  type UserMessage,
  userMessageSchema,
  WORKER_STATES,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
  workerSessionSchema,
} from "../../shared/session-protocol.js";
import { AGENT_TYPE_IDS } from "../infra/agent-catalog.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate, FrozenSessionL1Memory } from "../infra/prompt-xml.js";
import {
  decodeText,
  encodeText,
  nowIso,
  type Row,
  sqlEnumList,
  stmt,
} from "../infra/sql-primitives.js";
import { getSqliteExecutor, registerSchemaDdl } from "../infra/sqlite-executor.js";
import type { TraceSeedThread } from "../infra/trace-store.js";
import { PTC_LIMITS, type PtcStoreEntry, type PtcStorePort } from "../tools/ptc/contracts.js";
import { bindTranscript } from "./conversation-paging.js";
import { createReceiptStore } from "./session-receipts.js";
import type { AttentionPayloadMap, InheritedFileReadBaseline } from "./session-types.js";
import {
  closeReasons,
  type WorkingStateDelta,
  type WorkingStateDrop,
  type WorkingStateEntry,
  type WorkingStateOperation,
  workingStateKinds,
  workingStateOperation,
} from "./working-state.js";

const MAILBOX_SIGNAL_KINDS = [
  "human_turn",
  "steered_receipt",
  "parent_notice",
  "worker_dispatch",
] as const;

const WORKER_ASK_RELAY_STATUSES = [
  "pending_secretary",
  "escalated_human",
  "answered",
  "canceled",
] as const;

type WorkerAskRelayStatus = (typeof WORKER_ASK_RELAY_STATUSES)[number];

type AttentionCreateInput = {
  [K in AttentionItemType]: {
    readonly type: K;
    readonly topicId: string;
    readonly workerSessionId?: string | null;
    readonly payload?: AttentionPayloadMap[K];
  };
}[AttentionItemType];

interface StoredThreadMetaJson {
  initialized?: boolean;
  lifecycleMode?: TaskLifecycleMode;
  stage?: string | null;
  stageHistory?: TaskStageVisit[];
  bounceCount?: number;
  todos?: TaskTodo[];
  originSessionId?: string | null;
  originMessageId?: string | null;
  originText?: string;
  rewoundMessageGroups?: TaskRewoundMessageGroup[];
  verifyCommand?: string | null;
  writeScope?: string[];
  subagentMode?: "scout" | "subworker";
  frozenL1Memory?: FrozenSessionL1Memory;
  frozenPromptPrefix?: string;
  inheritedFileReads?: Record<string, InheritedFileReadBaseline>;
  scoutHandoffConsumedRunId?: string | null;
  seededScoutRunIds?: string[];
}

export interface StoredParentNoticeItem {
  readonly id: number;
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly fingerprint: string;
  readonly wake: boolean;
  readonly update: DeskQueuedUpdate;
}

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

const SESSION_SCHEMA_DDL = `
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
    ended_at TEXT,\n    failure_code TEXT CHECK (failure_code IN (${runFailures})),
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

  CREATE VIEW IF NOT EXISTS session_live_messages AS
    SELECT m.rowid AS message_rowid, m.*
    FROM messages m JOIN threads t ON t.id = m.thread_id
    WHERE NOT EXISTS (
      SELECT 1 FROM json_each(t.meta_json, '$.rewoundMessageGroups') g,
                    json_each(g.value, '$.excludedMessageIds') x
      WHERE x.value = m.id
    );

  CREATE TABLE IF NOT EXISTS ptc_store_versions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    run_id TEXT NOT NULL,
    key TEXT NOT NULL CHECK (json_type(key)='text'),
    value_type TEXT NOT NULL CHECK (value_type IN ('Array','Object','Number','Boolean','String','null')),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND ${PTC_LIMITS.maxBridgeMessageBytes}
      AND bytes=length(CAST(value_json AS BLOB))),
    desc TEXT CHECK (desc IS NULL OR json_type(desc)='text'),
    created_at TEXT NOT NULL,
    FOREIGN KEY (thread_id, run_id) REFERENCES runs(thread_id,id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ptc_versions_by_key ON ptc_store_versions(thread_id,key,seq DESC);
  CREATE INDEX IF NOT EXISTS ptc_versions_by_run ON ptc_store_versions(thread_id,run_id);

  -- Rewind changes the transcript and the MVCC view in the same transaction.
  -- A branch restored from a backup checkpoint can see its old versions again.
  CREATE VIEW IF NOT EXISTS ptc_live_versions AS
    SELECT v.* FROM ptc_store_versions v
    JOIN runs r ON r.thread_id=v.thread_id AND r.id=v.run_id
    JOIN session_live_messages m ON m.thread_id=r.thread_id AND m.id=r.input_message_id
    WHERE NOT EXISTS (
      SELECT 1 FROM messages a WHERE a.thread_id=r.thread_id AND a.run_id=r.id
      AND NOT EXISTS (SELECT 1 FROM session_live_messages live
        WHERE live.thread_id=a.thread_id AND live.id=a.id)
    );

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, json_extract(new.text, '$'));
  END;
  CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, json_extract(new.text, '$'));
  END;
  CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
  END;
  INSERT INTO messages_fts(rowid, text)
    SELECT m.rowid, json_extract(m.text, '$') FROM messages m
    WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.rowid);

  CREATE TABLE IF NOT EXISTS working_state_entries (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (${sqlEnumList(workingStateKinds)})),
    text TEXT NOT NULL CHECK (json_type(text) = 'text'),
    replaces TEXT CHECK (replaces IS NULL OR (kind = 'correction' AND json_type(replaces) = 'text')),
    supersedes TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'done')),
    close_reason TEXT CHECK (close_reason IN (${sqlEnumList(closeReasons)})),
    close_note TEXT CHECK (close_note IS NULL OR json_type(close_note) = 'text'),
    source_message_id TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('compactor', 'front', 'user')),
    inferred INTEGER NOT NULL DEFAULT 1 CHECK (inferred IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, id),
    UNIQUE (thread_id, kind, source_message_id),
    FOREIGN KEY (thread_id, source_message_id) REFERENCES messages(thread_id, id),
    CHECK ((status = 'done') = (close_reason IS NOT NULL)),
    CHECK (status = 'done' OR close_note IS NULL)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS working_state_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    operation_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    operation_json TEXT NOT NULL CHECK (json_type(operation_json) = 'object'),
    created_at TEXT NOT NULL,
    UNIQUE (thread_id, operation_id),
    FOREIGN KEY (thread_id, source_message_id) REFERENCES messages(thread_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS working_state_by_thread ON working_state_events(thread_id, seq);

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

/* -------------------------------------------------------------------------- */
/* 1. Private Row Mappers (0 Exports)                                         */
/* -------------------------------------------------------------------------- */

function parseRawThreadMeta(row: Row): StoredThreadMetaJson {
  try {
    return JSON.parse(String(row.meta_json ?? "{}")) as StoredThreadMetaJson;
  } catch {
    return {};
  }
}

function parseTaskMetaFromThreadRow(row: Row): TaskMeta | null {
  const raw = parseRawThreadMeta(row);
  if (!raw.initialized) return null;
  const ts = String(row.updated_at ?? nowIso());
  return taskMetaSchema.parse({
    taskId: String(row.id),
    lifecycleMode: raw.lifecycleMode ?? "ephemeral",
    stage: raw.stage ?? null,
    stageHistory: Array.isArray(raw.stageHistory) ? raw.stageHistory : [],
    bounceCount: Number(raw.bounceCount ?? 0),
    todos: Array.isArray(raw.todos) ? raw.todos : [],
    originSessionId: raw.originSessionId ?? null,
    originMessageId: raw.originMessageId ?? null,
    originText: typeof raw.originText === "string" ? raw.originText : "",
    activeExecCount: Math.max(0, Number(row.active_exec_count ?? 0)),
    lastHeartbeatAt: String(row.last_heartbeat_at ?? ts),
    undeliveredCompletion: Number(row.undelivered_completion ?? 0) === 1,
    rewoundMessageGroups: Array.isArray(raw.rewoundMessageGroups) ? raw.rewoundMessageGroups : [],
    updatedAt: ts,
  });
}

function topicFromRow(row: Row): Topic {
  return topicSchema.parse({
    id: row.id,
    title: decodeText(row.title),
    capabilityPackIds: JSON.parse(String(row.capability_pack_ids ?? "[]")),
    autoDispatch: Number(row.auto_dispatch) === 1,
    memoryDoc: "",
    workspacePath: row.workspace_path ?? null,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function workerFromRow(row: Row): WorkerSession {
  const decodedSummary =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return workerSessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: row.session_kind === "subagent" ? "subagent" : "coworker",
    agentType: row.agent_type ?? "general",
    topicId: row.topic_id,
    parentThreadId: row.parent_thread_id ?? null,
    workflowRunId: row.workflow_run_id ?? null,
    workflowNodeId: row.workflow_node_id ?? null,
    dismissedAt:
      row.dismissed_at !== null && row.dismissed_at !== undefined ? Number(row.dismissed_at) : null,
    handoffSummary: decodedSummary.length > 0 ? decodedSummary : null,
    workerState: row.worker_state,
    lastReceipt: row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null,
    taskMeta: parseTaskMetaFromThreadRow(row),
    depth: row.depth !== null && row.depth !== undefined ? Number(row.depth) : 1,
    activeSnapshotId: row.active_snapshot_id ?? null,
    allowedPacks: row.allowed_packs_json ? JSON.parse(String(row.allowed_packs_json)) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function secretaryFromRow(row: Row): SecretarySession {
  const decodedSummary =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return secretarySessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "secretary",
    agentType: "general",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    handoffSummary: decodedSummary.length > 0 ? decodedSummary : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function messageFromRow(row: Row): Message {
  const rawThinking =
    row.thinking_text !== null && row.thinking_text !== undefined
      ? decodeText(row.thinking_text)
      : "";
  const thinkingText = rawThinking.length > 0 ? rawThinking : null;
  if (row.role === "user") {
    return messageSchema.parse({
      author: "user",
      id: row.id,
      senderKind: row.sender_kind ?? "user",
      text: decodeText(row.text),
      createdAt: row.created_at,
    });
  }
  return messageSchema.parse({
    author: "assistant",
    id: row.id,
    runId: row.run_id,
    senderKind: row.sender_kind ?? "coworker",
    text: decodeText(row.text),
    thinkingText,
    createdAt: row.created_at,
  });
}

function attentionFromRow(row: Row): AttentionItem {
  return attentionItemSchema.parse({
    id: row.id,
    type: row.type,
    status: row.status,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    payload: JSON.parse(String(row.payload_json ?? "{}")),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  });
}

function extractRunUsage(row: Row): RawLlmUsage | undefined {
  const hasUsage =
    row.input_tokens != null ||
    row.output_tokens != null ||
    row.cache_read_tokens != null ||
    row.cache_write_tokens != null;
  if (!hasUsage) return undefined;
  return {
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cacheReadTokens: Number(row.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
  };
}

function runFromRow(row: Row): Run {
  const usage = extractRunUsage(row);
  const base = {
    id: row.id,
    inputMessageId: row.input_message_id,
    ownerKind: row.owner_kind ?? "system",
    startedAt: row.started_at,
    ...(usage ? { usage } : {}),
  };
  if (row.status === "running") {
    return runSchema.parse({ ...base, status: "running" });
  }
  if (row.status === "completed") {
    return runSchema.parse({
      ...base,
      status: "completed",
      endedAt: row.ended_at,
    });
  }
  const rawDetail = row.failure_detail != null ? decodeText(row.failure_detail).trim() : "";
  return runSchema.parse({
    ...base,
    status: "failed",
    endedAt: row.ended_at,
    reason: row.failure_code,
    ...(rawDetail.length > 0 ? { detail: rawDetail } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* 2. Task Meta, Rewind Exclusion & Stage Transition Helpers                  */
/* -------------------------------------------------------------------------- */

export function isMessageExcludedByRewind(
  messageId: string,
  groups: readonly TaskRewoundMessageGroup[] | undefined,
): boolean {
  if (!groups || groups.length === 0) return false;
  return groups.some((g) => g.excludedMessageIds.includes(messageId));
}

export function getTaskMeta(db: DatabaseSync, taskId: string): TaskMeta | null {
  const row = stmt(
    db,
    `SELECT t.id, t.meta_json, t.last_heartbeat_at, t.undelivered_completion, t.updated_at,
            COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
     FROM threads t WHERE t.id = ?`,
  ).get(taskId);
  return row ? parseTaskMetaFromThreadRow(row) : null;
}

export function validateTaskStage(
  topicStages: readonly string[],
  stage: string | null | undefined,
):
  | { ok: true; stage: string | null | undefined }
  | { ok: false; code: "invalid_stage"; allowedStages: readonly string[] } {
  if (stage === undefined || stage === null) return { ok: true, stage };
  const trimmed = stage.trim();
  if (!trimmed) return { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  if (topicStages.length > 0) {
    return topicStages.includes(trimmed)
      ? { ok: true, stage: trimmed }
      : { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  }
  if ([...trimmed].length > 16 || /[\s，,。；;：:（）()[\]|]/.test(trimmed)) {
    return { ok: false, code: "invalid_stage", allowedStages: [] };
  }
  return { ok: true, stage: trimmed };
}

export function listWorkerThreadIdsByTopic(db: DatabaseSync, topicId: string): string[] {
  return stmt(
    db,
    "SELECT id FROM threads WHERE session_kind IN ('coworker', 'subagent') AND topic_id = ? ORDER BY rowid ASC",
  )
    .all(topicId)
    .map((r) => String(r.id));
}

function writeTaskMeta(db: DatabaseSync, meta: TaskMeta): void {
  const existingRow = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(meta.taskId) as
    | Row
    | undefined;
  const preserved = existingRow ? parseRawThreadMeta(existingRow) : {};
  const payload: StoredThreadMetaJson = {
    ...preserved,
    initialized: true,
    lifecycleMode: meta.lifecycleMode,
    stage: meta.stage,
    stageHistory: meta.stageHistory,
    bounceCount: meta.bounceCount,
    todos: meta.todos,
    originSessionId: meta.originSessionId,
    originMessageId: meta.originMessageId,
    originText: meta.originText,
    rewoundMessageGroups: meta.rewoundMessageGroups,
  };
  stmt(
    db,
    `UPDATE threads
     SET meta_json = ?, last_heartbeat_at = ?, undelivered_completion = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    JSON.stringify(payload),
    meta.lastHeartbeatAt,
    meta.undeliveredCompletion ? 1 : 0,
    meta.updatedAt,
    meta.taskId,
  );
}

function applyStageTransition(input: {
  existing: TaskMeta;
  topicStages: readonly string[];
  safePatchStage: string | null;
  nextHistory: TaskStageVisit[];
  ts: string;
  cleanNote: string | undefined;
  bounce?: boolean | undefined;
  markDone?: boolean | undefined;
  checkpointId?: string | null | undefined;
}): { nextStage: string | null; bounceDelta: number } {
  const { existing, topicStages, safePatchStage, nextHistory, ts, cleanNote } = input;
  const prevIdx = existing.stage ? topicStages.indexOf(existing.stage) : -1;
  const nextIdx = safePatchStage ? topicStages.indexOf(safePatchStage) : -1;
  const revisited =
    safePatchStage !== null && existing.stageHistory.some((e) => e.stage === safePatchStage);
  const isBounce =
    input.bounce === true || (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx) || revisited;
  const lastIdx = nextHistory.length - 1;
  const prevVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
  if (prevVisit && prevVisit.status === "active") {
    nextHistory[lastIdx] = { ...prevVisit, status: isBounce ? "bounced" : "passed" };
  }
  if (safePatchStage !== null) {
    nextHistory.push({
      stage: safePatchStage,
      enteredAt: ts,
      status: input.markDone ? "done" : "active",
      checkpointId: input.checkpointId ?? null,
      ...(cleanNote ? { note: cleanNote } : {}),
    });
  }
  return { nextStage: safePatchStage, bounceDelta: isBounce ? 1 : 0 };
}

function applySameStageUpdate(input: {
  nextStage: string | null;
  topicStages: readonly string[];
  nextHistory: TaskStageVisit[];
  ts: string;
  cleanNote: string | undefined;
  bounce?: boolean | undefined;
  markDone?: boolean | undefined;
  checkpointId?: string | null | undefined;
}): { nextStage: string | null; bounceDelta: number } {
  const { nextStage, topicStages, nextHistory, ts, cleanNote } = input;
  const targetStage = nextStage ?? topicStages[0] ?? "执行";
  if (input.bounce === true) {
    if (targetStage) {
      nextHistory.push({
        stage: targetStage,
        enteredAt: ts,
        status: "bounced",
        checkpointId: input.checkpointId ?? null,
        ...(cleanNote ? { note: cleanNote } : {}),
      });
    }
    return { nextStage, bounceDelta: 1 };
  }
  if (cleanNote && targetStage && !input.markDone && input.checkpointId === undefined) {
    nextHistory.push({
      stage: targetStage,
      enteredAt: ts,
      status: "active",
      checkpointId: null,
      note: cleanNote,
    });
    return { nextStage, bounceDelta: 0 };
  }
  const lastIdx = nextHistory.length - 1;
  const lastVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
  const canAmend =
    lastVisit !== undefined &&
    lastVisit.status !== "bounced" &&
    (!cleanNote || !lastVisit.note || lastVisit.note === cleanNote);
  if (canAmend) {
    nextHistory[lastIdx] = {
      ...lastVisit,
      ...(input.markDone ? { status: "done" as const } : {}),
      ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
    };
  } else if (targetStage && (input.markDone || cleanNote)) {
    nextHistory.push({
      stage: targetStage,
      enteredAt: ts,
      status: input.markDone ? "done" : "active",
      checkpointId: input.checkpointId ?? null,
      ...(cleanNote ? { note: cleanNote } : {}),
    });
  }
  return { nextStage, bounceDelta: 0 };
}

function getThreadInheritedFileReads(
  db: DatabaseSync,
  threadId: string,
): Record<string, InheritedFileReadBaseline> {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return {};
  const parsed = parseRawThreadMeta(row);
  if (!parsed.inheritedFileReads || typeof parsed.inheritedFileReads !== "object") return {};
  const out: Record<string, InheritedFileReadBaseline> = {};
  for (const [relPath, entry] of Object.entries(parsed.inheritedFileReads)) {
    if (
      entry &&
      typeof entry.path === "string" &&
      typeof entry.sha256 === "string" &&
      typeof entry.receiptId === "string"
    ) {
      out[relPath] = entry;
    }
  }
  return out;
}

function mergeThreadInheritedFileReads(
  db: DatabaseSync,
  threadId: string,
  incoming: Readonly<Record<string, InheritedFileReadBaseline>>,
): number {
  const entries = Object.entries(incoming);
  if (entries.length === 0) return 0;
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return 0;
  const current: StoredThreadMetaJson = parseRawThreadMeta(row);
  const merged: Record<string, InheritedFileReadBaseline> = {
    ...(current.inheritedFileReads ?? {}),
  };
  for (const [relPath, item] of entries) {
    merged[relPath] = item;
  }
  current.inheritedFileReads = merged;
  stmt(db, "UPDATE threads SET meta_json = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify(current),
    nowIso(),
    threadId,
  );
  return entries.length;
}

function sqlUsageParams(
  usage?: RawLlmUsage,
): readonly [number | null, number | null, number | null, number | null] {
  if (!usage) return [null, null, null, null];
  return [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
}

function inferDefaultAssistantSenderKind(row: Row | undefined): MessageSenderKind {
  if (!row) return "coworker";
  if (row.session_kind === "secretary") return "secretary";
  if (row.session_kind === "subagent") {
    return row.workflow_run_id ? "workflow" : "subagent";
  }
  return "coworker";
}

/* -------------------------------------------------------------------------- */
/* 3. Unified SessionStore                                                    */
/* -------------------------------------------------------------------------- */

export type SessionStore = ReturnType<typeof createSessionStore>;

export function createSessionStore(
  db: DatabaseSync,
  traceDir: string | null = null,
  env: NodeJS.ProcessEnv = process.env,
) {
  const executor = getSqliteExecutor(db);
  executor.ensureModuleDdl("sessions", SESSION_SCHEMA_DDL);

  function ptcIndex(threadId: string): PtcStoreEntry[] {
    // Only project metadata. Read value_json lazily by the pinned version number.
    return stmt(
      db,
      `SELECT seq,key,value_type,bytes,desc FROM ptc_store_versions
      WHERE seq IN (SELECT max(seq) FROM ptc_live_versions WHERE thread_id=? GROUP BY key)
      ORDER BY seq DESC`,
    )
      .all(threadId)
      .map((row) => ({
        seq: Number(row.seq),
        key: decodeText(row.key),
        type: row.value_type as PtcStoreEntry["type"],
        bytes: Number(row.bytes),
        ...(row.desc === null ? {} : { desc: decodeText(row.desc) }),
      }));
  }

  function bindPtcStore(threadId: string, runId: string, epoch: number): PtcStorePort {
    const live = () =>
      Boolean(
        stmt(
          db,
          `SELECT 1 FROM threads t
      JOIN runs r ON r.thread_id=t.id
      JOIN session_live_messages m ON m.thread_id=t.id AND m.id=r.input_message_id
      WHERE t.id=? AND t.run_epoch=? AND r.id=? AND r.status='running'`,
        ).get(threadId, epoch, runId),
      );
    return {
      index: () => (live() ? ptcIndex(threadId) : []),
      read(key, seq) {
        if (!live()) return undefined;
        const row = stmt(
          db,
          `SELECT value_json FROM ptc_live_versions
          WHERE thread_id=? AND key=? AND seq=?`,
        ).get(threadId, encodeText(key), seq);
        return row ? String(row.value_json) : undefined;
      },
      commit(writes, canPublish) {
        executor.transaction(() => {
          if (!canPublish() || !live()) throw new Error("PTC stale or cancelled run");
          const previous = new Map(ptcIndex(threadId).map((entry) => [entry.key, entry]));
          const latest = new Map(writes.map((write) => [write.key, write]));
          const insert = stmt(
            db,
            `INSERT INTO ptc_store_versions
            (thread_id,run_id,key,value_type,value_json,bytes,desc,created_at)
            VALUES (?,?,?,?,?,?,?,?)`,
          );
          let total = 0;
          for (const row of previous.values()) if (!latest.has(row.key)) total += row.bytes;
          const created = nowIso();
          for (const { key, valueJson, desc } of latest.values()) {
            if (typeof key !== "string" || !key.length || key.length > PTC_LIMITS.maxKeyLength)
              throw new TypeError("PTC store key must contain 1..256 characters");
            if (typeof valueJson !== "string" || (desc !== undefined && typeof desc !== "string"))
              throw new TypeError("Invalid PTC store entry");
            const bytes = Buffer.byteLength(valueJson);
            if (bytes > PTC_LIMITS.maxBridgeMessageBytes)
              throw new RangeError("PTC stored value exceeds 16 MiB");
            total += bytes;
            if (total > PTC_LIMITS.maxStoreBytes)
              throw new RangeError("PTC session quota exceeds 32 MiB");
            const value: unknown = JSON.parse(valueJson);
            const type: PtcStoreEntry["type"] =
              value === null
                ? "null"
                : Array.isArray(value)
                  ? "Array"
                  : typeof value === "object"
                    ? "Object"
                    : typeof value === "number"
                      ? "Number"
                      : typeof value === "boolean"
                        ? "Boolean"
                        : "String";
            const label =
              desc?.slice(0, PTC_LIMITS.maxDescriptionLength) ?? previous.get(key)?.desc;
            insert.run(
              threadId,
              runId,
              encodeText(key),
              type,
              valueJson,
              bytes,
              label === undefined ? null : encodeText(label),
              created,
            );
          }
          if (!canPublish() || !live()) throw new Error("PTC publication cancelled");
        });
      },
    };
  }
  const ptc = Object.freeze({ index: ptcIndex, forRun: bindPtcStore });

  // Only the projection is mutable. Both live application and replay use this transition,
  // including the target of a correction (one operation, one event).
  function projectLedgerOperation(
    threadId: string,
    id: string,
    op: WorkingStateOperation,
    at: string,
  ): WorkingStateDrop | null {
    if (op.op === "close") {
      const result = stmt(
        db,
        `UPDATE working_state_entries
        SET status='done', close_reason=?, close_note=?, updated_at=?
        WHERE thread_id=? AND id=? AND status='active'`,
      ).run(op.reason, op.note ? encodeText(op.note) : null, at, threadId, id);
      return result.changes ? null : "target-not-active";
    }
    if (
      stmt(
        db,
        `SELECT 1 FROM working_state_entries
        WHERE thread_id=? AND kind=? AND source_message_id=?`,
      ).get(threadId, op.kind, op.sourceMessageId)
    )
      return "duplicate";
    if (op.supersedes) {
      const target = stmt(
        db,
        `UPDATE working_state_entries SET status='superseded', updated_at=?
        WHERE thread_id=? AND id=? AND status='active'`,
      ).run(at, threadId, op.supersedes);
      if (!target.changes) return "target-not-active";
    }
    stmt(
      db,
      `INSERT INTO working_state_entries
      (thread_id,id,kind,text,replaces,supersedes,status,source_message_id,author,inferred,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'active',?,'compactor',1,?,?)`,
    ).run(
      threadId,
      id,
      op.kind,
      encodeText(op.text),
      op.kind === "correction" && op.replaces ? encodeText(op.replaces) : null,
      op.supersedes ?? null,
      op.sourceMessageId,
      at,
      at,
    );
    return null;
  }

  function rebuildWorkingState(threadId: string) {
    stmt(db, "DELETE FROM working_state_entries WHERE thread_id=?").run(threadId);
    const events = stmt(
      db,
      `SELECT e.* FROM working_state_events e
      JOIN session_live_messages m ON m.thread_id=e.thread_id AND m.id=e.source_message_id
      WHERE e.thread_id=? ORDER BY e.seq`,
    ).all(threadId);
    for (const event of events) {
      const op = workingStateOperation.parse(JSON.parse(String(event.operation_json)));
      // If a target itself left this branch, dependent closes/replacements have no effect.
      projectLedgerOperation(threadId, String(event.entry_id), op, String(event.created_at));
    }
  }

  const workingState = Object.freeze({
    list(threadId: string): WorkingStateEntry[] {
      return stmt(db, "SELECT * FROM working_state_entries WHERE thread_id=? ORDER BY rowid")
        .all(threadId)
        .map((row) => ({
          id: String(row.id),
          kind: row.kind as WorkingStateEntry["kind"],
          text: decodeText(row.text),
          replaces: row.replaces == null ? null : decodeText(row.replaces),
          supersedes: row.supersedes == null ? null : String(row.supersedes),
          status: row.status as WorkingStateEntry["status"],
          closeReason: row.close_reason as WorkingStateEntry["closeReason"],
          closeNote: row.close_note == null ? null : decodeText(row.close_note),
          sourceMessageId: String(row.source_message_id),
          author: row.author as WorkingStateEntry["author"],
          inferred: Boolean(row.inferred),
          createdAt: String(row.created_at),
          updatedAt: String(row.updated_at),
        }));
    },

    applyDelta({ threadId, batchId, coveredMessageIds, operations }: WorkingStateDelta) {
      if (!batchId.trim()) throw new TypeError("batchId is required");
      return executor.transaction(() => {
        const covered = new Set(coveredMessageIds);
        const alreadyApplied = stmt(
          db,
          "SELECT 1 FROM working_state_events WHERE thread_id=? AND operation_id=?",
        );
        const live = stmt(db, "SELECT 1 FROM session_live_messages WHERE thread_id=? AND id=?");
        const insert = stmt(
          db,
          `INSERT INTO working_state_events
          (thread_id,operation_id,entry_id,source_message_id,operation_json,created_at)
          VALUES (?,?,?,?,?,?)`,
        );
        const at = nowIso();
        const drops: Array<{ index: number; reason: WorkingStateDrop }> = [];
        const entryIds: string[] = [];
        let replayed = 0;
        operations.forEach((raw, index) => {
          const operationId = `${batchId}:${index}`;
          if (alreadyApplied.get(threadId, operationId)) {
            replayed++;
            return;
          }
          const parsed = workingStateOperation.safeParse(raw);
          if (!parsed.success) {
            const badSource = parsed.error.issues.some(
              (issue) => issue.path[0] === "sourceMessageId",
            );
            drops.push({ index, reason: badSource ? "source-out-of-range" : "invalid" });
            return;
          }
          const op = parsed.data;
          if (!covered.has(op.sourceMessageId) || !live.get(threadId, op.sourceMessageId)) {
            drops.push({ index, reason: "source-out-of-range" });
            return;
          }
          if (op.op === "add" && op.kind !== "correction") delete op.replaces;
          const id = op.op === "close" ? op.entryId : randomUUID();
          const reason = projectLedgerOperation(threadId, id, op, at);
          if (reason) {
            drops.push({ index, reason });
            return;
          }
          insert.run(threadId, operationId, id, op.sourceMessageId, JSON.stringify(op), at);
          entryIds.push(id);
        });
        return { written: entryIds.length, entryIds, replayed, dropped: drops.length, drops };
      });
    },
  });

  function getTopic(topicId: string): Topic | null {
    const row = stmt(db, "SELECT * FROM topics WHERE id = ?").get(topicId);
    return row ? topicFromRow(row) : null;
  }

  function getSecretarySession(): SecretarySession | null {
    const row = stmt(db, "SELECT * FROM threads WHERE session_kind = 'secretary' LIMIT 1").get();
    return row ? secretaryFromRow(row) : null;
  }

  function getWorkerSession(workerSessionId: string): WorkerSession | null {
    const row = stmt(
      db,
      `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t WHERE t.id = ? AND t.session_kind IN ('coworker', 'subagent')`,
    ).get(workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  function updateWorkerState(workerSessionId: string, state: WorkerState): WorkerSession | null {
    const row = stmt(
      db,
      "UPDATE threads SET worker_state = ?, updated_at = ? WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *",
    ).get(state, nowIso(), workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  function resolveDefaultUserSenderKind(
    threadId: string,
    ownerKind: RunOwnerKind,
  ): MessageSenderKind {
    if (ownerKind === "human") return "user";
    if (ownerKind === "secretary" || ownerKind === "schedule") return "secretary";
    const threadRow = stmt(
      db,
      "SELECT session_kind, workflow_run_id, parent_thread_id FROM threads WHERE id = ?",
    ).get(threadId);
    if (threadRow?.workflow_run_id != null) return "workflow";
    if (threadRow?.session_kind === "subagent") {
      if (threadRow.parent_thread_id != null) {
        const parentRow = stmt(db, "SELECT session_kind FROM threads WHERE id = ?").get(
          String(threadRow.parent_thread_id),
        );
        if (parentRow?.session_kind === "secretary") return "secretary";
      }
      return "coworker";
    }
    return "user";
  }

  function getActiveRunInfo(threadId: string): {
    id: string;
    ownerKind: RunOwnerKind;
    activeExecCount: number;
    lastHeartbeatAt: string | null;
  } | null {
    const row = stmt(
      db,
      "SELECT id, owner_kind, active_exec_count, last_heartbeat_at FROM runs WHERE thread_id = ? AND status = 'running' LIMIT 1",
    ).get(threadId);
    if (!row) return null;
    return {
      id: String(row.id),
      ownerKind: String(row.owner_kind ?? "system") as RunOwnerKind,
      activeExecCount: Number(row.active_exec_count ?? 0),
      lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
    };
  }

  function failAllRunningRuns(threadId: string, reason: RunFailure): number {
    const res = stmt(
      db,
      "UPDATE runs SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ? WHERE thread_id = ? AND status = 'running'",
    ).run(nowIso(), reason, threadId);
    return Number(res.changes);
  }

  function readEpoch(threadId: string): number | null {
    const row = stmt(db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
    return row ? Number(row.run_epoch ?? 0) : null;
  }

  const epochListeners = new Set<(threadId: string) => void>();
  const admissionListeners = new Set<(threadId: string, input: string) => void>();

  function bumpThreadEpoch(threadId: string): number {
    const row = stmt(
      db,
      "UPDATE threads SET run_epoch = run_epoch + 1, updated_at = ? WHERE id = ? RETURNING run_epoch",
    ).get(nowIso(), threadId);
    if (row)
      executor.afterCommit(() => {
        for (const invalidate of epochListeners) invalidate(threadId);
      });
    return row ? Number(row.run_epoch ?? 0) : 0;
  }

  function isThreadEpochCurrent(threadId: string, expectedEpoch: number): boolean {
    return readEpoch(threadId) === expectedEpoch;
  }

  function cancelPendingWorkerAskRelays(workerSessionId: string, epoch?: number): number {
    const res = stmt(
      db,
      "UPDATE worker_ask_relays SET status = 'canceled', updated_at = ? WHERE worker_session_id = ? AND status IN ('pending_secretary', 'escalated_human') AND (? IS NULL OR worker_epoch = ?)",
    ).run(nowIso(), workerSessionId, epoch ?? null, epoch ?? null);
    return Number(res.changes ?? 0);
  }

  function setAutoRetryCount(workerSessionId: string, count: number): void {
    stmt(db, "UPDATE threads SET auto_retry_count = ?, updated_at = ? WHERE id = ?").run(
      Math.max(0, count),
      nowIso(),
      workerSessionId,
    );
  }

  function setHandoffBoundary(
    threadId: string,
    handoffSummary: string,
    boundaryMsgId: string | null,
  ): void {
    stmt(
      db,
      `UPDATE threads
       SET handoff_summary = ?, handoff_boundary_msg_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(encodeText(handoffSummary), boundaryMsgId, nowIso(), threadId);
  }

  function getHandoffContext(threadId: string): {
    handoffSummary: string | null;
    boundaryMsgId: string | null;
  } {
    const row = stmt(
      db,
      "SELECT handoff_summary, handoff_boundary_msg_id FROM threads WHERE id = ?",
    ).get(threadId);
    if (!row) return { handoffSummary: null, boundaryMsgId: null };
    const raw =
      row.handoff_summary !== null && row.handoff_summary !== undefined
        ? String(decodeText(row.handoff_summary))
        : "";
    return {
      handoffSummary: raw.length > 0 ? raw : null,
      boundaryMsgId: row.handoff_boundary_msg_id ? String(row.handoff_boundary_msg_id) : null,
    };
  }

  const mailbox = Object.freeze({
    enqueueHumanTurn(input: {
      threadId: string;
      submissionId: string;
      text: string;
      topicId?: string;
      message: UserMessage;
    }): void {
      const ts = nowIso();
      stmt(
        db,
        `INSERT INTO session_mailbox (
         target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at
       ) VALUES (?, 'human_turn', ?, '', 1, 100, ?, ?, ?, ?)`,
      ).run(
        input.threadId,
        `${input.submissionId}:${randomUUID().slice(0, 8)}`,
        encodeText(input.text),
        JSON.stringify({
          submissionId: input.submissionId,
          ...(input.topicId ? { topicId: input.topicId } : {}),
          message: input.message,
        }),
        ts,
        ts,
      );
      cancelPendingWorkerAskRelays(input.threadId);
    },

    shiftHumanTurn(threadId: string): {
      readonly id: number;
      readonly threadId: string;
      readonly submissionId: string;
      readonly text: string;
      readonly topicId?: string;
      readonly message: UserMessage;
    } | null {
      const row = stmt(
        db,
        `SELECT id, target_thread_id, text, payload_json
       FROM session_mailbox
       WHERE target_thread_id = ? AND signal_kind = 'human_turn'
       ORDER BY priority DESC, id ASC LIMIT 1`,
      ).get(threadId);
      if (!row) return null;
      stmt(db, "DELETE FROM session_mailbox WHERE id = ?").run(Number(row.id));
      const payload = JSON.parse(String(row.payload_json)) as {
        submissionId: string;
        topicId?: string;
        message: UserMessage;
      };
      return {
        id: Number(row.id),
        threadId: String(row.target_thread_id),
        submissionId: payload.submissionId,
        text: decodeText(row.text),
        ...(payload.topicId ? { topicId: payload.topicId } : {}),
        message: payload.message,
      };
    },

    clearHumanTurns(threadId?: string): void {
      if (threadId) {
        stmt(
          db,
          "DELETE FROM session_mailbox WHERE signal_kind = 'human_turn' AND target_thread_id = ?",
        ).run(threadId);
      } else {
        stmt(db, "DELETE FROM session_mailbox WHERE signal_kind = 'human_turn'").run();
      }
    },

    getSteeredReceipt(
      threadId: string,
      submissionId: string,
    ): { text: string; response: DeskSendMessageResponse } | null {
      const row = stmt(
        db,
        `SELECT text, payload_json FROM session_mailbox
       WHERE target_thread_id = ? AND signal_kind = 'steered_receipt' AND dedup_key = ?`,
      ).get(threadId, submissionId);
      if (!row) return null;
      return {
        text: decodeText(row.text),
        response: JSON.parse(String(row.payload_json)) as DeskSendMessageResponse,
      };
    },

    saveSteeredReceipt(
      threadId: string,
      submissionId: string,
      text: string,
      response: DeskSendMessageResponse,
    ): void {
      const ts = nowIso();
      stmt(
        db,
        `INSERT INTO session_mailbox (
         target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at
       ) VALUES (?, 'steered_receipt', ?, '', 0, 0, ?, ?, ?, ?)
       ON CONFLICT(target_thread_id, signal_kind, dedup_key) DO UPDATE SET
         text = excluded.text,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      ).run(threadId, submissionId, encodeText(text), JSON.stringify(response), ts, ts);
    },

    getParentNoticeMeta(
      targetThreadId: string,
      dedupKey: string,
    ): { fingerprint: string; wake: boolean } | null {
      const row = stmt(
        db,
        `SELECT fingerprint, wake FROM session_mailbox
       WHERE target_thread_id = ? AND signal_kind = 'parent_notice' AND dedup_key = ?`,
      ).get(targetThreadId, dedupKey);
      if (!row) return null;
      return {
        fingerprint: String(row.fingerprint ?? ""),
        wake: Number(row.wake ?? 0) === 1,
      };
    },

    upsertParentNotice(input: {
      targetThreadId: string;
      dedupKey: string;
      fingerprint: string;
      wake: boolean;
      update: DeskQueuedUpdate;
    }): void {
      const ts = nowIso();
      stmt(
        db,
        `INSERT INTO session_mailbox (
         target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at
       ) VALUES (?, 'parent_notice', ?, ?, ?, 20, ?, ?, ?, ?)
       ON CONFLICT(target_thread_id, signal_kind, dedup_key) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         wake = excluded.wake,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      ).run(
        input.targetThreadId,
        input.dedupKey,
        input.fingerprint,
        input.wake ? 1 : 0,
        encodeText(""),
        JSON.stringify(input.update),
        ts,
        ts,
      );
    },

    hasWakeParentNotices(targetThreadId?: string): boolean {
      const row = targetThreadId
        ? stmt(
            db,
            "SELECT 1 FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = ? AND wake = 1 LIMIT 1",
          ).get(targetThreadId)
        : stmt(
            db,
            "SELECT 1 FROM session_mailbox WHERE signal_kind = 'parent_notice' AND wake = 1 LIMIT 1",
          ).get();
      return Boolean(row);
    },

    listParentNotices(targetThreadId?: string): StoredParentNoticeItem[] {
      const rows = targetThreadId
        ? stmt(
            db,
            `SELECT id, target_thread_id, dedup_key, fingerprint, wake, payload_json
           FROM session_mailbox
           WHERE signal_kind = 'parent_notice' AND target_thread_id = ?
           ORDER BY id ASC`,
          ).all(targetThreadId)
        : stmt(
            db,
            `SELECT id, target_thread_id, dedup_key, fingerprint, wake, payload_json
           FROM session_mailbox
           WHERE signal_kind = 'parent_notice'
           ORDER BY id ASC`,
          ).all();
      return rows.map((row) => ({
        id: Number(row.id),
        targetThreadId: String(row.target_thread_id),
        dedupKey: String(row.dedup_key),
        fingerprint: String(row.fingerprint ?? ""),
        wake: Number(row.wake ?? 0) === 1,
        update: JSON.parse(String(row.payload_json)) as DeskQueuedUpdate,
      }));
    },

    deleteParentNotice(targetThreadId: string, dedupKey: string): void {
      stmt(
        db,
        "DELETE FROM session_mailbox WHERE signal_kind = ? AND target_thread_id = ? AND dedup_key = ?",
      ).run("parent_notice", targetThreadId, dedupKey);
    },

    markParentNoticeClaimed(id: number): void {
      stmt(
        db,
        "UPDATE session_mailbox SET wake = 0, updated_at = ? WHERE id = ? AND signal_kind = 'parent_notice'",
      ).run(nowIso(), id);
    },

    deleteParentNoticeIfFingerprint(id: number, fingerprint: string): void {
      stmt(
        db,
        "DELETE FROM session_mailbox WHERE id = ? AND signal_kind = ? AND fingerprint = ?",
      ).run(id, "parent_notice", fingerprint);
    },

    clearParentNoticesForTarget(targetThreadId: string): void {
      stmt(db, "DELETE FROM session_mailbox WHERE signal_kind = ? AND target_thread_id = ?").run(
        "parent_notice",
        targetThreadId,
      );
    },

    claimSilentParentNotices(targetThreadId: string): DeskQueuedUpdate[] {
      const rows = stmt(
        db,
        `SELECT id, payload_json FROM session_mailbox
       WHERE signal_kind = 'parent_notice' AND target_thread_id = ? AND wake = 0
       ORDER BY id ASC`,
      ).all(targetThreadId);
      const out: DeskQueuedUpdate[] = [];
      for (const row of rows) {
        stmt(db, "DELETE FROM session_mailbox WHERE id = ?").run(Number(row.id));
        out.push(JSON.parse(String(row.payload_json)) as DeskQueuedUpdate);
      }
      return out;
    },

    upsertWorkerAskRelay(input: {
      targetThreadId: string;
      askId: string;
      workerSessionId: string;
      topicId: string;
      question: string;
      options: readonly string[];
      receiptIds: readonly string[];
      recommendedIndex?: number | null;
      workerEpoch: number;
      status: WorkerAskRelayStatus;
      answer?: string;
      attentionItemId?: string;
    }): void {
      const ts = nowIso();
      stmt(
        db,
        `INSERT INTO worker_ask_relays (
         ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch, status,
         question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ask_id) DO UPDATE SET
         target_thread_id = excluded.target_thread_id,
         worker_epoch = excluded.worker_epoch,
         status = excluded.status,
         question = excluded.question,
         options_json = excluded.options_json,
         receipt_ids_json = excluded.receipt_ids_json,
         recommended_index = excluded.recommended_index,
         answer = excluded.answer,
         attention_item_id = excluded.attention_item_id,
         updated_at = excluded.updated_at`,
      ).run(
        input.askId,
        input.targetThreadId,
        input.workerSessionId,
        input.topicId,
        input.workerEpoch,
        input.status,
        encodeText(input.question),
        JSON.stringify(input.options),
        JSON.stringify(input.receiptIds),
        input.recommendedIndex ?? null,
        encodeText(input.answer ?? ""),
        input.attentionItemId ?? null,
        ts,
        ts,
      );
    },

    stampWorkerAskRelayEpoch(workerSessionId: string, askId: string, workerEpoch: number): void {
      stmt(
        db,
        "UPDATE worker_ask_relays SET worker_epoch = ?, updated_at = ? WHERE worker_session_id = ? AND ask_id = ?",
      ).run(workerEpoch, nowIso(), workerSessionId, askId);
    },

    cancelPendingWorkerAskRelays,

    settleWorkerAskRelayByAttentionItem(input: {
      attentionItemId: string;
      workerSessionId?: string | null;
      status: "answered" | "canceled";
      answer?: string;
    }): number {
      const ts = nowIso();
      const byItem = stmt(
        db,
        `UPDATE worker_ask_relays
       SET status = ?, answer = ?, updated_at = ?
       WHERE attention_item_id = ? AND worker_session_id = ? AND status = 'escalated_human'`,
      ).run(
        input.status,
        encodeText(input.answer ?? ""),
        ts,
        input.attentionItemId,
        input.workerSessionId ?? null,
      );
      return Number(byItem.changes);
    },

    listWorkerAskRelays(
      workerSessionId?: string,
      onlyOpen = true,
    ): {
      readonly id: number;
      readonly targetThreadId: string;
      readonly askId: string;
      readonly workerSessionId: string;
      readonly topicId: string;
      readonly question: string;
      readonly options: readonly string[];
      readonly receiptIds: readonly string[];
      readonly recommendedIndex: number | null;
      readonly workerEpoch: number;
      readonly status: "pending_secretary" | "escalated_human" | "answered" | "canceled";
      readonly answer?: string;
      readonly attentionItemId?: string;
      readonly createdAt: string;
    }[] {
      const rows = workerSessionId
        ? onlyOpen
          ? stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             WHERE worker_session_id = ? AND status IN ('pending_secretary', 'escalated_human')
             ORDER BY rowid ASC`,
            ).all(workerSessionId)
          : stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             WHERE worker_session_id = ?
             ORDER BY rowid ASC`,
            ).all(workerSessionId)
        : onlyOpen
          ? stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             WHERE status IN ('pending_secretary', 'escalated_human')
             ORDER BY rowid ASC`,
            ).all()
          : stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             ORDER BY rowid ASC`,
            ).all();
      return rows.map((row) => {
        const decodedAnswer = decodeText(row.answer);
        const rawRecommendedIndex = row.recommended_index;
        return {
          id: Number(row.id),
          targetThreadId: String(row.target_thread_id),
          askId: String(row.ask_id),
          workerSessionId: String(row.worker_session_id),
          topicId: String(row.topic_id),
          question: decodeText(row.question),
          options: JSON.parse(String(row.options_json ?? "[]")) as readonly string[],
          receiptIds: JSON.parse(String(row.receipt_ids_json ?? "[]")) as readonly string[],
          recommendedIndex:
            rawRecommendedIndex === null || rawRecommendedIndex === undefined
              ? null
              : Number(rawRecommendedIndex),
          workerEpoch: Number(row.worker_epoch ?? 0),
          status: String(row.status) as WorkerAskRelayStatus,
          ...(decodedAnswer ? { answer: decodedAnswer } : {}),
          ...(row.attention_item_id ? { attentionItemId: String(row.attention_item_id) } : {}),
          createdAt: String(row.created_at),
        };
      });
    },

    readEpoch,
    getThreadEpoch: (threadId: string) => readEpoch(threadId) ?? 0,
    bumpThreadEpoch,
    isThreadEpochCurrent,
    bumpAndMintFence: (threadId: string) =>
      mintEpochFenceToken(threadId, bumpThreadEpoch(threadId)),
    isFenceCurrent: (fence: EpochFenceToken) =>
      isThreadEpochCurrent(fence.threadId, fence.expectedEpoch),

    getAutoRetryCount(workerSessionId: string): number {
      const row = stmt(db, "SELECT auto_retry_count FROM threads WHERE id = ?").get(
        workerSessionId,
      );
      return row ? Number(row.auto_retry_count ?? 0) : 0;
    },

    setAutoRetryCount,

    resetAllAutoRetryCounts(): void {
      stmt(
        db,
        "UPDATE threads SET auto_retry_count = 0, updated_at = ? WHERE auto_retry_count <> 0",
      ).run(nowIso());
    },
  });

  const tasks = Object.freeze({
    get: getTaskMeta.bind(null, db),

    ensure(input: {
      taskId: string;
      lifecycleMode?: TaskLifecycleMode;
      stage?: string | null;
      originSessionId?: string | null;
      originMessageId?: string | null;
      originText?: string;
    }): TaskMeta {
      const existing = getTaskMeta(db, input.taskId);
      const ts = nowIso();
      if (!existing) {
        const stageHistory: TaskStageVisit[] = input.stage
          ? [{ stage: input.stage, enteredAt: ts, status: "active", checkpointId: null }]
          : [];
        const meta = taskMetaSchema.parse({
          taskId: input.taskId,
          lifecycleMode: input.lifecycleMode ?? "ephemeral",
          stage: input.stage ?? null,
          stageHistory,
          bounceCount: 0,
          todos: [],
          originSessionId: input.originSessionId ?? null,
          originMessageId: input.originMessageId ?? null,
          originText: input.originText ?? "",
          activeExecCount: 0,
          lastHeartbeatAt: ts,
          undeliveredCompletion: false,
          updatedAt: ts,
        });
        writeTaskMeta(db, meta);
        return meta;
      }
      const updated = taskMetaSchema.parse({
        ...existing,
        lifecycleMode: input.lifecycleMode ?? existing.lifecycleMode,
        originSessionId: input.originSessionId ?? existing.originSessionId,
        originMessageId: input.originMessageId ?? existing.originMessageId,
        originText: input.originText ? input.originText : existing.originText,
        lastHeartbeatAt: ts,
        updatedAt: ts,
      });
      writeTaskMeta(db, updated);
      return updated;
    },

    update(
      topicStages: readonly string[],
      taskId: string,
      patch: {
        stage?: string | null;
        bounce?: boolean;
        note?: string;
        todos?: TaskTodo[];
        lifecycleMode?: TaskLifecycleMode;
        checkpointId?: string | null;
        markDone?: boolean;
        addRewoundGroup?: TaskRewoundMessageGroup;
        restoreMessageIds?: readonly string[];
      },
    ): TaskMeta | null {
      const existing = getTaskMeta(db, taskId);
      if (!existing) return null;
      const ts = nowIso();
      const cleanNote = patch.note?.trim().slice(0, 300) || undefined;
      const nextHistory = existing.stageHistory.map((item) => ({ ...item }));
      let nextStage = existing.stage;
      let nextBounce = existing.bounceCount;
      const stageCheck = validateTaskStage(topicStages, patch.stage);
      const safePatchStage = stageCheck.ok ? stageCheck.stage : undefined;

      const stageResult =
        safePatchStage !== undefined && safePatchStage !== existing.stage
          ? applyStageTransition({
              existing,
              topicStages,
              safePatchStage,
              nextHistory,
              ts,
              cleanNote,
              bounce: patch.bounce,
              markDone: patch.markDone,
              checkpointId: patch.checkpointId,
            })
          : applySameStageUpdate({
              nextStage,
              topicStages,
              nextHistory,
              ts,
              cleanNote,
              bounce: patch.bounce,
              markDone: patch.markDone,
              checkpointId: patch.checkpointId,
            });
      nextStage = stageResult.nextStage;
      nextBounce += stageResult.bounceDelta;

      const restoreSet =
        patch.restoreMessageIds && patch.restoreMessageIds.length > 0
          ? new Set(patch.restoreMessageIds)
          : null;
      const baseRewoundGroups = restoreSet
        ? existing.rewoundMessageGroups
            .map((g) => ({
              ...g,
              excludedMessageIds: g.excludedMessageIds.filter((id) => !restoreSet.has(id)),
            }))
            .filter((g) => g.excludedMessageIds.length > 0)
        : existing.rewoundMessageGroups;
      const nextRewoundGroups = patch.addRewoundGroup
        ? [...baseRewoundGroups, patch.addRewoundGroup]
        : baseRewoundGroups;

      const updated = taskMetaSchema.parse({
        ...existing,
        lifecycleMode: patch.lifecycleMode ?? existing.lifecycleMode,
        stage: nextStage,
        stageHistory: nextHistory,
        bounceCount: nextBounce,
        todos: patch.todos ?? existing.todos,
        rewoundMessageGroups: nextRewoundGroups,
        lastHeartbeatAt: ts,
        updatedAt: ts,
      });
      if (patch.addRewoundGroup || restoreSet) {
        executor.transaction(() => {
          writeTaskMeta(db, updated);
          rebuildWorkingState(taskId);
        });
      } else writeTaskMeta(db, updated);
      return updated;
    },

    touchHeartbeat(taskId: string): void {
      const ts = nowIso();
      stmt(db, "UPDATE threads SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(
        ts,
        ts,
        taskId,
      );
    },

    setUndeliveredCompletion(taskId: string, undelivered: boolean): void {
      stmt(db, "UPDATE threads SET undelivered_completion = ?, updated_at = ? WHERE id = ?").run(
        undelivered ? 1 : 0,
        nowIso(),
        taskId,
      );
    },

    listStalledCandidates(staleBeforeIso: string) {
      const rows = stmt(
        db,
        `SELECT t.id, t.topic_id, t.name, t.meta_json, t.last_heartbeat_at, t.undelivered_completion, t.updated_at,
            COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
     FROM threads t
     WHERE t.session_kind = 'coworker' AND t.dismissed_at IS NULL AND t.worker_state = 'running' AND t.last_heartbeat_at IS NOT NULL AND t.last_heartbeat_at < ?`,
      ).all(staleBeforeIso);
      return rows.map((row) => {
        const meta = parseTaskMetaFromThreadRow(row);
        return {
          taskId: String(row.id),
          topicId: String(row.topic_id),
          taskName: String(row.name),
          originSessionId: meta?.originSessionId ?? null,
          lastHeartbeatAt: String(row.last_heartbeat_at),
          activeExecCount: meta?.activeExecCount ?? 0,
        };
      });
    },

    listUndeliveredCompleted() {
      const rows = stmt(
        db,
        `SELECT id, topic_id, name, last_receipt_json, meta_json, last_heartbeat_at, undelivered_completion, updated_at
     FROM threads
     WHERE session_kind = 'coworker' AND dismissed_at IS NULL AND worker_state = 'done' AND undelivered_completion = 1`,
      ).all();
      return rows.map((row) => {
        const meta = parseTaskMetaFromThreadRow(row);
        const receipt = row.last_receipt_json
          ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
          : null;
        return {
          taskId: String(row.id),
          topicId: String(row.topic_id),
          taskName: String(row.name),
          originSessionId: meta?.originSessionId ?? null,
          summary: receipt?.summary ?? "后台任务已完成（巡检补投递）。",
        };
      });
    },
  });

  const sessions = Object.freeze({
    observeCompaction(
      beforeTurn: (threadId: string, input: string) => void,
      invalidate: (threadId: string) => void,
    ) {
      admissionListeners.add(beforeTurn);
      epochListeners.add(invalidate);
      return () => {
        admissionListeners.delete(beforeTurn);
        epochListeners.delete(invalidate);
      };
    },
    // Called inside admission, while the previous settlement epoch is still current.
    commitReadyAtTurnStart(threadId: string, input: string) {
      for (const beforeTurn of admissionListeners) beforeTurn(threadId, input);
    },
    frozenPrefix(threadId: string): string | undefined {
      const row = stmt(db, "SELECT meta_json FROM threads WHERE id=?").get(threadId);
      return row ? parseRawThreadMeta(row).frozenPromptPrefix : undefined;
    },
    freezePrefix(threadId: string, runEpoch: number, prefix: string) {
      stmt(
        db,
        `UPDATE threads SET meta_json=json_set(meta_json,'$.frozenPromptPrefix',json_extract(?, '$'))
        WHERE id=? AND run_epoch=? AND json_type(meta_json,'$.frozenPromptPrefix') IS NULL`,
      ).run(encodeText(prefix), threadId, runEpoch);
    },
    archivedCount(threadId: string) {
      return Number(
        stmt(
          db,
          `SELECT count(*) n FROM session_live_messages m
        JOIN threads t ON t.id=m.thread_id
        JOIN messages b ON b.thread_id=t.id AND b.id=t.handoff_boundary_msg_id
        WHERE m.thread_id=? AND m.position<=b.position`,
        ).get(threadId)?.n ?? 0,
      );
    },
    pendingOverflow(threadId: string) {
      return (
        stmt(
          db,
          `SELECT r.failure_code FROM runs r
        JOIN session_live_messages m ON m.thread_id=r.thread_id AND m.id=r.input_message_id
        JOIN threads t ON t.id=r.thread_id
        LEFT JOIN messages b ON b.thread_id=t.id AND b.id=t.handoff_boundary_msg_id
        WHERE r.thread_id=? AND r.status!='running' AND m.position>COALESCE(b.position,0)
        ORDER BY r.rowid DESC LIMIT 1`,
        ).get(threadId)?.failure_code === "context_overflow"
      );
    },
    transcript: (threadId: string) => bindTranscript(executor, threadId),
    setHandoffBoundary,

    clearHandoffBoundary(threadId: string): void {
      setHandoffBoundary(threadId, "", null);
    },

    getHandoffContext,

    getExecutionConfig(threadId: string): {
      readonly verifyCommand: string | null;
      readonly writeScope: readonly string[] | null;
      readonly subagentMode: "scout" | "subworker" | null;
      readonly scoutHandoffConsumedRunId: string | null;
      readonly seededScoutRunIds: readonly string[];
    } {
      const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
        | Row
        | undefined;
      if (!row) {
        return {
          verifyCommand: null,
          writeScope: null,
          subagentMode: null,
          scoutHandoffConsumedRunId: null,
          seededScoutRunIds: [],
        };
      }
      const parsed = parseRawThreadMeta(row);
      const verifyCommand =
        typeof parsed.verifyCommand === "string" && parsed.verifyCommand.trim().length > 0
          ? parsed.verifyCommand.trim()
          : null;
      const writeScope = Array.isArray(parsed.writeScope)
        ? parsed.writeScope.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : null;
      const subagentMode =
        parsed.subagentMode === "scout" || parsed.subagentMode === "subworker"
          ? parsed.subagentMode
          : null;
      const scoutHandoffConsumedRunId =
        typeof parsed.scoutHandoffConsumedRunId === "string" &&
        parsed.scoutHandoffConsumedRunId.trim().length > 0
          ? parsed.scoutHandoffConsumedRunId.trim()
          : null;
      const seededScoutRunIds = Array.isArray(parsed.seededScoutRunIds)
        ? parsed.seededScoutRunIds.filter((s): s is string => typeof s === "string" && s.length > 0)
        : [];
      return {
        verifyCommand,
        writeScope: writeScope && writeScope.length > 0 ? writeScope : null,
        subagentMode,
        scoutHandoffConsumedRunId,
        seededScoutRunIds,
      };
    },

    setExecutionConfig(
      threadId: string,
      patch: {
        verifyCommand?: string | null;
        writeScope?: readonly string[] | null;
        subagentMode?: "scout" | "subworker" | null;
        scoutHandoffConsumedRunId?: string | null;
        seededScoutRunIds?: readonly string[] | null;
      },
    ): void {
      const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
        | Row
        | undefined;
      if (!row) return;
      const current: StoredThreadMetaJson = parseRawThreadMeta(row);
      if (patch.verifyCommand !== undefined) {
        current.verifyCommand = patch.verifyCommand?.trim() || null;
      }
      if (patch.writeScope !== undefined) {
        current.writeScope = patch.writeScope ? [...patch.writeScope] : [];
      }
      if (patch.subagentMode !== undefined) {
        if (patch.subagentMode) current.subagentMode = patch.subagentMode;
        else delete current.subagentMode;
      }
      if (patch.scoutHandoffConsumedRunId !== undefined) {
        if (patch.scoutHandoffConsumedRunId) {
          current.scoutHandoffConsumedRunId = patch.scoutHandoffConsumedRunId;
        } else {
          delete current.scoutHandoffConsumedRunId;
        }
      }
      if (patch.seededScoutRunIds !== undefined) {
        if (patch.seededScoutRunIds && patch.seededScoutRunIds.length > 0) {
          current.seededScoutRunIds = [...new Set(patch.seededScoutRunIds)];
        } else {
          delete current.seededScoutRunIds;
        }
      }
      stmt(db, "UPDATE threads SET meta_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(current),
        nowIso(),
        threadId,
      );
    },

    getInheritedFileReads: getThreadInheritedFileReads.bind(null, db),
    mergeInheritedFileReads: mergeThreadInheritedFileReads.bind(null, db),

    getFrozenL1Memory(threadId: string): FrozenSessionL1Memory | null {
      const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
        | Row
        | undefined;
      if (!row) return null;
      const parsed = parseRawThreadMeta(row);
      if (!parsed.frozenL1Memory || !Array.isArray(parsed.frozenL1Memory.items)) return null;
      return parsed.frozenL1Memory;
    },

    setFrozenL1Memory(threadId: string, frozen: FrozenSessionL1Memory | null): void {
      const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
        | Row
        | undefined;
      if (!row) return;
      const { frozenL1Memory: _prev, ...rest } = parseRawThreadMeta(row);
      const next: StoredThreadMetaJson = frozen ? { ...rest, frozenL1Memory: frozen } : rest;
      stmt(db, "UPDATE threads SET meta_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(next),
        nowIso(),
        threadId,
      );
    },

    resolveLiveTargetSessionId(targetSessionId: string | null | undefined): string {
      if (!targetSessionId || targetSessionId === "secretary") return "secretary";
      const row = stmt(db, "SELECT id, session_kind, dismissed_at FROM threads WHERE id = ?").get(
        targetSessionId,
      );
      if (!row) return "secretary";
      if (row.session_kind === "coworker" && row.dismissed_at === null) {
        return String(row.id);
      }
      return "secretary";
    },

    listMessagesSinceHandoffBoundary(threadId: string): Message[] {
      const { boundaryMsgId } = getHandoffContext(threadId);
      let minPos = 0;
      if (boundaryMsgId) {
        const posRow = stmt(db, "SELECT position FROM messages WHERE thread_id = ? AND id = ?").get(
          threadId,
          boundaryMsgId,
        );
        if (posRow) {
          minPos = Number(posRow.position ?? 0);
        }
      }
      return stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM session_live_messages WHERE thread_id = ? AND position > ? ORDER BY position",
      )
        .all(threadId, minPos)
        .map(messageFromRow);
    },

    getTraceSeedThread(threadId: string): TraceSeedThread | null {
      const row = stmt(
        db,
        `SELECT id, name, session_kind, agent_type, topic_id, parent_thread_id,
            workflow_run_id, workflow_node_id, dismissed_at, worker_state,
            last_receipt_json, handoff_summary, handoff_boundary_msg_id, meta_json,
            auto_retry_count, run_epoch, created_at, updated_at
     FROM threads WHERE id = ?`,
      ).get(threadId);
      if (!row) return null;
      let lastReceipt: WorkerReceipt | null = null;
      if (row.last_receipt_json) {
        try {
          lastReceipt = JSON.parse(String(row.last_receipt_json)) as WorkerReceipt;
        } catch {
          lastReceipt = null;
        }
      }
      return {
        id: String(row.id),
        name: String(row.name),
        sessionKind: row.session_kind as SessionKind,
        agentType: row.agent_type as AgentType,
        topicId: row.topic_id ? String(row.topic_id) : null,
        parentThreadId: row.parent_thread_id ? String(row.parent_thread_id) : null,
        workflowRunId: row.workflow_run_id ? String(row.workflow_run_id) : null,
        workflowNodeId: row.workflow_node_id ? String(row.workflow_node_id) : null,
        dismissedAt: row.dismissed_at != null ? Number(row.dismissed_at) : null,
        workerState: (row.worker_state as WorkerState | null) ?? null,
        lastReceipt,
        handoffSummary: row.handoff_summary ? decodeText(row.handoff_summary) : null,
        handoffBoundaryMsgId: row.handoff_boundary_msg_id
          ? String(row.handoff_boundary_msg_id)
          : null,
        metaJson: String(row.meta_json ?? "{}"),
        taskMeta: getTaskMeta(db, String(row.id)),
        autoRetryCount: Number(row.auto_retry_count ?? 0),
        runEpoch: Number(row.run_epoch ?? 0),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    },
  });

  const receipts = createReceiptStore(db, traceDir ?? env.DESK_WORKSPACES_DIR ?? null, {
    getInheritedFileReads: sessions.getInheritedFileReads,
    mergeInheritedFileReads: sessions.mergeInheritedFileReads,
  });

  return {
    createTopic(input: {
      id?: string;
      title: string;
      capabilityPackIds?: readonly CapabilityPackId[];
      autoDispatch?: boolean;
      memoryDoc?: string;
      workspacePath?: string | null;
    }): Topic {
      const ts = nowIso();
      const topic = topicSchema.parse({
        id: input.id ?? randomUUID(),
        title: input.title,
        capabilityPackIds: [...(input.capabilityPackIds ?? CAPABILITY_PACK_IDS)],
        autoDispatch: input.autoDispatch ?? false,
        memoryDoc: "",
        workspacePath: input.workspacePath ?? null,
        archivedAt: null,
        createdAt: ts,
        updatedAt: ts,
      });
      stmt(
        db,
        `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, workspace_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        topic.id,
        encodeText(topic.title),
        JSON.stringify(topic.capabilityPackIds),
        topic.autoDispatch ? 1 : 0,
        topic.workspacePath,
        topic.createdAt,
        topic.updatedAt,
      );
      return topic;
    },

    getTopic,

    listTopics(): Topic[] {
      return stmt(db, "SELECT * FROM topics ORDER BY rowid").all().map(topicFromRow);
    },

    updateTopic(
      topicId: string,
      patch: {
        title?: string;
        autoDispatch?: boolean;
        capabilityPackIds?: readonly CapabilityPackId[];
        memoryDoc?: string;
        workspacePath?: string | null;
        archived?: boolean;
      },
    ): Topic | null {
      const existing = getTopic(topicId);
      if (!existing) return null;
      const ts = nowIso();
      const nextArchivedAt =
        patch.archived === true
          ? (existing.archivedAt ?? ts)
          : patch.archived === false
            ? null
            : existing.archivedAt;
      const nextAutoDispatch = patch.autoDispatch ?? existing.autoDispatch;
      const nextCapabilityPackIds = patch.capabilityPackIds
        ? [...patch.capabilityPackIds]
        : existing.capabilityPackIds;
      const row = stmt(
        db,
        `UPDATE topics
       SET title = ?, auto_dispatch = ?, capability_pack_ids = ?, workspace_path = ?, archived_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
      ).get(
        encodeText(patch.title ?? existing.title),
        nextAutoDispatch ? 1 : 0,
        JSON.stringify(nextCapabilityPackIds),
        patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath,
        nextArchivedAt,
        ts,
        topicId,
      );
      return row ? topicFromRow(row) : null;
    },

    getTopicFocusLease(topicId: string): number | null {
      const row = stmt(db, "SELECT focus_expires_at_ms FROM topics WHERE id = ?").get(topicId);
      return row && row.focus_expires_at_ms != null ? Number(row.focus_expires_at_ms) : null;
    },

    setTopicFocusLease(topicId: string, expiresAtMs: number): void {
      stmt(db, "UPDATE topics SET focus_expires_at_ms = ? WHERE id = ?").run(
        Math.trunc(expiresAtMs),
        topicId,
      );
    },

    deleteTopicFocusLease(topicId: string): void {
      stmt(db, "UPDATE topics SET focus_expires_at_ms = ? WHERE id = ?").run(null, topicId);
    },

    getAttentionItem(id: string): AttentionItem | null {
      const row = stmt(db, "SELECT * FROM attention_items WHERE id = ?").get(id);
      return row ? attentionFromRow(row) : null;
    },

    createAttentionItem(input: AttentionCreateInput): AttentionItem {
      const ts = nowIso();
      const item = attentionItemSchema.parse({
        id: randomUUID(),
        type: input.type,
        status: "open",
        topicId: input.topicId,
        workerSessionId: input.workerSessionId ?? null,
        payload: input.payload ?? {},
        createdAt: ts,
        updatedAt: ts,
        resolvedAt: null,
      });
      stmt(
        db,
        `INSERT INTO attention_items (id, type, status, topic_id, worker_session_id, payload_json, created_at, updated_at, resolved_at)
       VALUES (?, ?, 'open', ?, ?, ?, ?, ?, NULL)`,
      ).run(
        item.id,
        item.type,
        item.topicId,
        item.workerSessionId,
        JSON.stringify(item.payload),
        ts,
        ts,
      );
      return item;
    },

    listAttentionItems(filter?: {
      status?: AttentionItemStatus;
      topicId?: string;
    }): AttentionItem[] {
      if (filter?.status && filter?.topicId) {
        return stmt(
          db,
          "SELECT * FROM attention_items WHERE status = ? AND topic_id = ? ORDER BY created_at DESC, rowid DESC",
        )
          .all(filter.status, filter.topicId)
          .map(attentionFromRow);
      }
      if (filter?.status) {
        return stmt(
          db,
          "SELECT * FROM attention_items WHERE status = ? ORDER BY created_at DESC, rowid DESC",
        )
          .all(filter.status)
          .map(attentionFromRow);
      }
      if (filter?.topicId) {
        return stmt(
          db,
          "SELECT * FROM attention_items WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC",
        )
          .all(filter.topicId)
          .map(attentionFromRow);
      }
      return stmt(db, "SELECT * FROM attention_items ORDER BY created_at DESC, rowid DESC")
        .all()
        .map(attentionFromRow);
    },

    resolveAttentionItem(id: string, status: "resolved" | "dismissed"): AttentionItem | null {
      const ts = nowIso();
      const row = stmt(
        db,
        "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'open' RETURNING *",
      ).get(status, ts, ts, id);
      return row ? attentionFromRow(row) : null;
    },

    findOpenAttentionForWorker(
      workerSessionId: string,
      type: AttentionItemType,
      blocker?: string,
    ): AttentionItem | null {
      const rows = stmt(
        db,
        "SELECT * FROM attention_items WHERE worker_session_id = ? AND type = ? AND status = 'open' ORDER BY created_at DESC",
      )
        .all(workerSessionId, type)
        .map(attentionFromRow);
      if (!blocker) return rows[0] ?? null;
      return (
        rows.find(
          (item) => item.type !== "APPROVAL_DISPATCH" && item.payload.blocker === blocker,
        ) ?? null
      );
    },

    resolveOpenAttentionForWorker(
      workerSessionId: string,
      type: AttentionItemType,
      status: "resolved" | "dismissed",
    ): number {
      const ts = nowIso();
      const res = stmt(
        db,
        "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE worker_session_id = ? AND type = ? AND status = 'open'",
      ).run(status, ts, ts, workerSessionId, type);
      return Number(res.changes);
    },

    ensureSecretarySession(name = "秘书控制台"): SecretarySession {
      const existing = getSecretarySession();
      if (existing) return existing;
      const ts = nowIso();
      const session = secretarySessionSchema.parse({
        id: "secretary",
        name,
        sessionKind: "secretary",
        agentType: "general",
        topicId: null,
        parentThreadId: null,
        workerState: null,
        createdAt: ts,
        updatedAt: ts,
      });
      stmt(
        db,
        `INSERT INTO threads (
         id, name, session_kind, agent_type, topic_id, parent_thread_id,
         workflow_run_id, workflow_node_id, dismissed_at, worker_state, last_receipt_json, depth, created_at, updated_at
       ) VALUES (?, ?, 'secretary', 'general', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?)`,
      ).run(session.id, session.name, ts, ts);
      return session;
    },

    getSecretarySession,

    countActiveCoworkers(topicId: string): number {
      const row = stmt(
        db,
        "SELECT COUNT(*) AS cnt FROM threads WHERE topic_id = ? AND session_kind = 'coworker' AND dismissed_at IS NULL",
      ).get(topicId);
      return Number(row?.cnt ?? 0);
    },

    createWorkerSession(input: {
      id?: string;
      topicId: string;
      name: string;
      sessionKind?: "coworker" | "subagent";
      agentType?: AgentType;
      parentThreadId?: string | null;
      workflowRunId?: string | null;
      workflowNodeId?: string | null;
      workerState?: WorkerState;
      depth?: number;
      activeSnapshotId?: string | null;
      allowedPacks?: readonly CapabilityPackId[] | null;
    }): WorkerSession {
      const ts = nowIso();
      const isManagedWorkflowNode = Boolean(input.workflowRunId && input.workflowNodeId);
      const resolvedDepth = input.depth ?? 1;
      const resolvedSessionKind: "coworker" | "subagent" =
        input.sessionKind ??
        (isManagedWorkflowNode || resolvedDepth >= 2 ? "subagent" : "coworker");
      const resolvedAgentType: AgentType =
        input.agentType ?? (resolvedSessionKind === "subagent" ? "worker" : "general");
      const worker = workerSessionSchema.parse({
        id: input.id ?? randomUUID(),
        name: input.name,
        sessionKind: resolvedSessionKind,
        agentType: resolvedAgentType,
        topicId: input.topicId,
        parentThreadId: input.parentThreadId ?? null,
        workflowRunId: isManagedWorkflowNode ? (input.workflowRunId ?? null) : null,
        workflowNodeId: isManagedWorkflowNode ? (input.workflowNodeId ?? null) : null,
        dismissedAt: null,
        handoffSummary: null,
        workerState: input.workerState ?? "idle",
        lastReceipt: null,
        depth: resolvedDepth,
        activeSnapshotId: input.activeSnapshotId ?? null,
        allowedPacks: input.allowedPacks ? [...input.allowedPacks] : null,
        createdAt: ts,
        updatedAt: ts,
      });
      stmt(
        db,
        `INSERT INTO threads (
         id, name, session_kind, agent_type, topic_id, parent_thread_id,
         workflow_run_id, workflow_node_id, dismissed_at, worker_state,
         last_receipt_json, depth, active_snapshot_id, allowed_packs_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
      ).run(
        worker.id,
        worker.name,
        worker.sessionKind,
        worker.agentType,
        worker.topicId,
        worker.parentThreadId,
        worker.workflowRunId,
        worker.workflowNodeId,
        worker.workerState,
        worker.depth,
        worker.activeSnapshotId,
        worker.allowedPacks ? JSON.stringify(worker.allowedPacks) : null,
        ts,
        ts,
      );
      return worker;
    },

    dismissCoworker(workerSessionId: string, dismissedAtMs = Date.now()): WorkerSession | null {
      const ts = nowIso();
      const row = stmt(
        db,
        `UPDATE threads
       SET dismissed_at = COALESCE(dismissed_at, ?),
           worker_state = CASE WHEN worker_state = 'running' THEN 'paused' ELSE worker_state END,
           archived_at = COALESCE(archived_at, ?),
           updated_at = ?
       WHERE id = ? AND session_kind = 'coworker'
       RETURNING *`,
      ).get(Math.max(0, Math.trunc(dismissedAtMs)), ts, ts, workerSessionId);
      return row ? workerFromRow(row) : null;
    },

    updateWorkerSnapshotBinding(
      workerSessionId: string,
      patch: {
        activeSnapshotId?: string | null;
        allowedPacks?: readonly CapabilityPackId[] | null;
        agentType?: AgentType;
        workflowNodeId?: string | null;
      },
    ): WorkerSession | null {
      const existing = getWorkerSession(workerSessionId);
      if (!existing) return null;
      const nextSnapshotId =
        patch.activeSnapshotId !== undefined ? patch.activeSnapshotId : existing.activeSnapshotId;
      const nextAllowedPacks =
        patch.allowedPacks !== undefined
          ? patch.allowedPacks
            ? [...patch.allowedPacks]
            : null
          : existing.allowedPacks;
      const nextAgentType = patch.agentType ?? existing.agentType;
      const nextNodeId =
        patch.workflowNodeId !== undefined ? patch.workflowNodeId : existing.workflowNodeId;
      const row = stmt(
        db,
        `UPDATE threads
       SET active_snapshot_id = ?, allowed_packs_json = ?, agent_type = ?, workflow_node_id = ?, updated_at = ?
       WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *`,
      ).get(
        nextSnapshotId,
        nextAllowedPacks ? JSON.stringify(nextAllowedPacks) : null,
        nextAgentType,
        nextNodeId,
        nowIso(),
        workerSessionId,
      );
      return row ? workerFromRow(row) : null;
    },

    clearSnapshotBindings(snapshotIds: readonly string[]): number {
      if (snapshotIds.length === 0) return 0;
      const ts = nowIso();
      const clearStmt = stmt(
        db,
        "UPDATE threads SET active_snapshot_id = NULL, updated_at = ? WHERE active_snapshot_id = ?",
      );
      let cleared = 0;
      for (const snapshotId of snapshotIds) {
        cleared += Number(clearStmt.run(ts, snapshotId).changes);
      }
      return cleared;
    },

    getWorkerSession,

    listWorkerSessions(
      topicId?: string,
      options?: { includeSubagents?: boolean; includeDismissed?: boolean },
    ): WorkerSession[] {
      const includeSubagents = Boolean(options?.includeSubagents);
      const includeDismissed = Boolean(options?.includeDismissed);
      const kindClause = includeSubagents
        ? "t.session_kind IN ('coworker', 'subagent')"
        : "t.session_kind = 'coworker'";
      const dismissedClause = includeDismissed ? "" : " AND t.dismissed_at IS NULL";
      const rows = topicId
        ? stmt(
            db,
            `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t
           WHERE ${kindClause}${dismissedClause} AND t.topic_id = ?
           ORDER BY t.rowid`,
          ).all(topicId)
        : stmt(
            db,
            `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t
           WHERE ${kindClause}${dismissedClause}
           ORDER BY t.rowid`,
          ).all();
      return rows.map(workerFromRow);
    },

    listSubagentSessionsByParent(parentThreadId: string): WorkerSession[] {
      return stmt(
        db,
        `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       WHERE t.session_kind = 'subagent' AND t.workflow_run_id IS NULL AND t.parent_thread_id = ?
       ORDER BY t.rowid ASC`,
      )
        .all(parentThreadId)
        .map(workerFromRow);
    },

    listWorkflowNodeSessions(workflowRunId: string): WorkerSession[] {
      return stmt(
        db,
        `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       WHERE t.session_kind = 'subagent' AND t.workflow_run_id = ?
       ORDER BY t.rowid ASC`,
      )
        .all(workflowRunId)
        .map(workerFromRow);
    },

    updateWorkerState,

    saveWorkerReceipt(
      workerSessionId: string,
      receipt: WorkerReceipt,
      nextState: WorkerState,
    ): WorkerSession | null {
      const validated = workerReceiptSchema.parse(receipt);
      const row = stmt(
        db,
        "UPDATE threads SET worker_state = ?, last_receipt_json = ?, updated_at = ? WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *",
      ).get(nextState, JSON.stringify(validated), nowIso(), workerSessionId);
      return row ? workerFromRow(row) : null;
    },

    hasThread(threadId: string): boolean {
      return Boolean(stmt(db, "SELECT 1 FROM threads WHERE id = ?").get(threadId));
    },

    getThreadKind(threadId: string): SessionKind | null {
      const row = stmt(db, "SELECT session_kind FROM threads WHERE id = ?").get(threadId);
      return row ? sessionKindSchema.parse(row.session_kind) : null;
    },

    getThreadTopicId(threadId: string): string | null {
      const row = stmt(db, "SELECT topic_id FROM threads WHERE id = ?").get(threadId);
      return row?.topic_id != null ? String(row.topic_id) : null;
    },

    hasRunningWorkerOrExecOnTopic(topicId: string): boolean {
      const row = stmt(
        db,
        `SELECT 1 AS hit FROM threads t
       LEFT JOIN runs r ON r.thread_id = t.id AND r.status = 'running'
       WHERE t.topic_id = ? AND t.session_kind IN ('coworker', 'subagent')
         AND (t.worker_state = 'running' OR r.id IS NOT NULL OR COALESCE(r.active_exec_count, 0) > 0)
       LIMIT 1`,
      ).get(topicId);
      return Boolean(row);
    },

    listMessages(threadId: string): Message[] {
      return stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position",
      )
        .all(threadId)
        .map(messageFromRow);
    },

    listRuns(threadId: string, limit = 100): Run[] {
      return stmt(
        db,
        "SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at ASC, rowid ASC LIMIT ?",
      )
        .all(threadId, Math.min(500, Math.max(1, limit)))
        .map(runFromRow);
    },

    getActiveRunId(threadId: string): string | null {
      const row = stmt(
        db,
        "SELECT id FROM runs WHERE thread_id = ? AND status = 'running' LIMIT 1",
      ).get(threadId);
      return row ? String(row.id) : null;
    },

    getLatestRun(threadId: string): Run | null {
      const row = stmt(
        db,
        "SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
      ).get(threadId);
      return row ? runFromRow(row) : null;
    },

    findRunBySubmission(threadId: string, submissionId: string) {
      const row = stmt(
        db,
        "SELECT id, input_message_id, status FROM runs WHERE thread_id = ? AND submission_id = ?",
      ).get(threadId, encodeText(submissionId));
      if (!row) return null;
      const inputRow = stmt(
        db,
        "SELECT id, sender_kind, text, created_at FROM messages WHERE thread_id = ? AND id = ?",
      ).get(threadId, String(row.input_message_id));
      if (!inputRow) return null;
      const inputMessage = userMessageSchema.parse({
        author: "user",
        id: inputRow.id,
        senderKind: inputRow.sender_kind ?? "user",
        text: decodeText(inputRow.text),
        createdAt: inputRow.created_at,
      });
      const assistantRow = stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? AND run_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
      ).get(threadId, String(row.id));
      const assistantMessage = assistantRow
        ? assistantMessageSchema.parse(messageFromRow(assistantRow))
        : null;
      return { runId: String(row.id), status: String(row.status), inputMessage, assistantMessage };
    },

    startRun(input: {
      threadId: string;
      submissionId: string;
      userText: string;
      ownerKind?: RunOwnerKind;
      senderKind?: MessageSenderKind;
      reuseLatestUserMessage?: boolean;
    }): { runId: string; inputMessage: UserMessage } {
      const ts = nowIso();
      const ownerKind: RunOwnerKind = input.ownerKind ?? "system";
      const resolvedSenderKind =
        input.senderKind ?? resolveDefaultUserSenderKind(input.threadId, ownerKind);
      let inputMessage: UserMessage | undefined;
      if (input.reuseLatestUserMessage) {
        const latestMsg = stmt(
          db,
          `SELECT m.id, m.role, m.sender_kind, m.text, m.created_at,
                EXISTS (SELECT 1 FROM runs r WHERE r.thread_id = m.thread_id AND r.input_message_id = m.id) AS claimed
         FROM messages m WHERE m.thread_id = ? ORDER BY m.position DESC LIMIT 1`,
        ).get(input.threadId);
        if (
          latestMsg &&
          latestMsg.role === "user" &&
          Number(latestMsg.claimed) === 0 &&
          decodeText(latestMsg.text) === input.userText
        ) {
          inputMessage = userMessageSchema.parse({
            author: "user",
            id: latestMsg.id,
            senderKind: latestMsg.sender_kind ?? resolvedSenderKind,
            text: input.userText,
            createdAt: latestMsg.created_at,
          });
        }
      }
      if (!inputMessage) {
        const msgId = randomUUID();
        stmt(
          db,
          `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, ?, NULL)`,
        ).run(
          input.threadId,
          msgId,
          input.threadId,
          resolvedSenderKind,
          encodeText(input.userText),
          ts,
        );
        inputMessage = userMessageSchema.parse({
          author: "user",
          id: msgId,
          senderKind: resolvedSenderKind,
          text: input.userText,
          createdAt: ts,
        });
      }
      const runId = randomUUID();
      stmt(
        db,
        `INSERT INTO runs (
         thread_id, id, submission_id, input_message_id,
         owner_kind, active_exec_count, last_heartbeat_at, status, started_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 'running', ?)`,
      ).run(
        input.threadId,
        runId,
        encodeText(input.submissionId),
        inputMessage.id,
        ownerKind,
        ts,
        ts,
      );
      return { runId, inputMessage };
    },

    completeRun(input: {
      threadId: string;
      runId: string;
      replyText: string;
      senderKind?: MessageSenderKind;
      thinkingText?: string | null;
      usage?: RawLlmUsage | undefined;
    }): AssistantMessage {
      const ts = nowIso();
      const threadRow = stmt(
        db,
        "SELECT session_kind, workflow_run_id FROM threads WHERE id = ?",
      ).get(input.threadId);
      const senderKind = input.senderKind ?? inferDefaultAssistantSenderKind(threadRow);
      const cleanedThinking = input.thinkingText?.trim() ? input.thinkingText.trim() : null;
      const message = assistantMessageSchema.parse({
        author: "assistant",
        id: randomUUID(),
        runId: input.runId,
        senderKind,
        text: input.replyText,
        thinkingText: cleanedThinking,
        createdAt: ts,
      });
      stmt(
        db,
        `UPDATE runs
       SET status = 'completed', active_exec_count = 0, ended_at = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
       WHERE thread_id = ? AND id = ? AND status = 'running'`,
      ).run(ts, ...sqlUsageParams(input.usage), input.threadId, input.runId);
      stmt(
        db,
        `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, thinking_text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'assistant', ?, ?, ?, ?, ?)`,
      ).run(
        input.threadId,
        message.id,
        input.threadId,
        message.senderKind,
        encodeText(message.text),
        encodeText(cleanedThinking ?? ""),
        ts,
        message.runId,
      );
      return message;
    },

    failRun(
      threadId: string,
      runId: string,
      reason: RunFailure,
      usage?: RawLlmUsage,
      failureDetail?: string | null,
    ): void {
      const cleanedDetail = failureDetail?.trim() ?? "";
      if (cleanedDetail.length > 0) {
        stmt(
          db,
          `UPDATE runs
         SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ?,
             failure_detail = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
         WHERE thread_id = ? AND id = ? AND status = 'running'`,
        ).run(
          nowIso(),
          reason,
          encodeText(cleanedDetail),
          ...sqlUsageParams(usage),
          threadId,
          runId,
        );
        return;
      }
      stmt(
        db,
        `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
       WHERE thread_id = ? AND id = ? AND status = 'running'`,
      ).run(nowIso(), reason, ...sqlUsageParams(usage), threadId, runId);
    },

    failAllRunningRuns,

    failOrphanControlRuns(): string[] {
      const ts = nowIso();
      const affectedRows = stmt(
        db,
        `SELECT DISTINCT thread_id FROM runs
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind = 'secretary')`,
      ).all();
      const affectedThreadIds = affectedRows.map((r) => String(r.thread_id));
      stmt(
        db,
        `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = 'interrupted'
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind = 'secretary')`,
      ).run(ts);
      stmt(db, "UPDATE runs SET active_exec_count = 0 WHERE active_exec_count <> 0").run();
      return affectedThreadIds;
    },

    getActiveRunInfo,

    isHumanRunning(threadId: string): boolean {
      return getActiveRunInfo(threadId)?.ownerKind === "human";
    },

    listActiveHumanWorkerIds(): Set<string> {
      const rows = stmt(
        db,
        `SELECT r.thread_id FROM runs r
       JOIN threads t ON t.id = r.thread_id
       WHERE r.status = 'running' AND r.owner_kind = 'human' AND t.session_kind IN ('coworker', 'subagent')`,
      ).all();
      return new Set(rows.map((r) => String(r.thread_id)));
    },

    listActiveRunThreadIds(): Set<string> {
      const rows = stmt(db, "SELECT thread_id FROM runs WHERE status = 'running'").all();
      return new Set(rows.map((r) => String(r.thread_id)));
    },

    touchRunHeartbeat(threadId: string, runId?: string): void {
      const ts = nowIso();
      if (runId) {
        stmt(
          db,
          "UPDATE runs SET last_heartbeat_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
        ).run(ts, threadId, runId);
      } else {
        stmt(
          db,
          "UPDATE runs SET last_heartbeat_at = ? WHERE thread_id = ? AND status = 'running'",
        ).run(ts, threadId);
      }
    },

    adjustRunActiveExecCount(threadId: string, runId: string, delta: number): number {
      const row = stmt(
        db,
        "SELECT active_exec_count FROM runs WHERE thread_id = ? AND id = ? AND status = 'running'",
      ).get(threadId, runId);
      if (!row) return 0;
      const next = Math.max(0, Number(row.active_exec_count ?? 0) + delta);
      stmt(
        db,
        "UPDATE runs SET active_exec_count = ?, last_heartbeat_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
      ).run(next, nowIso(), threadId, runId);
      return next;
    },

    listOrphanRunningWorkers() {
      const rows = stmt(
        db,
        `SELECT t.*, tp.title AS topic_title,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       JOIN topics tp ON tp.id = t.topic_id
       WHERE t.session_kind IN ('coworker', 'subagent')
         AND (t.worker_state = 'running' OR EXISTS (
           SELECT 1 FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'
         ))`,
      ).all();
      return rows.map((row) => {
        const worker = workerFromRow(row);
        const runRows = stmt(
          db,
          "SELECT id FROM runs WHERE thread_id = ? AND status = 'running'",
        ).all(worker.id);
        const lastUser = stmt(
          db,
          "SELECT text FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position DESC LIMIT 1",
        ).get(worker.id);
        return {
          worker,
          topicTitle: decodeText(row.topic_title),
          activeRunIds: runRows.map((r) => String(r.id)),
          lastUserTask: lastUser ? decodeText(lastUser.text) : "",
        };
      });
    },

    cloneThreadHistorySlice(
      sourceThreadId: string,
      targetThreadId: string,
      keptMessageIds: ReadonlySet<string>,
    ): { clonedMessageCount: number; runIdMap: Map<string, string> } {
      const runIdMap = new Map<string, string>();
      if (keptMessageIds.size === 0) return { clonedMessageCount: 0, runIdMap };
      const keptRows = stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position ASC",
      )
        .all(sourceThreadId)
        .filter((r) => keptMessageIds.has(String(r.id)));
      const msgIdMap = new Map(keptRows.map((r) => [String(r.id), randomUUID()]));
      const getRun = stmt(db, "SELECT * FROM runs WHERE thread_id = ? AND id = ?");
      const insRun = stmt(
        db,
        "INSERT INTO runs (thread_id, id, submission_id, input_message_id, owner_kind, active_exec_count, last_heartbeat_at, status, started_at, ended_at, failure_code) VALUES (?, ?, ?, ?, ?, 0, ?, 'completed', ?, ?, NULL)",
      );
      for (const row of keptRows) {
        if (row.role !== "assistant" || row.run_id == null || runIdMap.has(String(row.run_id))) {
          continue;
        }
        const oldRunId = String(row.run_id);
        const newRunId = randomUUID();
        const src = getRun.get(sourceThreadId, oldRunId);
        const started = String(src?.started_at ?? row.created_at);
        const ended = String(src?.ended_at ?? row.created_at);
        const inMsg = src?.input_message_id
          ? (msgIdMap.get(String(src.input_message_id)) ?? String(src.input_message_id))
          : newRunId;
        insRun.run(
          targetThreadId,
          newRunId,
          encodeText(`fork-seed:${newRunId}`),
          inMsg,
          String(src?.owner_kind ?? "human"),
          ended,
          started,
          ended,
        );
        runIdMap.set(oldRunId, newRunId);
      }
      const insUserMsg = stmt(
        db,
        "INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id) VALUES (?, ?, ?, 'user', ?, ?, ?, NULL)",
      );
      const insAsstMsg = stmt(
        db,
        "INSERT INTO messages (thread_id, id, position, role, sender_kind, text, thinking_text, created_at, run_id) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?)",
      );
      let pos = 1;
      for (const row of keptRows) {
        const msgId = msgIdMap.get(String(row.id)) ?? randomUUID();
        if (row.role === "assistant") {
          const newRunId = row.run_id != null ? (runIdMap.get(String(row.run_id)) ?? null) : null;
          if (!newRunId) continue;
          const rawThinking = row.thinking_text != null ? decodeText(row.thinking_text) : "";
          insAsstMsg.run(
            targetThreadId,
            msgId,
            pos++,
            String(row.sender_kind ?? "coworker"),
            encodeText(decodeText(row.text)),
            encodeText(rawThinking),
            String(row.created_at),
            newRunId,
          );
        } else {
          insUserMsg.run(
            targetThreadId,
            msgId,
            pos++,
            String(row.sender_kind ?? "user"),
            encodeText(decodeText(row.text)),
            String(row.created_at),
          );
        }
      }
      return { clonedMessageCount: pos - 1, runIdMap };
    },

    appendUserMessage(threadId: string, text: string, senderKind?: MessageSenderKind): string {
      const id = randomUUID();
      const resolvedSender = senderKind ?? "user";
      stmt(
        db,
        `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, ?, NULL)`,
      ).run(threadId, id, threadId, resolvedSender, encodeText(text), nowIso());
      return id;
    },

    mailbox,
    tasks,
    sessions,
    ptc,
    workingState,
    receipts,
    executor,
    transaction: executor.transaction.bind(executor),
    afterCommit: executor.afterCommit.bind(executor),

    getTopicCapabilityPackIds(topicId: string): readonly CapabilityPackId[] {
      return getTopic(topicId)?.capabilityPackIds ?? [];
    },

    resetWorkerExecutionInTx(
      workerId: string,
      options: {
        readonly failRunningReason?: RunFailure;
        readonly resetAutoRetry?: boolean;
        readonly nextWorkerState?: WorkerState;
        readonly clearQueuedHumanTurns?: boolean;
        readonly clearTodos?: boolean;
      } = {},
    ): EpochFenceToken {
      const fence = mintEpochFenceToken(workerId, bumpThreadEpoch(workerId));
      cancelPendingWorkerAskRelays(workerId);
      if (options.clearQueuedHumanTurns) {
        mailbox.clearHumanTurns(workerId);
      }
      if (options.failRunningReason) {
        failAllRunningRuns(workerId, options.failRunningReason);
      }
      if (options.resetAutoRetry) {
        setAutoRetryCount(workerId, 0);
      }
      if (options.clearTodos && (tasks.get(workerId)?.todos.length ?? 0) > 0) {
        tasks.update([], workerId, { todos: [] });
      }
      if (options.nextWorkerState) {
        updateWorkerState(workerId, options.nextWorkerState);
      }
      return fence;
    },

    fencedTransaction<T>(
      fence: EpochFenceToken,
      operation: () => T,
    ):
      | { committed: true; value: T }
      | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number } {
      const { threadId, expectedEpoch } = fence;
      return executor.transaction(() => {
        const actualEpoch = readEpoch(threadId) ?? -1;
        if (actualEpoch !== expectedEpoch) {
          return { committed: false, code: "stale_epoch", expectedEpoch, actualEpoch } as const;
        }
        return { committed: true, value: operation() } as const;
      });
    },
  };
}
