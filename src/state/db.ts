import { DatabaseSync } from "node:sqlite";
import {
  botColorSchema,
  DEFAULT_BOT_TOOLS,
  MAX_BOT_INSTRUCTIONS,
  MAX_BOT_MEMORY_BYTES,
  MAX_BOT_ROLE_SUMMARY,
  MAX_BOTS,
  MAX_HANDOFF_HOPS,
  runFailureSchema,
  runStatusSchema,
  type SseEventName,
} from "../contracts/index.js";
import { PRESETS } from "../presets/index.js";

const sqlEnum = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const colors = sqlEnum(botColorSchema.options);
const runStatuses = sqlEnum(runStatusSchema.options);
const runFailures = sqlEnum(runFailureSchema.options);
export const PERSISTED_SSE_EVENT_NAMES = [
  "run.accepted",
  "run.bot_started",
  "run.text_delta",
  "message.committed",
  "run.completed",
  "run.failed",
] as const satisfies readonly SseEventName[];
const eventNames = sqlEnum(PERSISTED_SSE_EVENT_NAMES);
const { running, completed, failed } = runStatusSchema.enum;
const schemaVersion = 10;
const defaultAllowedToolsJson = JSON.stringify(DEFAULT_BOT_TOOLS);

function backfillPresetAllowedTools(db: DatabaseSync): void {
  const update = db.prepare("UPDATE bots SET allowed_tools = ? WHERE id = ?");
  for (const preset of PRESETS) {
    for (const bot of preset.bots) {
      update.run(JSON.stringify(bot.allowedTools), bot.id);
    }
  }
}

const runsDefinition = `(
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    submission_id TEXT,
    input_message_id TEXT NOT NULL,
    retry_run_id TEXT,
    handoff_chain_id TEXT NOT NULL,
    hop INTEGER NOT NULL CHECK (hop >= 0 AND hop <= ${MAX_HANDOFF_HOPS}),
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

const schema = `
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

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

  CREATE TABLE IF NOT EXISTS thread_bots (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    bot_id TEXT NOT NULL REFERENCES bots(id),
    position INTEGER NOT NULL CHECK (position >= 0 AND position < ${MAX_BOTS}),
    PRIMARY KEY (thread_id, bot_id),
    UNIQUE (thread_id, position)
  ) STRICT;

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

  CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id),
    version INTEGER NOT NULL CHECK (version >= 1),
    updated_at TEXT NOT NULL,
    updated_by_run_id TEXT NOT NULL,
    FOREIGN KEY (thread_id, updated_by_run_id) REFERENCES runs(thread_id, id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS page_blocks (
    page_id TEXT NOT NULL REFERENCES pages(id),
    id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    text TEXT NOT NULL,
    PRIMARY KEY (page_id, id),
    UNIQUE (page_id, position)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS thread_events (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    seq INTEGER NOT NULL CHECK (seq > 0),
    event_name TEXT NOT NULL CHECK (event_name IN (${eventNames})),
    payload_json TEXT NOT NULL CHECK (json_type(payload_json) = 'object'),
    PRIMARY KEY (thread_id, seq)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS bot_memories (
    bot_id TEXT PRIMARY KEY NOT NULL REFERENCES bots(id),
    content TEXT NOT NULL CHECK (
      length(CAST(content AS BLOB)) <= ${MAX_BOT_MEMORY_BYTES} AND instr(content, char(0)) = 0
    ),
    updated_at TEXT NOT NULL,
    updated_by_run_id TEXT
  ) STRICT;
`;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    // The v4 table swap must not drop or retarget inbound foreign keys. SQLite
    // only allows changing FK enforcement outside a transaction.
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 4 || version === 5 || version === 6 || version === 7) {
      // Keep rowids: Run history uses them to identify the latest Run in a thread.
      const chainValues = version === 6 || version === 7 ? "handoff_chain_id, hop" : "id, 0";
      db.exec(`
        ALTER TABLE bots ADD COLUMN role_summary TEXT NOT NULL DEFAULT '' CHECK (
          length(role_summary) <= ${MAX_BOT_ROLE_SUMMARY} AND instr(role_summary, char(0)) = 0
        );
        ALTER TABLE bots ADD COLUMN allowed_tools TEXT NOT NULL DEFAULT '${defaultAllowedToolsJson}' CHECK (
          json_type(allowed_tools) = 'array'
        );
        CREATE TABLE runs_v8 ${runsDefinition};
        INSERT INTO runs_v8 (rowid, thread_id, id, submission_id, input_message_id,
          retry_run_id, handoff_chain_id, hop, handoff_note, active_bot_id, status, started_at, ended_at, failure_code)
          SELECT rowid, thread_id, id, submission_id, input_message_id,
            retry_run_id, ${chainValues}, NULL, active_bot_id, status, started_at, ended_at, failure_code FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_v8 RENAME TO runs;
      `);
      backfillPresetAllowedTools(db);
    } else if (version === 8 || version === 9) {
      db.exec(`
        ALTER TABLE bots ADD COLUMN allowed_tools TEXT NOT NULL DEFAULT '${defaultAllowedToolsJson}' CHECK (
          json_type(allowed_tools) = 'array'
        );
      `);
      backfillPresetAllowedTools(db);
    } else if (
      version !== schemaVersion &&
      (version !== 0 ||
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get())
    ) {
      throw new Error(
        `数据库版本 ${version} 不兼容（需要 ${schemaVersion}）；请删除数据库文件后重启。`,
      );
    }
    db.exec(schema); // Also recreates the two runs indexes dropped by the swap.
    if (
      (version === 4 ||
        version === 5 ||
        version === 6 ||
        version === 7 ||
        version === 8 ||
        version === 9) &&
      db.prepare("PRAGMA foreign_key_check").get()
    ) {
      throw new Error(`数据库版本 ${version} 升级失败：外键检查不通过。`);
    }
    db.exec(`PRAGMA user_version = ${schemaVersion}; COMMIT; PRAGMA foreign_keys = ON;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
