import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openDatabase, SCHEMA_VERSION } from "../../../dist/state/db.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const root = new URL("../../../", import.meta.url);

const harness = `
import { serve } from ${JSON.stringify(import.meta.resolve("@hono/node-server"))};
import { createService } from ${JSON.stringify(new URL("dist/transport/service.js", root).href)};
const service = createService({
  dbPath: process.env.CASE_DB_PATH,
  accessToken: process.env.CASE_ACCESS_TOKEN,
});
const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => {
  process.stdout.write(JSON.stringify({ port: info.port }) + "\\n");
  // Unexpectedly reaching readiness is a successful exit, which the case must reject.
  server.close(() => service.close());
});
`;

const sha256 = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

async function runChild(dbPath) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", harness], {
    cwd: fileURLToPath(root),
    env: {
      ...process.env,
      ...TEST_LIVE_ENV,
      CASE_DB_PATH: dbPath,
      CASE_ACCESS_TOKEN: "schema-version-fixture-credential",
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
      const result = await runChild(dbPath);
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
        new RegExp(`数据库版本 ${version} 不兼容（需要 ${SCHEMA_VERSION}）`),
      );
      assert.equal(after, before, "DB file bytes unchanged");
      const check = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(check.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        check.close();
      }
      console.log(
        `schema-version v${version}: exit ${result.code}; stderr has 删除数据库文件; unchanged sha256 ${before.slice(0, 12)}/${after.slice(0, 12)}`,
      );
    }
    const fresh = join(dir, "fresh.sqlite");
    const started = await runChild(fresh);
    assert.equal(started.code, 0, started.stderr);
    assert(JSON.parse(started.stdout).port > 0, "fresh database reaches ready");
    const check = new DatabaseSync(fresh, { readOnly: true });
    try {
      assert.equal(check.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      assert.equal(
        String(check.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );
    } finally {
      check.close();
    }
    const opened = openDatabase(fresh);
    try {
      assert.equal(Number(opened.prepare("PRAGMA busy_timeout").get().timeout), 5000);
    } finally {
      opened.close();
    }

    // Schema v20 invariants: STRICT tables, threads.run_epoch, FTS5, no retired tables, unique secretary index, CHECK constraints, FKs, idempotent reopen
    const v20Path = join(dir, "v20-invariants.sqlite");
    const v19Db = openDatabase(v20Path);
    try {
      assert.equal(SCHEMA_VERSION, 20);
      assert.equal(v19Db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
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
      assert.equal(Number(v19Db.prepare("PRAGMA busy_timeout").get().timeout), 5000);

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
      assert.deepEqual(v19Db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      v19Db.close();
    }

    const reopened = openDatabase(v20Path);
    try {
      assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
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
    const migratedDb = openDatabase(migratePath);
    try {
      assert.equal(migratedDb.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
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
    } finally {
      migratedDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
