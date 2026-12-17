import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SqliteDatabase = DatabaseSync;

import { AGENT_TYPE_IDS } from "../contracts/agent-primitives.js";
import { attentionItemStatusSchema, attentionItemTypeSchema } from "../contracts/domain.js";
import {
  MAILBOX_SIGNAL_KINDS,
  MESSAGE_SENDER_KINDS,
  RUN_FAILURES,
  RUN_OWNER_KINDS,
  RUN_STATUSES,
  runStatusSchema,
  SESSION_KINDS,
  WORKER_ASK_RELAY_STATUSES,
  WORKER_STATES,
} from "../contracts/session-state.js";
import {
  workflowPresetSourceSchema,
  workflowRunStatusSchema,
  workflowTriggerSourceSchema,
} from "../contracts/workflow-schemas.js";
import { snapshotSandboxModeSchema, snapshotStatusSchema } from "../contracts/workspace-schemas.js";
import { sqlEnumList } from "./sql-primitives.js";
import {
  getRegisteredSchemaDdl,
  markRegisteredDdlsApplied,
  registerSchemaDdl,
} from "./sqlite-executor.js";

export const SCHEMA_VERSION = 1;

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
const snapshotSandboxModes = sqlEnumList(snapshotSandboxModeSchema.options);
const snapshotStatuses = sqlEnumList(snapshotStatusSchema.options);
const workflowRunStatuses = sqlEnumList(workflowRunStatusSchema.options);
const workflowTriggerSources = sqlEnumList(workflowTriggerSourceSchema.options);
const workflowPresetSources = sqlEnumList(workflowPresetSourceSchema.options);
const { running, completed, failed } = runStatusSchema.enum;

const schema = `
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
    active_snapshot_id TEXT REFERENCES snapshots(id),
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


  CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    task_id TEXT REFERENCES threads(id),
    parent_session_id TEXT REFERENCES threads(id),
    origin_message_id TEXT,
    stage TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('task_complete', 'manual', 'rewind_backup', 'rewind')),
    intent_summary TEXT NOT NULL,
    decision_notes TEXT NOT NULL DEFAULT '',
    files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(files_json) = 'array'),
    transcript_rel_path TEXT,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS checkpoints_by_topic_created
    ON checkpoints(topic_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS rewind_journal (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
    stage_dir TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    parent_snapshot_id TEXT REFERENCES snapshots(id),
    owner_thread_id TEXT REFERENCES threads(id),
    workflow_run_id TEXT,
    branch_key TEXT NOT NULL DEFAULT 'main',
    sandbox_mode TEXT NOT NULL CHECK (sandbox_mode IN (${snapshotSandboxModes})),
    status TEXT NOT NULL CHECK (status IN (${snapshotStatuses})),
    sandbox_rel_dir TEXT,
    base_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(base_manifest_json) = 'object'),
    head_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(head_manifest_json) = 'object'),
    read_set_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(read_set_json) = 'object'),
    write_set_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(write_set_json) = 'array'),
    verify_receipt_id TEXT,
    verify_summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (parent_snapshot_id IS NULL OR parent_snapshot_id <> id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS snapshots_by_topic_status
    ON snapshots(topic_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS snapshots_by_parent ON snapshots(parent_snapshot_id);
  CREATE INDEX IF NOT EXISTS snapshots_by_workflow_run ON snapshots(workflow_run_id, branch_key);

  CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    root_snapshot_id TEXT NOT NULL REFERENCES snapshots(id),
    origin_session_id TEXT REFERENCES threads(id),
    origin_message_id TEXT,
    preset_id TEXT,
    preset_source TEXT NOT NULL DEFAULT 'builtin' CHECK (preset_source IN (${workflowPresetSources})),
    trigger_source TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_source IN (${workflowTriggerSources})),
    schedule_id TEXT,
    stopped_by_user INTEGER NOT NULL DEFAULT 0 CHECK (stopped_by_user IN (0, 1)),
    title TEXT NOT NULL,
    blueprint_json TEXT NOT NULL CHECK (json_type(blueprint_json) = 'object'),
    node_states_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(node_states_json) = 'object'),
    slot_threads_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(slot_threads_json) = 'object'),
    edge_bounces_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(edge_bounces_json) = 'object'),
    status TEXT NOT NULL CHECK (status IN (${workflowRunStatuses})),
    merged_checkpoint_id TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS workflow_runs_by_topic_created
    ON workflow_runs(topic_id, created_at DESC);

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

function splitTopLevelSqlItems(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

export function parseSchemaDdlTables(ddl: string): {
  readonly strictTables: ReadonlyMap<string, readonly string[]>;
  readonly virtualTables: ReadonlySet<string>;
} {
  const strictTables = new Map<string, readonly string[]>();
  const virtualTables = new Set<string>();
  const headerRe =
    /CREATE\s+(VIRTUAL\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)(?:\s+USING\s+[a-z0-9_]+)?\s*\(/gi;
  for (let m = headerRe.exec(ddl); m !== null; m = headerRe.exec(ddl)) {
    const isVirtual = Boolean(m[1]);
    const tableName = m[2];
    if (!tableName) continue;
    const openParenIdx = headerRe.lastIndex - 1;
    let depth = 1;
    let quote = "";
    let idx = openParenIdx + 1;
    while (idx < ddl.length && depth > 0) {
      const ch = ddl[idx];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      idx += 1;
    }
    if (isVirtual) {
      virtualTables.add(tableName);
      continue;
    }
    const cols: string[] = [];
    for (const rawItem of splitTopLevelSqlItems(ddl.slice(openParenIdx + 1, idx - 1))) {
      const item = rawItem.trim();
      if (!item || /^(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(item)) {
        continue;
      }
      const colMatch = /^([a-z0-9_]+)\s+/i.exec(item);
      if (colMatch?.[1]) cols.push(colMatch[1]);
    }
    strictTables.set(tableName, Object.freeze(cols));
  }
  return { strictTables, virtualTables };
}

registerSchemaDdl("core", schema);

export const EXPECTED_SCHEMA_TABLES = {
  get strictTables() {
    return parseSchemaDdlTables(getRegisteredSchemaDdl()).strictTables;
  },
  get virtualTables() {
    return parseSchemaDdlTables(getRegisteredSchemaDdl()).virtualTables;
  },
};

function isCurrentSchemaVersion(
  db: DatabaseSync,
  initialVersion: number,
  expected: ReturnType<typeof parseSchemaDdlTables>,
): boolean {
  if (initialVersion !== SCHEMA_VERSION) return false;
  const hasTableStmt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  for (const virtualName of expected.virtualTables) {
    if (!hasTableStmt.get(virtualName)) return false;
  }
  const colsStmt = db.prepare("SELECT name FROM pragma_table_info(?)");
  for (const [tableName, expectedCols] of expected.strictTables) {
    if (!hasTableStmt.get(tableName)) return false;
    const existing = new Set(colsStmt.all(tableName).map((row) => String(row.name)));
    if (existing.size !== expectedCols.length || !expectedCols.every((c) => existing.has(c))) {
      return false;
    }
  }
  return true;
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const initialVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const hasExistingTables = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get(),
    );
    const isFresh = initialVersion === 0 && !hasExistingTables;
    const fullDdl = getRegisteredSchemaDdl();
    const isCurrentSchema = isCurrentSchemaVersion(
      db,
      initialVersion,
      parseSchemaDdlTables(fullDdl),
    );

    if (!isFresh && !isCurrentSchema) {
      throw new Error(
        `数据库版本 ${initialVersion} 不兼容（需要 ${SCHEMA_VERSION}）；请删除数据库文件后重启。`,
      );
    }

    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE;");
    db.exec(fullDdl);
    if (db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("数据库外键一致性检查失败；请删除损坏的数据库文件后重启。");
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT; PRAGMA foreign_keys = ON;`);
    markRegisteredDdlsApplied(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
