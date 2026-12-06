import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

const persistedV4Events = [
  "run.accepted",
  "run.bot_started",
  "run.text_delta",
  "message.committed",
  "run.completed",
  "run.failed",
];

// Frozen from 81f3076. Never derive this fixture from the current schema or contracts.
const v4Schema = `
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    color TEXT NOT NULL CHECK (color IN ('blue', 'teal', 'green', 'orange', 'pink', 'purple')),
    instructions TEXT NOT NULL CHECK (
      length(instructions) <= 2000 AND instr(instructions, char(0)) = 0
    ),
    created_at TEXT NOT NULL,
    deleted_at TEXT
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS live_bot_names ON bots(name_key) WHERE deleted_at IS NULL;

  CREATE TABLE IF NOT EXISTS thread_bots (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    bot_id TEXT NOT NULL REFERENCES bots(id),
    position INTEGER NOT NULL CHECK (position >= 0 AND position < 10),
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

  CREATE TABLE IF NOT EXISTS runs (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    input_message_id TEXT NOT NULL,
    retry_run_id TEXT,
    active_bot_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    failure_code TEXT CHECK (failure_code IN ('timeout', 'model_error', 'model_config', 'interrupted', 'internal_error', 'context_overflow')),
    PRIMARY KEY (thread_id, id),
    UNIQUE (thread_id, submission_id),
    FOREIGN KEY (thread_id, input_message_id) REFERENCES messages(thread_id, id),
    FOREIGN KEY (thread_id, retry_run_id) REFERENCES runs(thread_id, id),
    FOREIGN KEY (thread_id, id, active_bot_id) REFERENCES run_bots(thread_id, run_id, bot_id),
    CHECK (retry_run_id <> id),
    CHECK (
      (status = 'running' AND ended_at IS NULL AND failure_code IS NULL)
      OR (status = 'completed' AND ended_at IS NOT NULL AND failure_code IS NULL AND active_bot_id IS NULL)
      OR (status = 'failed' AND ended_at IS NOT NULL AND failure_code IS NOT NULL AND active_bot_id IS NULL)
    )
  ) STRICT;

  CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_thread
    ON runs(thread_id) WHERE status = 'running';
  CREATE INDEX IF NOT EXISTS runs_by_thread_started_at ON runs(thread_id, started_at DESC, id DESC);

  CREATE TABLE IF NOT EXISTS run_bots (
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0 AND position < 10),
    bot_id TEXT NOT NULL REFERENCES bots(id),
    PRIMARY KEY (thread_id, run_id, bot_id),
    UNIQUE (thread_id, run_id, position),
    FOREIGN KEY (thread_id, run_id) REFERENCES runs(thread_id, id)
  ) STRICT;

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
    event_name TEXT NOT NULL CHECK (event_name IN ('run.accepted', 'run.bot_started', 'run.text_delta', 'message.committed', 'run.completed', 'run.failed')),
    payload_json TEXT NOT NULL CHECK (json_type(payload_json) = 'object'),
    PRIMARY KEY (thread_id, seq)
  ) STRICT;
  PRAGMA user_version = 4;
`;

function contents(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all();
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      {
        rows: db.prepare(`SELECT rowid, * FROM ${name} ORDER BY rowid`).all(),
        foreignKeys: db.prepare(`PRAGMA foreign_key_list(${name})`).all(),
        indexes: db
          .prepare(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? ORDER BY name",
          )
          .all(name),
      },
    ]),
  );
}

async function verifyLegacyVersion(version) {
  await withT2Service(async (api) => {
    const legacy = new DatabaseSync(api.dbPath);
    const at = "2026-01-01T00:00:00.000Z";
    let history;
    try {
      legacy.exec(
        version === 4
          ? v4Schema
          : v4Schema
              .replace("PRAGMA user_version = 4;", "PRAGMA user_version = 5;")
              .replace(
                "'model_config', 'interrupted'",
                "'model_config', 'model_output_truncated', 'interrupted'",
              ),
      );
      legacy.exec(`
        INSERT INTO threads VALUES ('default', '旧组', '${at}');
        INSERT INTO bots VALUES ('briefing-analyst', '简报整理', '简报整理', 'blue', '', '${at}', NULL);
        INSERT INTO bots VALUES ('chief-of-staff', '统筹', '统筹', 'teal', '', '${at}', NULL);
        INSERT INTO thread_bots VALUES ('default', 'briefing-analyst', 0);
        INSERT INTO messages VALUES ('default', 'm1', 1, '"@简报整理 旧请求"', '${at}', NULL, NULL);
        INSERT INTO runs (rowid, thread_id, id, submission_id, input_message_id, retry_run_id,
          status, started_at, ended_at, failure_code) VALUES
          (3, 'default', 'old-multiple', '"s0"', 'm1', NULL, 'failed', '${at}', '${at}', 'model_error'),
          (7, 'default', 'r1', '"s1"', 'm1', NULL, 'failed', '${at}', '${at}', 'timeout'),
          (21, 'default', 'r2', '"s2"', 'm1', 'r1', 'completed', '${at}', '${at}', NULL);
        INSERT INTO run_bots VALUES ('default', 'r1', 0, 'briefing-analyst'), ('default', 'r2', 0, 'briefing-analyst'),
          ('default', 'old-multiple', 0, 'briefing-analyst'), ('default', 'old-multiple', 1, 'chief-of-staff');
        INSERT INTO messages VALUES ('default', 'm2', 2, '"旧回复"', '${at}', 'briefing-analyst', 'r2');
        INSERT INTO pages VALUES ('p', 'default', 1, '${at}', 'r2');
        INSERT INTO page_blocks VALUES ('p', 'b', 0, '"旧正文"');
      `);
      const run = {
        id: "r2",
        inputMessageId: "m1",
        botIds: ["briefing-analyst"],
        status: "completed",
        startedAt: at,
        endedAt: at,
      };
      const page = {
        id: "p",
        threadId: "default",
        version: 1,
        updatedAt: at,
        blocks: [{ id: "b", text: "旧正文" }],
      };
      legacy
        .prepare("INSERT INTO thread_events VALUES ('default', 12, 'run.completed', ?)")
        .run(JSON.stringify({ run, page }));
      assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, version);
      const storeTruncation = () =>
        legacy.exec("UPDATE runs SET failure_code='model_output_truncated' WHERE id='r1'");
      if (version === 4) assert.throws(storeTruncation, /CHECK constraint failed/);
      else storeTruncation();
      history = contents(legacy);
    } finally {
      legacy.close();
    }

    await api.startRelay(
      await createRelay({
        mockScript: () => [
          fauxAssistantMessage(
            fauxToolCall("write_page", {
              change: {
                operation: "replace_block",
                expectedVersion: 1,
                blockId: "b",
                text: "legacy-v4-write",
              },
            }),
          ),
          fauxAssistantMessage("done"),
        ],
      }),
    );
    const migrated = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 12);
      const migratedRuns = migrated
        .prepare(
          "SELECT rowid, id, handoff_chain_id AS handoffChainId, hop FROM runs ORDER BY rowid",
        )
        .all();
      assert.deepEqual(
        migratedRuns.map((row) => ({ ...row })),
        [
          { rowid: 3, id: "old-multiple", handoffChainId: "old-multiple", hop: 0 },
          { rowid: 7, id: "r1", handoffChainId: "r1", hop: 0 },
          { rowid: 21, id: "r2", handoffChainId: "r2", hop: 0 },
        ],
      );
      const after = contents(migrated);
      for (const table of ["thread_bots", "messages", "run_bots", "page_blocks", "thread_events"]) {
        assert.deepEqual(after[table].rows, history[table].rows, `${table} rows survive migration`);
      }
      assert.deepEqual(
        after.threads.rows.map(
          ({
            session_kind: _sk,
            topic_id: _tid,
            parent_thread_id: _pt,
            worker_state: _ws,
            last_receipt_json: _lr,
            updated_at: _ua,
            ...row
          }) => row,
        ),
        history.threads.rows.map((row) => ({ ...row })),
        "threads rows survive v11 migration",
      );
      assert.deepEqual(
        after.pages.rows.map(
          ({ topic_id: _tid, last_changed_block_ids: _lcbi, last_change_summary: _lcs, ...row }) =>
            row,
        ),
        history.pages.rows.map((row) => ({ ...row })),
        "pages rows survive v12 migration",
      );
      assert.deepEqual(
        after.bots.rows.map(({ role_summary: _, allowed_tools: _tools, ...row }) => row),
        history.bots.rows.map((row) => ({ ...row })),
        "bots rows survive migration",
      );
      assert(
        after.bots.rows.every((row) => row.role_summary === ""),
        "migrated bots default role_summary to empty string",
      );
      const migratedToolsByBot = Object.fromEntries(
        after.bots.rows.map((row) => [row.id, JSON.parse(String(row.allowed_tools))]),
      );
      assert.deepEqual(
        migratedToolsByBot,
        {
          "briefing-analyst": ["write_page", "write_memory"],
          "chief-of-staff": ["write_memory"],
        },
        "migrated bots backfill preset allowed_tools accurately",
      );
      assert.deepEqual(
        after.runs.rows.map(
          ({ handoff_chain_id: _, hop: _hop, handoff_note: _note, ...row }) => row,
        ),
        history.runs.rows.map((row) => ({ ...row })),
        "Run records and rowids survive",
      );
      assert.equal(after.thread_events.rows[0].seq, 12, "event high-water mark survives");
      assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      migrated.close();
    }
    const before = await api.snapshot();
    assert.equal(before.latestRun.id, "r2");
    assert.equal(before.eventCursor, 12);
    await expectT2Json(
      await api.submit({ submissionId: "legacy-multi-retry", retryRunId: "old-multiple" }),
      409,
      "legacy_run_requires_resubmit",
    );
    assert.deepEqual(await api.snapshot(), before);
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "legacy-v4-tool-write", text: "@简报整理 更新 Page" }),
      202,
    );
    const { terminal } = await finishT2Run(api, before.eventCursor, run.id);
    assert.equal(terminal.run.status, "completed");
    assert.deepEqual(
      terminal.page.blocks.map(({ text }) => text),
      ["legacy-v4-write"],
    );
    const check = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      assert.equal(
        check.prepare("SELECT event_name FROM thread_events WHERE thread_id = ?").get("default")
          .event_name,
        "run.completed",
        "tool progress is never persisted to the legacy event envelope",
      );
    } finally {
      check.close();
    }

    // Inject only the relay outcome. The service persists and streams it normally.
    await api.stop();
    await api.start(async () => "model_output_truncated");
    const { eventCursor } = await api.snapshot();
    const retry = await expectT2Json(
      await api.submit({ submissionId: "truncated-retry", retryRunId: "r1" }),
      202,
    );
    const failed = await finishT2Run(api, eventCursor, retry.run.id, "run.failed");
    assert.equal(failed.terminal.reason, "model_output_truncated");
    await api.stop();
    await api.start(async () => {});
    assert.deepEqual(
      (await api.snapshot()).latestRun,
      failed.terminal,
      "new failure survives restart",
    );
  });
  console.log(
    `Schema v${version}→v7: populated Run history, Page, event high-water and foreign keys verified`,
  );
}

export default async function verifyToolProgressLegacySchema() {
  for (const version of [4, 5]) await verifyLegacyVersion(version);
  const { PERSISTED_SSE_EVENT_NAMES } = await import("../../../dist/state/db.js");
  assert.deepEqual(PERSISTED_SSE_EVENT_NAMES, persistedV4Events);
}
