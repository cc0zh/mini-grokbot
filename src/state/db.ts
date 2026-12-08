import { DatabaseSync } from "node:sqlite";
import {
  attentionItemStatusSchema,
  attentionItemTypeSchema,
  botColorSchema,
  DEFAULT_BOT_TOOLS,
  MAX_BOT_INSTRUCTIONS,
  MAX_BOT_ROLE_SUMMARY,
  MAX_BOTS,
  pageAnnotationStatusSchema,
  pageBlockEditorSchema,
  pageBlockSuggestionStatusSchema,
  pageKindSchema,
  runFailureSchema,
  runStatusSchema,
  scheduleKindSchema,
  scheduleStatusSchema,
  sessionKindSchema,
  topicClaimStatusSchema,
  topicDecisionStatusSchema,
  topicTrackStatusSchema,
  workerStateSchema,
} from "../contracts/index.js";

const sqlEnum = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const colors = sqlEnum(botColorSchema.options);
const runStatuses = sqlEnum(runStatusSchema.options);
const runFailures = sqlEnum(runFailureSchema.options);
const sessionKinds = sqlEnum(sessionKindSchema.options);
const workerStates = sqlEnum(workerStateSchema.options);
const attentionItemTypes = sqlEnum(attentionItemTypeSchema.options);
const attentionItemStatuses = sqlEnum(attentionItemStatusSchema.options);
const scheduleKinds = sqlEnum(scheduleKindSchema.options);
const scheduleStatuses = sqlEnum(scheduleStatusSchema.options);
const pageAnnotationStatuses = sqlEnum(pageAnnotationStatusSchema.options);
const pageKinds = sqlEnum(pageKindSchema.options);
const pageBlockEditors = sqlEnum(pageBlockEditorSchema.options);
const pageBlockSuggestionStatuses = sqlEnum(pageBlockSuggestionStatusSchema.options);
const topicDecisionStatuses = sqlEnum(topicDecisionStatusSchema.options);
const topicTrackStatuses = sqlEnum(topicTrackStatusSchema.options);
const topicClaimStatuses = sqlEnum(topicClaimStatusSchema.options);
const { running, completed, failed } = runStatusSchema.enum;
export const SCHEMA_VERSION = 16;
const defaultAllowedToolsJson = JSON.stringify(DEFAULT_BOT_TOOLS);

const threadsDefinition = `(
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    session_kind TEXT NOT NULL DEFAULT 'worker' CHECK (session_kind IN (${sessionKinds})),
    topic_id TEXT REFERENCES topics(id),
    parent_thread_id TEXT REFERENCES threads(id),
    worker_state TEXT CHECK (worker_state IN (${workerStates})),
    last_receipt_json TEXT CHECK (last_receipt_json IS NULL OR json_type(last_receipt_json) = 'object'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (session_kind = 'secretary' AND topic_id IS NULL AND parent_thread_id IS NULL AND worker_state IS NULL)
      OR (session_kind = 'worker' AND topic_id IS NOT NULL AND worker_state IS NOT NULL)
    )
  ) STRICT`;

const pagesDefinition = `(
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    thread_id TEXT REFERENCES threads(id),
    kind TEXT NOT NULL DEFAULT 'hub' CHECK (kind IN (${pageKinds})),
    title TEXT NOT NULL DEFAULT '' CHECK (instr(title, char(0)) = 0),
    version INTEGER NOT NULL CHECK (version >= 1),
    updated_at TEXT NOT NULL,
    updated_by_run_id TEXT,
    last_changed_block_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_type(last_changed_block_ids) = 'array'),
    last_change_summary TEXT NOT NULL DEFAULT '' CHECK (instr(last_change_summary, char(0)) = 0),
    FOREIGN KEY (thread_id, updated_by_run_id) REFERENCES runs(thread_id, id)
  ) STRICT`;

const runsDefinition = `(
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    submission_id TEXT,
    input_message_id TEXT NOT NULL,
    retry_run_id TEXT,
    handoff_chain_id TEXT NOT NULL,
    hop INTEGER NOT NULL CHECK (hop >= 0),
    handoff_note TEXT,
    active_bot_id TEXT,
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
    FOREIGN KEY (thread_id, id, active_bot_id) REFERENCES run_bots(thread_id, run_id, bot_id),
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
  ) STRICT`;

const topicDecisionsDefinition = `(
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    status TEXT NOT NULL CHECK (status IN (${topicDecisionStatuses})),
    question TEXT NOT NULL CHECK (instr(question, char(0)) = 0),
    chosen_option_id TEXT,
    decision_text TEXT NOT NULL DEFAULT '' CHECK (instr(decision_text, char(0)) = 0),
    rationale TEXT NOT NULL DEFAULT '' CHECK (instr(rationale, char(0)) = 0),
    options_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(options_json) = 'array'),
    superseded_by_id TEXT REFERENCES topic_decisions(id),
    updated_at TEXT NOT NULL
  ) STRICT`;

const topicTracksDefinition = `(
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    title TEXT NOT NULL CHECK (instr(title, char(0)) = 0),
    status TEXT NOT NULL CHECK (status IN (${topicTrackStatuses})),
    worker_session_id TEXT REFERENCES threads(id),
    blocker_reason TEXT CHECK (blocker_reason IS NULL OR instr(blocker_reason, char(0)) = 0),
    next_action TEXT NOT NULL DEFAULT '' CHECK (instr(next_action, char(0)) = 0),
    updated_at TEXT NOT NULL
  ) STRICT`;

const topicClaimsDefinition = `(
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    statement TEXT NOT NULL CHECK (instr(statement, char(0)) = 0),
    source_url TEXT CHECK (source_url IS NULL OR instr(source_url, char(0)) = 0),
    source_label TEXT NOT NULL DEFAULT '' CHECK (instr(source_label, char(0)) = 0),
    status TEXT NOT NULL CHECK (status IN (${topicClaimStatuses})),
    checked_at TEXT NOT NULL
  ) STRICT`;

const topicsTableSql = `
  CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND instr(title, char(0)) = 0),
    capability_pack_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_type(capability_pack_ids) = 'array'),
    auto_dispatch INTEGER NOT NULL DEFAULT 0 CHECK (auto_dispatch IN (0, 1)),
    memory_doc TEXT NOT NULL DEFAULT '' CHECK (instr(memory_doc, char(0)) = 0),
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
`;

const schema = `
  ${topicsTableSql}

  CREATE TABLE IF NOT EXISTS threads ${threadsDefinition};

  CREATE UNIQUE INDEX IF NOT EXISTS one_secretary_session
    ON threads(session_kind) WHERE session_kind = 'secretary';
  CREATE INDEX IF NOT EXISTS threads_by_topic_state
    ON threads(topic_id, worker_state);
  CREATE INDEX IF NOT EXISTS threads_by_parent
    ON threads(parent_thread_id);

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
    allowed_tools TEXT NOT NULL DEFAULT '${defaultAllowedToolsJson}' CHECK (
      json_type(allowed_tools) = 'array'
    ),
    created_at TEXT NOT NULL,
    deleted_at TEXT
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS live_bot_names ON bots(name_key) WHERE deleted_at IS NULL;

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
    FOREIGN KEY (thread_id, run_id, bot_id) REFERENCES run_bots(thread_id, run_id, bot_id),
    CHECK ((bot_id IS NULL) = (run_id IS NULL))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS runs ${runsDefinition};

  CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_thread
    ON runs(thread_id) WHERE status = '${running}';
  CREATE INDEX IF NOT EXISTS runs_by_thread_started_at ON runs(thread_id, started_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS run_bots (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0 AND position < ${MAX_BOTS}),
    bot_id TEXT NOT NULL REFERENCES bots(id),
    PRIMARY KEY (thread_id, run_id, bot_id),
    UNIQUE (thread_id, run_id, position),
    FOREIGN KEY (thread_id, run_id) REFERENCES runs(thread_id, id)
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

  CREATE TABLE IF NOT EXISTS pages ${pagesDefinition};

  CREATE INDEX IF NOT EXISTS pages_by_topic ON pages(topic_id);
  CREATE UNIQUE INDEX IF NOT EXISTS one_hub_page_per_topic
    ON pages(topic_id) WHERE kind = 'hub';

  CREATE TRIGGER IF NOT EXISTS pages_worker_topic_guard
    BEFORE INSERT ON pages
    WHEN NEW.thread_id IS NOT NULL
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM threads t
        WHERE t.id = NEW.thread_id
          AND t.session_kind = 'worker'
          AND t.topic_id = NEW.topic_id
      ) THEN RAISE(ABORT, 'page must belong to a worker session in the same topic') END;
    END;

  CREATE TRIGGER IF NOT EXISTS pages_topic_thread_immutable
    BEFORE UPDATE OF topic_id ON pages
    BEGIN
      SELECT RAISE(ABORT, 'immutable page topic');
    END;

  CREATE TABLE IF NOT EXISTS page_blocks (
    page_id TEXT NOT NULL REFERENCES pages(id),
    id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    text TEXT NOT NULL,
    block_version INTEGER NOT NULL DEFAULT 1 CHECK (block_version >= 1),
    last_edited_by TEXT NOT NULL DEFAULT 'coworker' CHECK (last_edited_by IN (${pageBlockEditors})),
    locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    PRIMARY KEY (page_id, id),
    UNIQUE (page_id, position)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS page_block_revisions (
    id TEXT PRIMARY KEY NOT NULL,
    page_id TEXT NOT NULL REFERENCES pages(id),
    block_id TEXT NOT NULL,
    prev_text TEXT NOT NULL,
    next_text TEXT NOT NULL,
    edited_by TEXT NOT NULL CHECK (edited_by IN (${pageBlockEditors})),
    reason TEXT NOT NULL DEFAULT '' CHECK (instr(reason, char(0)) = 0),
    run_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (page_id, block_id) REFERENCES page_blocks(page_id, id) ON DELETE CASCADE
  ) STRICT;

  CREATE INDEX IF NOT EXISTS page_block_revisions_by_page_block
    ON page_block_revisions(page_id, block_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS page_block_suggestions (
    id TEXT PRIMARY KEY NOT NULL,
    page_id TEXT NOT NULL REFERENCES pages(id),
    block_id TEXT NOT NULL,
    proposed_text TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '' CHECK (instr(reason, char(0)) = 0),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${pageBlockSuggestionStatuses})),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (page_id, block_id) REFERENCES page_blocks(page_id, id) ON DELETE CASCADE
  ) STRICT;

  CREATE INDEX IF NOT EXISTS page_block_suggestions_by_page_status
    ON page_block_suggestions(page_id, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS page_checkstates (
    page_id TEXT NOT NULL REFERENCES pages(id),
    block_id TEXT NOT NULL,
    checked INTEGER NOT NULL DEFAULT 0 CHECK (checked IN (0, 1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (page_id, block_id),
    FOREIGN KEY (page_id, block_id) REFERENCES page_blocks(page_id, id) ON DELETE CASCADE
  ) STRICT;

  CREATE TABLE IF NOT EXISTS page_annotations (
    id TEXT PRIMARY KEY NOT NULL,
    page_id TEXT NOT NULL REFERENCES pages(id),
    block_id TEXT NOT NULL,
    body TEXT NOT NULL CHECK (length(trim(body)) > 0 AND instr(body, char(0)) = 0),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${pageAnnotationStatuses})),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (page_id, block_id) REFERENCES page_blocks(page_id, id) ON DELETE CASCADE
  ) STRICT;

  CREATE INDEX IF NOT EXISTS page_annotations_by_page_block
    ON page_annotations(page_id, block_id, created_at);

  CREATE TABLE IF NOT EXISTS attention_items (
    id TEXT PRIMARY KEY NOT NULL,
    type TEXT NOT NULL CHECK (type IN (${attentionItemTypes})),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${attentionItemStatuses})),
    topic_id TEXT NOT NULL REFERENCES topics(id),
    worker_session_id TEXT REFERENCES threads(id),
    page_id TEXT REFERENCES pages(id),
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

  CREATE INDEX IF NOT EXISTS schedules_by_topic_status
    ON schedules(topic_id, status);

  CREATE TABLE IF NOT EXISTS topic_decisions ${topicDecisionsDefinition};
  CREATE INDEX IF NOT EXISTS topic_decisions_by_topic_status
    ON topic_decisions(topic_id, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS topic_tracks ${topicTracksDefinition};
  CREATE INDEX IF NOT EXISTS topic_tracks_by_topic_status
    ON topic_tracks(topic_id, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS topic_claims ${topicClaimsDefinition};
  CREATE INDEX IF NOT EXISTS topic_claims_by_topic_status
    ON topic_claims(topic_id, status, checked_at DESC);
`;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    // SQLite only allows changing FK enforcement outside a transaction.
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE;");
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const isFreshEmpty =
      version === 0 &&
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get();
    if (
      !isFreshEmpty &&
      version !== 13 &&
      version !== 14 &&
      version !== 15 &&
      version !== SCHEMA_VERSION
    ) {
      throw new Error(
        `数据库版本 ${version} 不兼容（需要 ${SCHEMA_VERSION}）；请删除数据库文件后重启。`,
      );
    }

    if (version === 13) {
      db.exec(`
        DROP TABLE IF EXISTS thread_bots;
        DROP TABLE IF EXISTS thread_events;
        DROP TABLE IF EXISTS bot_memories;
      `);
    }

    if (version === 13 || version === 14) {
      const topicCols = db
        .prepare("PRAGMA table_info(topics)")
        .all()
        .map((row) => String(row.name));
      if (!topicCols.includes("archived_at")) {
        db.exec("ALTER TABLE topics ADD COLUMN archived_at TEXT;");
      }
    }

    db.exec(schema); // Also creates/recreates indexes and triggers if missing.
    if (
      (version === 13 || version === 14 || version === 15) &&
      db.prepare("PRAGMA foreign_key_check").get()
    ) {
      throw new Error(`数据库版本 ${version} 升级失败：外键检查不通过。`);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT; PRAGMA foreign_keys = ON;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
