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

async function runIncompatibleExitChild(dbPath) {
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
      assert.equal(schemaVersion, 1, "Day-1 native schema version must be 1");
      assert.equal(
        String(check.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );
      assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      check.close();
    }

    // Non-empty user_version=0 and mismatched user_version values fail fast without mutating DB bytes
    for (const version of [0, 2, 3, 10, 12, 20, 21]) {
      const dbPath = join(dir, `incompatible-v${version}.sqlite`);
      const fixture = new DatabaseSync(dbPath);
      try {
        fixture.exec(`
          CREATE TABLE external_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
          INSERT INTO external_notes (text) VALUES ('记录 📌');
          PRAGMA user_version = ${version};
        `);
        assert.equal(fixture.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        fixture.close();
      }
      const before = await sha256(dbPath);
      const result = await runIncompatibleExitChild(dbPath);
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
      const verifyUnchanged = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(verifyUnchanged.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        verifyUnchanged.close();
      }
    }

    // Schema v1 invariants: 10 STRICT tables, session_mailbox, threads.run_epoch, FTS5, CHECK constraints, FKs, idempotent reopen
    const invPath = join(dir, "schema-v1-invariants.sqlite");
    createService({ dbPath: invPath, accessToken: TOKEN, env: TEST_LIVE_ENV }).close();
    const invDb = new DatabaseSync(invPath);
    try {
      assert.equal(invDb.prepare("PRAGMA user_version").get().user_version, schemaVersion);
      const threadCols = invDb
        .prepare("PRAGMA table_info(threads)")
        .all()
        .map((r) => String(r.name));
      assert(
        threadCols.includes("run_epoch"),
        "threads table must include run_epoch fencing column",
      );
      assert.equal(threadCols.includes("takeover_baseline_msg_id"), false);
      assert.equal(
        String(invDb.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );

      const expectedStrictTables = [
        "topics",
        "threads",
        "runs",
        "messages",
        "session_mailbox",
        "attention_items",
        "schedules",
        "checkpoints",
        "rewind_journal",
        "memory_items",
      ];
      const runCols = invDb
        .prepare("PRAGMA table_info(runs)")
        .all()
        .map((r) => String(r.name));
      for (const col of ["owner_kind", "active_exec_count", "last_heartbeat_at"]) {
        assert(runCols.includes(col), `runs table must include ${col} column`);
      }
      assert.equal(runCols.includes("handoff_chain_id"), false);
      assert.equal(runCols.includes("active_bot_id"), false);

      const msgCols = invDb
        .prepare("PRAGMA table_info(messages)")
        .all()
        .map((r) => String(r.name));
      assert(msgCols.includes("role"), "messages table must include role column");
      assert.equal(msgCols.includes("bot_id"), false);

      for (const table of expectedStrictTables) {
        const info = invDb
          .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(table);
        assert(info?.sql, `missing Schema v1 table ${table}`);
        assert(info.sql.includes("STRICT"), `table ${table} must be STRICT`);
      }
      assert(
        invDb
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_items_fts'")
          .get(),
        "missing memory_items_fts virtual table",
      );
      for (const absentTable of [
        "bots",
        "runtime_queue",
        "thread_bots",
        "thread_events",
        "bot_memories",
        "pages",
      ]) {
        const gone = invDb
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(absentTable);
        assert.equal(gone, undefined, `table ${absentTable} must not exist`);
      }

      const ts = "2026-01-01T00:00:00.000Z";
      invDb
        .prepare("INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run("t1", '"主题一"', ts, ts);
      invDb
        .prepare(
          `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
           VALUES ('sec-1', '主秘书', 'secretary', NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(ts, ts);
      assert.throws(
        () =>
          invDb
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
          invDb
            .prepare(
              `INSERT INTO attention_items (id, type, status, topic_id, payload_json, created_at, updated_at, resolved_at)
               VALUES ('bad-attn', 'INVALID_TYPE', 'open', 't1', '{}', ?, ?, NULL)`,
            )
            .run(ts, ts),
        /CHECK constraint failed/,
        "attention_items must reject invalid type",
      );
      assert.throws(
        () =>
          invDb
            .prepare(
              `INSERT INTO session_mailbox (target_thread_id, signal_kind, dedup_key, text, payload_json, created_at, updated_at)
               VALUES ('sec-1', 'invalid_signal', 'k1', '""', '{}', ?, ?)`,
            )
            .run(ts, ts),
        /CHECK constraint failed/,
        "session_mailbox must reject invalid signal_kind",
      );
      assert.throws(
        () => invDb.prepare("UPDATE threads SET run_epoch = -1 WHERE id = 'sec-1'").run(),
        /CHECK constraint failed/,
        "threads.run_epoch must reject negative epoch values",
      );
      assert(
        invDb
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'one_secretary_session'",
          )
          .get(),
        "missing one_secretary_session unique index",
      );
      assert.deepEqual(invDb.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(invDb.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      invDb.close();
    }

    createService({ dbPath: invPath, accessToken: TOKEN, env: TEST_LIVE_ENV }).close();
    const reopened = new DatabaseSync(invPath, { readOnly: true });
    try {
      assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, schemaVersion);
      assert.deepEqual(reopened.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(reopened.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
