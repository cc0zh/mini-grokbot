import { DatabaseSync } from "node:sqlite";
import {
  attentionItemStatusSchema,
  attentionItemTypeSchema,
  botColorSchema,
  DEFAULT_BOT_TOOLS,
  MAX_BOT_INSTRUCTIONS,
  MAX_BOT_ROLE_SUMMARY,
  memoryKindSchema,
  memoryScopeSchema,
  memorySourceSchema,
  memoryStatusSchema,
  runFailureSchema,
  runOwnerKindSchema,
  runStatusSchema,
  scheduleKindSchema,
  scheduleStatusSchema,
  sessionKindSchema,
  workerStateSchema,
} from "../contracts/index.js";
import { migrateTopicMemoryDocIfNeeded } from "./memory.js";
import { decodeText } from "./storage-text.js";

const sqlEnum = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");
const colors = sqlEnum(botColorSchema.options);
const runStatuses = sqlEnum(runStatusSchema.options);
const runFailures = sqlEnum(runFailureSchema.options);
const runOwnerKinds = sqlEnum(runOwnerKindSchema.options);
const sessionKinds = sqlEnum(sessionKindSchema.options);
const workerStates = sqlEnum(workerStateSchema.options);
const attentionTypes = sqlEnum(attentionItemTypeSchema.options);
const attentionStatuses = sqlEnum(attentionItemStatusSchema.options);
const scheduleKinds = sqlEnum(scheduleKindSchema.options);
const scheduleStatuses = sqlEnum(scheduleStatusSchema.options);
const memoryScopes = sqlEnum(memoryScopeSchema.options);
const memoryKinds = sqlEnum(memoryKindSchema.options);
const memorySources = sqlEnum(memorySourceSchema.options);
const memoryStatuses = sqlEnum(memoryStatusSchema.options);
const { running, completed, failed } = runStatusSchema.enum;
export const SCHEMA_VERSION = 21;
const defaultAllowedToolsJson = JSON.stringify(DEFAULT_BOT_TOOLS);

const schema = `
  CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND instr(title, char(0)) = 0),
    capability_pack_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_type(capability_pack_ids) = 'array'),
    auto_dispatch INTEGER NOT NULL DEFAULT 0 CHECK (auto_dispatch IN (0, 1)),
    memory_doc TEXT NOT NULL DEFAULT '' CHECK (instr(memory_doc, char(0)) = 0),
    workspace_path TEXT CHECK (workspace_path IS NULL OR instr(workspace_path, char(0)) = 0),
    stages_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(stages_json) = 'array'),
    focus_expires_at_ms INTEGER,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    session_kind TEXT NOT NULL DEFAULT 'worker' CHECK (session_kind IN (${sessionKinds})),
    topic_id TEXT REFERENCES topics(id),
    parent_thread_id TEXT REFERENCES threads(id),
    worker_state TEXT CHECK (worker_state IN (${workerStates})),
    last_receipt_json TEXT CHECK (last_receipt_json IS NULL OR json_type(last_receipt_json) = 'object'),
    handoff_summary TEXT,
    handoff_boundary_msg_id TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(meta_json) = 'object'),
    last_heartbeat_at TEXT,
    undelivered_completion INTEGER NOT NULL DEFAULT 0 CHECK (undelivered_completion IN (0, 1)),
    takeover_baseline_msg_id TEXT,
    auto_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (auto_retry_count >= 0),
    run_epoch INTEGER NOT NULL DEFAULT 0 CHECK (run_epoch >= 0),
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (session_kind = 'secretary' AND topic_id IS NULL AND parent_thread_id IS NULL AND worker_state IS NULL)
      OR (session_kind = 'standalone' AND worker_state IS NULL)
      OR (session_kind = 'worker' AND topic_id IS NOT NULL AND worker_state IS NOT NULL)
    )
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS one_secretary_session
    ON threads(session_kind) WHERE session_kind = 'secretary';
  CREATE INDEX IF NOT EXISTS threads_by_topic_state
    ON threads(topic_id, worker_state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS threads_by_parent ON threads(parent_thread_id);
  CREATE INDEX IF NOT EXISTS threads_by_heartbeat ON threads(last_heartbeat_at);

  CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    color TEXT NOT NULL CHECK (color IN (${colors})),
    role_summary TEXT NOT NULL DEFAULT '' CHECK (
      length(role_summary) <= ${MAX_BOT_ROLE_SUMMARY} AND instr(role_summary, char(0)) = 0
    ),
    instructions TEXT NOT NULL CHECK (
      length(instructions) <= ${MAX_BOT_INSTRUCTIONS} AND instr(instructions, char(0)) = 0
    ),
    allowed_tools TEXT NOT NULL DEFAULT '${defaultAllowedToolsJson}' CHECK (json_type(allowed_tools) = 'array'),
    created_at TEXT NOT NULL,
    deleted_at TEXT
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS live_bot_names ON bots(name_key) WHERE deleted_at IS NULL;

  CREATE TABLE IF NOT EXISTS runs (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    submission_id TEXT,
    input_message_id TEXT NOT NULL,
    retry_run_id TEXT,
    handoff_chain_id TEXT NOT NULL,
    hop INTEGER NOT NULL CHECK (hop >= 0),
    handoff_note TEXT,
    bot_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(bot_ids_json) = 'array'),
    active_bot_id TEXT REFERENCES bots(id),
    owner_kind TEXT NOT NULL DEFAULT 'system' CHECK (owner_kind IN (${runOwnerKinds})),
    active_exec_count INTEGER NOT NULL DEFAULT 0 CHECK (active_exec_count >= 0),
    last_heartbeat_at TEXT,
    status TEXT NOT NULL CHECK (status IN (${runStatuses})),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    failure_code TEXT CHECK (failure_code IN (${runFailures})),
    PRIMARY KEY (thread_id, id),
    UNIQUE (thread_id, submission_id),
    UNIQUE (thread_id, handoff_chain_id, hop),
    FOREIGN KEY (thread_id, input_message_id) REFERENCES messages(thread_id, id),
    FOREIGN KEY (thread_id, retry_run_id) REFERENCES runs(thread_id, id),
    FOREIGN KEY (thread_id, handoff_chain_id) REFERENCES runs(thread_id, id),
    CHECK (retry_run_id <> id),
    CHECK (
      (hop = 0 AND handoff_chain_id = id AND submission_id IS NOT NULL AND (handoff_note IS NULL OR retry_run_id IS NOT NULL))
      OR (hop > 0 AND handoff_chain_id <> id AND submission_id IS NULL AND retry_run_id IS NULL)
    ),
    CHECK (
      (status = '${running}' AND ended_at IS NULL AND failure_code IS NULL)
      OR (status = '${completed}' AND ended_at IS NOT NULL AND failure_code IS NULL AND active_bot_id IS NULL)
      OR (status = '${failed}' AND ended_at IS NOT NULL AND failure_code IS NOT NULL AND active_bot_id IS NULL)
    )
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_thread
    ON runs(thread_id) WHERE status = '${running}';
  CREATE INDEX IF NOT EXISTS runs_by_thread_started_at ON runs(thread_id, started_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS messages (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position > 0),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    bot_id TEXT REFERENCES bots(id),
    run_id TEXT,
    PRIMARY KEY (thread_id, id),
    UNIQUE (thread_id, position),
    UNIQUE (thread_id, run_id, bot_id),
    FOREIGN KEY (thread_id, run_id) REFERENCES runs(thread_id, id),
    CHECK ((bot_id IS NULL) = (run_id IS NULL))
  ) STRICT;

  CREATE TRIGGER IF NOT EXISTS handoff_chain_root_insert
    BEFORE INSERT ON runs WHEN NEW.hop > 0
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM runs root
        WHERE root.thread_id = NEW.thread_id
          AND root.id = NEW.handoff_chain_id
          AND root.hop = 0
          AND root.handoff_chain_id = root.id
          AND root.input_message_id = NEW.input_message_id
      ) THEN RAISE(ABORT, 'invalid handoff chain root') END;
    END;

  CREATE TRIGGER IF NOT EXISTS handoff_chain_identity_immutable
    BEFORE UPDATE OF thread_id, id, handoff_chain_id, hop, input_message_id ON runs
    BEGIN
      SELECT RAISE(ABORT, 'immutable handoff chain identity');
    END;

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

  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    worker_session_id TEXT REFERENCES threads(id),
    kind TEXT NOT NULL CHECK (kind IN (${scheduleKinds})),
    cron_expr TEXT,
    run_at TEXT,
    task_prompt TEXT NOT NULL CHECK (length(trim(task_prompt)) > 0 AND instr(task_prompt, char(0)) = 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${scheduleStatuses})),
    last_digest_hash TEXT,
    last_run_at TEXT,
    next_run_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (kind = 'once' AND run_at IS NOT NULL AND cron_expr IS NULL)
      OR (kind = 'recurring' AND cron_expr IS NOT NULL AND length(trim(cron_expr)) > 0)
    )
  ) STRICT;

  CREATE INDEX IF NOT EXISTS schedules_by_topic_status ON schedules(topic_id, status);
  CREATE INDEX IF NOT EXISTS schedules_by_status_next_run ON schedules(status, next_run_at);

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
    workspace_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'committed', 'applied')),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN (${memoryScopes})),
    topic_id TEXT REFERENCES topics(id),
    kind TEXT NOT NULL CHECK (kind IN (${memoryKinds})),
    summary TEXT NOT NULL CHECK (length(trim(summary)) > 0 AND instr(summary, char(0)) = 0),
    detail TEXT NOT NULL CHECK (instr(detail, char(0)) = 0),
    source TEXT NOT NULL CHECK (source IN (${memorySources})),
    checkpoint_id TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
    origin_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${memoryStatuses})),
    superseded_by TEXT REFERENCES memory_items(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (scope = 'global' AND topic_id IS NULL)
      OR (scope = 'topic' AND topic_id IS NOT NULL)
    ),
    CHECK (superseded_by IS NULL OR superseded_by <> id),
    CHECK ((status = 'active' AND superseded_by IS NULL) OR status = 'superseded')
  ) STRICT;

  CREATE INDEX IF NOT EXISTS memory_items_by_scope_topic_status
    ON memory_items(scope, topic_id, status, kind, updated_at DESC);
  CREATE INDEX IF NOT EXISTS memory_items_by_checkpoint ON memory_items(checkpoint_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
    memory_id UNINDEXED,
    summary,
    detail,
    tokenize='trigram'
  );

  CREATE TABLE IF NOT EXISTS runtime_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_kind TEXT NOT NULL CHECK (queue_kind IN ('user_queue', 'steered_receipt', 'pending_update')),
    scope_key TEXT NOT NULL,
    item_key TEXT NOT NULL,
    flag INTEGER NOT NULL DEFAULT 0 CHECK (flag IN (0, 1)),
    text TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(payload_json) = 'object'),
    created_at TEXT NOT NULL,
    UNIQUE (queue_kind, scope_key, item_key)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS runtime_queue_by_kind_scope
    ON runtime_queue(queue_kind, scope_key, id);
  CREATE INDEX IF NOT EXISTS runtime_queue_by_kind_flag
    ON runtime_queue(queue_kind, flag);
`;

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name),
  );
}

function tableCols(db: DatabaseSync, name: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${name})`)
    .all()
    .map((r) => String(r.name));
}

function safeDecodeLegacyText(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) return "";
  try {
    return String(decodeText(raw));
  } catch {
    return raw;
  }
}

function addMissingColumns(
  db: DatabaseSync,
  table: string,
  columnDefs: ReadonlyArray<readonly [string, string]>,
): void {
  if (!tableExists(db, table)) return;
  const cols = new Set(tableCols(db, table));
  for (const [col, def] of columnDefs) {
    if (!cols.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
  }
}

function migrateTopicsAndThreadsTables(db: DatabaseSync): void {
  addMissingColumns(db, "topics", [
    ["archived_at", "TEXT"],
    ["workspace_path", "TEXT"],
    ["stages_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["focus_expires_at_ms", "INTEGER"],
  ]);
  if (tableExists(db, "topics") && tableExists(db, "topic_focus_leases")) {
    db.exec(`
      UPDATE topics SET focus_expires_at_ms = (
        SELECT expires_at_ms FROM topic_focus_leases WHERE topic_focus_leases.topic_id = topics.id
      );
      DROP TABLE topic_focus_leases;
    `);
  }
  addMissingColumns(db, "threads", [
    ["handoff_summary", "TEXT"],
    ["handoff_boundary_msg_id", "TEXT"],
    ["archived_at", "TEXT"],
    ["meta_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["last_heartbeat_at", "TEXT"],
    ["undelivered_completion", "INTEGER NOT NULL DEFAULT 0"],
    ["takeover_baseline_msg_id", "TEXT"],
    ["auto_retry_count", "INTEGER NOT NULL DEFAULT 0"],
    ["run_epoch", "INTEGER NOT NULL DEFAULT 0 CHECK (run_epoch >= 0)"],
  ]);
  if (tableExists(db, "threads") && tableExists(db, "worker_runtime_meta")) {
    db.exec(`
      UPDATE threads SET
        takeover_baseline_msg_id = (SELECT takeover_baseline_msg_id FROM worker_runtime_meta WHERE worker_session_id = threads.id),
        auto_retry_count = COALESCE((SELECT auto_retry_count FROM worker_runtime_meta WHERE worker_session_id = threads.id), 0);
      DROP TABLE worker_runtime_meta;
    `);
  }
  db.exec("DROP TABLE IF EXISTS task_meta;");
}

function rebuildThreadsDropTakeoverState(db: DatabaseSync): void {
  if (!tableExists(db, "threads")) return;
  const ddlRow = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'threads'")
    .get() as { sql?: string } | undefined;
  db.exec("UPDATE threads SET worker_state = 'idle' WHERE worker_state = 'human_taken_over';");
  if (!ddlRow?.sql?.includes("human_taken_over")) return;
  db.exec(`
    CREATE TABLE threads_v21 (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      session_kind TEXT NOT NULL DEFAULT 'worker' CHECK (session_kind IN (${sessionKinds})),
      topic_id TEXT REFERENCES topics(id),
      parent_thread_id TEXT REFERENCES threads(id),
      worker_state TEXT CHECK (worker_state IN (${workerStates})),
      last_receipt_json TEXT CHECK (last_receipt_json IS NULL OR json_type(last_receipt_json) = 'object'),
      handoff_summary TEXT,
      handoff_boundary_msg_id TEXT,
      meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(meta_json) = 'object'),
      last_heartbeat_at TEXT,
      undelivered_completion INTEGER NOT NULL DEFAULT 0 CHECK (undelivered_completion IN (0, 1)),
      takeover_baseline_msg_id TEXT,
      auto_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (auto_retry_count >= 0),
      run_epoch INTEGER NOT NULL DEFAULT 0 CHECK (run_epoch >= 0),
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (session_kind = 'secretary' AND topic_id IS NULL AND parent_thread_id IS NULL AND worker_state IS NULL)
        OR (session_kind = 'standalone' AND worker_state IS NULL)
        OR (session_kind = 'worker' AND topic_id IS NOT NULL AND worker_state IS NOT NULL)
      )
    ) STRICT;
    INSERT INTO threads_v21 (
      id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json,
      handoff_summary, handoff_boundary_msg_id, meta_json, last_heartbeat_at,
      undelivered_completion, takeover_baseline_msg_id, auto_retry_count, run_epoch,
      archived_at, created_at, updated_at
    )
    SELECT
      id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json,
      handoff_summary, handoff_boundary_msg_id, meta_json, last_heartbeat_at,
      undelivered_completion, takeover_baseline_msg_id, auto_retry_count, run_epoch,
      archived_at, created_at, updated_at
    FROM threads;
    DROP TABLE threads;
    ALTER TABLE threads_v21 RENAME TO threads;
  `);
}

function backfillMemoryFts(db: DatabaseSync): void {
  if (!tableExists(db, "memory_items") || !tableExists(db, "memory_items_fts")) return;
  const rows = db
    .prepare(
      `SELECT m.id, m.summary, m.detail FROM memory_items m
       WHERE NOT EXISTS (SELECT 1 FROM memory_items_fts f WHERE f.memory_id = m.id)`,
    )
    .all();
  if (rows.length === 0) return;
  const ins = db.prepare(
    "INSERT INTO memory_items_fts (memory_id, summary, detail) VALUES (?, ?, ?)",
  );
  for (const row of rows) {
    ins.run(String(row.id), safeDecodeLegacyText(row.summary), safeDecodeLegacyText(row.detail));
  }
}

function migrateLegacyToV21(db: DatabaseSync, version: number): void {
  db.exec(`
    DROP TABLE IF EXISTS thread_bots;
    DROP TABLE IF EXISTS thread_events;
    DROP TABLE IF EXISTS bot_memories;
    DROP TABLE IF EXISTS page_annotations;
    DROP TABLE IF EXISTS page_checkstates;
    DROP TABLE IF EXISTS page_block_suggestions;
    DROP TABLE IF EXISTS page_block_revisions;
    DROP TABLE IF EXISTS page_blocks;
    DROP TABLE IF EXISTS pages;
    DROP TABLE IF EXISTS run_bots;
    DROP TABLE IF EXISTS pending_user_queue;
    DROP TABLE IF EXISTS steered_receipts;
    DROP TABLE IF EXISTS pending_updates;
  `);
  migrateTopicsAndThreadsTables(db);
  addMissingColumns(db, "runs", [
    ["bot_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["owner_kind", "TEXT NOT NULL DEFAULT 'system'"],
    ["active_exec_count", "INTEGER NOT NULL DEFAULT 0"],
    ["last_heartbeat_at", "TEXT"],
  ]);
  rebuildThreadsDropTakeoverState(db);

  if (tableExists(db, "attention_items") && tableCols(db, "attention_items").includes("page_id")) {
    db.exec(`
      CREATE TABLE attention_items_v19 (
        id TEXT PRIMARY KEY NOT NULL,
        type TEXT NOT NULL CHECK (type IN (${attentionTypes})),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${attentionStatuses})),
        topic_id TEXT NOT NULL REFERENCES topics(id),
        worker_session_id TEXT REFERENCES threads(id),
        payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(payload_json) = 'object'),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT,
        CHECK ((status = 'open' AND resolved_at IS NULL) OR (status IN ('resolved', 'dismissed') AND resolved_at IS NOT NULL))
      ) STRICT;
      INSERT INTO attention_items_v19 (id, type, status, topic_id, worker_session_id, payload_json, created_at, updated_at, resolved_at)
      SELECT id, type, status, topic_id, worker_session_id, payload_json, created_at, updated_at, resolved_at FROM attention_items;
      DROP TABLE attention_items;
      ALTER TABLE attention_items_v19 RENAME TO attention_items;
    `);
  }

  db.exec(schema);

  if (version <= 17 && tableExists(db, "bots")) {
    db.prepare("UPDATE bots SET allowed_tools = ? WHERE allowed_tools = ?").run(
      defaultAllowedToolsJson,
      '["write_memory"]',
    );
    const legacyTopics = db.prepare("SELECT id, memory_doc, created_at FROM topics").all();
    for (const row of legacyTopics) {
      const legacyDoc = safeDecodeLegacyText(row.memory_doc);
      if (legacyDoc.trim().length > 0) {
        migrateTopicMemoryDocIfNeeded(db, {
          topicId: String(row.id),
          memoryDoc: legacyDoc,
          createdAt: String(row.created_at),
        });
      }
    }
  }
  backfillMemoryFts(db);
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const initialVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const isFresh =
      initialVersion === 0 &&
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get();
    if (!isFresh && (initialVersion < 13 || initialVersion > SCHEMA_VERSION)) {
      throw new Error(
        `数据库版本 ${initialVersion} 不兼容（需要 ${SCHEMA_VERSION}）；请删除数据库文件后重启。`,
      );
    }

    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE;");
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version >= 13 && version < SCHEMA_VERSION) {
      migrateLegacyToV21(db, version);
    } else {
      db.exec(schema);
    }
    if (version >= 13 && version < SCHEMA_VERSION && db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error(`数据库版本 ${version} 升级失败：外键检查不通过。`);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT; PRAGMA foreign_keys = ON;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
