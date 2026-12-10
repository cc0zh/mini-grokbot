import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createService } from "../../../dist/transport/service.js";
import { startChild, stopChild, TEST_LIVE_ENV } from "../server-process.mjs";

const root = new URL("../../../", import.meta.url);
const TOKEN = "schema-version-fixture-credential";

const sha256 = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

async function runLegacyExitChild(dbPath) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(systemroot|windir|path|tmp|temp|tmpdir)$/i.test(key),
    ),
  );
  const child = spawn(process.execPath, ["dist/transport/server.js"], {
    cwd: fileURLToPath(root),
    env: {
      ...inherited,
      ...TEST_LIVE_ENV,
      PORT: "0",
      DB_PATH: dbPath,
      ACCESS_TOKEN: TOKEN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = once(child, "close");
  let timer;
  try {
    const [code, signal] = await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("service did not exit within 15 s")), 15_000);
      }),
    ]);
    return { code, signal, stdout, stderr };
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw new Error(`${error.message}; stdout: ${stdout}; stderr: ${stderr}`);
  } finally {
    clearTimeout(timer);
  }
}

export default async function verifySchemaVersion() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-schema-"));
  try {
    const fresh = join(dir, "fresh.sqlite");
    const started = await startChild(fresh, TOKEN, TEST_LIVE_ENV);
    assert(started.origin.startsWith("http://127.0.0.1:"), "fresh database reaches ready");
    assert(started.stdout().includes("Mini-Grokbot ready"), "fresh server printed ready banner");
    await stopChild(started.child);
    let schemaVersion = 0;
    const check = new DatabaseSync(fresh, { readOnly: true });
    try {
      schemaVersion = Number(check.prepare("PRAGMA user_version").get().user_version);
      assert.equal(schemaVersion, 20);
      assert.equal(
        String(check.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );
      assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      check.close();
    }

    for (const version of [0, 1, 2, 3, 10, 12, 21]) {
      const dbPath = join(dir, `legacy-v${version}.sqlite`);
      const fixture = new DatabaseSync(dbPath);
      try {
        fixture.exec(`
          CREATE TABLE legacy_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
          INSERT INTO legacy_notes (text) VALUES ('旧版记录 📌');
          PRAGMA user_version = ${version};
        `);
        assert.equal(fixture.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        fixture.close();
      }
      const before = await sha256(dbPath);
      const result = await runLegacyExitChild(dbPath);
      const after = await sha256(dbPath);
      assert.equal(result.signal, null, `service exits by itself, not by signal: ${result.stderr}`);
      assert.notEqual(result.code, 0, "incompatible DB version must exit nonzero");
      assert.equal(result.stdout, "", "service must not report listening");
      assert(
        result.stderr.includes("删除数据库文件"),
        `stderr names the remedy (删除数据库文件); got: ${result.stderr}`,
      );
      assert.match(
        result.stderr,
        new RegExp(`数据库版本 ${version} 不兼容（需要 ${schemaVersion}）`),
      );
      assert.equal(after, before, "DB file bytes unchanged");
      const legacyCheck = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(legacyCheck.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        legacyCheck.close();
      }
      console.log(
        `schema-version v${version}: exit ${result.code}; stderr has 删除数据库文件; unchanged sha256 ${before.slice(0, 12)}/${after.slice(0, 12)}`,
      );
    }

    // Schema v20 invariants: STRICT tables, threads.run_epoch, FTS5, no retired tables, unique secretary index, CHECK constraints, FKs, idempotent reopen
    const v20Path = join(dir, "v20-invariants.sqlite");
    createService({ dbPath: v20Path, accessToken: TOKEN, env: TEST_LIVE_ENV }).close();
    const v19Db = new DatabaseSync(v20Path);
    try {
      assert.equal(v19Db.prepare("PRAGMA user_version").get().user_version, schemaVersion);
      const freshThreadCols = v19Db
        .prepare("PRAGMA table_info(threads)")
        .all()
        .map((r) => String(r.name));
      assert(
        freshThreadCols.includes("run_epoch"),
        "fresh v20 DB threads table must include run_epoch column",
      );
      assert.equal(
        String(v19Db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );

      const expectedStrictTables = [
        "topics",
        "threads",
        "bots",
        "messages",
        "runs",
        "attention_items",
        "schedules",
        "checkpoints",
        "memory_items",
        "runtime_queue",
      ];
      for (const table of expectedStrictTables) {
        const info = v19Db
          .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(table);
        assert(info?.sql, `missing v19 table ${table}`);
        assert(info.sql.includes("STRICT"), `v19 table ${table} must be STRICT`);
      }
      assert(
        v19Db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_items_fts'")
          .get(),
        "missing memory_items_fts virtual table",
      );
      for (const retiredTable of [
        "thread_bots",
        "thread_events",
        "bot_memories",
        "pages",
        "page_blocks",
        "page_block_revisions",
        "page_block_suggestions",
        "page_checkstates",
        "page_annotations",
      ]) {
        const gone = v19Db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(retiredTable);
        assert.equal(gone, undefined, `retired table ${retiredTable} must not exist in v19`);
      }

      const ts = "2026-01-01T00:00:00.000Z";
      v19Db
        .prepare("INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run("t1", '"主题一"', ts, ts);
      v19Db
        .prepare(
          `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
           VALUES ('sec-1', '主秘书', 'secretary', NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(ts, ts);
      assert.throws(
        () =>
          v19Db
            .prepare(
              `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
               VALUES ('sec-2', '第二秘书', 'secretary', NULL, NULL, NULL, NULL, ?, ?)`,
            )
            .run(ts, ts),
        /UNIQUE constraint failed/,
        "only one global secretary session allowed",
      );
      assert.throws(
        () =>
          v19Db
            .prepare(
              `INSERT INTO attention_items (id, type, status, topic_id, payload_json, created_at, updated_at, resolved_at)
               VALUES ('bad-attn', 'INVALID_TYPE', 'open', 't1', '{}', ?, ?, NULL)`,
            )
            .run(ts, ts),
        /CHECK constraint failed/,
        "attention_items must reject invalid type",
      );
      assert(
        v19Db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'one_secretary_session'",
          )
          .get(),
        "missing one_secretary_session unique index",
      );
      assert.deepEqual(v19Db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      v19Db.close();
    }

    createService({ dbPath: v20Path, accessToken: TOKEN, env: TEST_LIVE_ENV }).close();
    const reopened = new DatabaseSync(v20Path, { readOnly: true });
    try {
      assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, schemaVersion);
      assert.deepEqual(reopened.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      reopened.close();
    }

    // Verify v19 -> v20 migration adds threads.run_epoch cleanly
    const migratePath = join(dir, "v19-to-v20.sqlite");
    const legacyV19 = new DatabaseSync(migratePath);
    try {
      legacyV19.exec(`
        CREATE TABLE topics (
          id TEXT PRIMARY KEY NOT NULL,
          title TEXT NOT NULL,
          capability_pack_ids TEXT NOT NULL DEFAULT '[]',
          auto_dispatch INTEGER NOT NULL DEFAULT 0,
          memory_doc TEXT NOT NULL DEFAULT '',
          workspace_path TEXT,
          stages_json TEXT NOT NULL DEFAULT '[]',
          focus_expires_at_ms INTEGER,
          archived_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          session_kind TEXT NOT NULL DEFAULT 'worker',
          topic_id TEXT REFERENCES topics(id),
          parent_thread_id TEXT REFERENCES threads(id),
          worker_state TEXT,
          last_receipt_json TEXT,
          handoff_summary TEXT,
          handoff_boundary_msg_id TEXT,
          meta_json TEXT NOT NULL DEFAULT '{}',
          last_heartbeat_at TEXT,
          undelivered_completion INTEGER NOT NULL DEFAULT 0,
          takeover_baseline_msg_id TEXT,
          auto_retry_count INTEGER NOT NULL DEFAULT 0,
          archived_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO topics (id, title, created_at, updated_at)
        VALUES ('t-mig', '"迁移测试"', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        INSERT INTO threads (id, name, session_kind, topic_id, worker_state, created_at, updated_at)
        VALUES ('w-mig', 'Worker', 'worker', 't-mig', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        PRAGMA user_version = 19;
      `);
    } finally {
      legacyV19.close();
    }
    createService({ dbPath: migratePath, accessToken: TOKEN, env: TEST_LIVE_ENV }).close();
    const migratedDb = new DatabaseSync(migratePath, { readOnly: true });
    try {
      assert.equal(migratedDb.prepare("PRAGMA user_version").get().user_version, schemaVersion);
      const migratedCols = migratedDb
        .prepare("PRAGMA table_info(threads)")
        .all()
        .map((r) => String(r.name));
      assert(
        migratedCols.includes("run_epoch"),
        "v19 -> v20 migration must add threads.run_epoch column",
      );
      const migratedRow = migratedDb
        .prepare("SELECT run_epoch FROM threads WHERE id = 'w-mig'")
        .get();
      assert.equal(Number(migratedRow?.run_epoch), 0);
      assert.deepEqual(migratedDb.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(migratedDb.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      migratedDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
