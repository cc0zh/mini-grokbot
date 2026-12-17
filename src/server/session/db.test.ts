import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import "../workspace/checkpoints.js";
import { SessionStore } from "./session-store.js";
import { decodeText, encodeText, hasLoneSurrogateOrNul } from "./sql-primitives.js";
import { EXPECTED_SCHEMA_TABLES, openDatabase, SCHEMA_VERSION } from "./sqlite-executor.js";

const fileSha256 = (filePath: string): string =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");

describe("SQLite Schema v1 invariants, version gate & encoded text round-trip", () => {
  it("opens fresh file DB in WAL mode at SCHEMA_VERSION=1 and rejects all incompatible user_version / stale v1 databases with 0-byte file mutation", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-schema-v1-"));
    try {
      const freshPath = path.join(tmpDir, "fresh.sqlite");
      const freshDb = openDatabase(freshPath);
      freshDb.close();

      const checkFresh = new DatabaseSync(freshPath, { readOnly: true });
      try {
        expect(Number(checkFresh.prepare("PRAGMA user_version").get()?.user_version)).toBe(
          SCHEMA_VERSION,
        );
        expect(SCHEMA_VERSION).toBe(1);
        expect(
          String(checkFresh.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase(),
        ).toBe("wal");
        expect(checkFresh.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      } finally {
        checkFresh.close();
      }

      for (const version of [0, 2, 3, 10, 12, 20, 21]) {
        const dbPath = path.join(tmpDir, `incompatible-v${version}.sqlite`);
        const fixture = new DatabaseSync(dbPath);
        try {
          fixture.exec(`
            CREATE TABLE external_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
            INSERT INTO external_notes (text) VALUES ('记录 📌');
            PRAGMA user_version = ${version};
          `);
          expect(Number(fixture.prepare("PRAGMA user_version").get()?.user_version)).toBe(version);
        } finally {
          fixture.close();
        }
        const before = fileSha256(dbPath);
        expect(() => {
          const leaked = openDatabase(dbPath);
          leaked.close();
        }).toThrow(
          new RegExp(`数据库版本 ${version} 不兼容（需要 ${SCHEMA_VERSION}）.*删除数据库文件`),
        );
        expect(fileSha256(dbPath)).toBe(before);
        const verifyUnchanged = new DatabaseSync(dbPath, { readOnly: true });
        try {
          expect(Number(verifyUnchanged.prepare("PRAGMA user_version").get()?.user_version)).toBe(
            version,
          );
        } finally {
          verifyUnchanged.close();
        }
      }

      const staleV1Path = path.join(tmpDir, "stale-v1-missing-snapshots.sqlite");
      const staleFixture = new DatabaseSync(staleV1Path);
      try {
        staleFixture.exec(`
          CREATE TABLE session_mailbox (id INTEGER PRIMARY KEY) STRICT;
          CREATE TABLE snapshots (id TEXT PRIMARY KEY) STRICT;
          PRAGMA user_version = 1;
        `);
      } finally {
        staleFixture.close();
      }
      const staleBefore = fileSha256(staleV1Path);
      expect(() => {
        const leaked = openDatabase(staleV1Path);
        leaked.close();
      }).toThrow(/数据库版本 1 不兼容（需要 1）.*删除数据库文件/);
      expect(fileSha256(staleV1Path)).toBe(staleBefore);

      const fullWrongVerPath = path.join(tmpDir, "full-schema-v2.sqlite");
      openDatabase(fullWrongVerPath).close();
      const rawVerDb = new DatabaseSync(fullWrongVerPath);
      try {
        rawVerDb.exec("PRAGMA user_version = 2; PRAGMA journal_mode = DELETE;");
      } finally {
        rawVerDb.close();
      }
      const fullVerBefore = fileSha256(fullWrongVerPath);
      expect(() => {
        const leaked = openDatabase(fullWrongVerPath);
        leaked.close();
      }).toThrow(/数据库版本 2 不兼容（需要 1）.*删除数据库文件/);
      expect(fileSha256(fullWrongVerPath)).toBe(fullVerBefore);

      const staleColsPath = path.join(tmpDir, "stale-cols.sqlite");
      openDatabase(staleColsPath).close();
      const rawColsDb = new DatabaseSync(staleColsPath);
      try {
        rawColsDb.exec("PRAGMA foreign_keys = OFF;");
        rawColsDb.exec("DROP INDEX IF EXISTS topics_by_updated_at;");
        rawColsDb.exec("ALTER TABLE topics DROP COLUMN updated_at;");
        rawColsDb.exec("PRAGMA journal_mode = DELETE;");
      } finally {
        rawColsDb.close();
      }
      const colsBefore = fileSha256(staleColsPath);
      expect(() => {
        const leaked = openDatabase(staleColsPath);
        leaked.close();
      }).toThrow(/数据库版本 1 不兼容（需要 1）.*删除数据库文件/);
      expect(fileSha256(staleColsPath)).toBe(colsBefore);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces STRICT tables, FTS5, retired table absence, unique secretary index, CHECK constraints, foreign keys, and idempotent reopen", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-schema-inv-"));
    try {
      const invPath = path.join(tmpDir, "schema-v1-invariants.sqlite");
      openDatabase(invPath).close();

      const invDb = new DatabaseSync(invPath);
      try {
        expect(Number(invDb.prepare("PRAGMA user_version").get()?.user_version)).toBe(
          SCHEMA_VERSION,
        );
        expect(String(invDb.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase()).toBe(
          "wal",
        );

        const rows = invDb
          .prepare(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'memory_items_fts*' ORDER BY name",
          )
          .all() as Array<{ name: string; sql: string }>;
        expect(rows.length).toBeGreaterThanOrEqual(10);
        expect(rows.length).toBe(EXPECTED_SCHEMA_TABLES.strictTables.size);
        for (const row of rows) {
          expect(row.sql, `table ${row.name} must be STRICT`).toMatch(/\)\s*STRICT\b/i);
          const cols = invDb.prepare(`PRAGMA table_info(${row.name})`).all();
          expect(cols.length).toBeGreaterThan(0);
        }
        expect(rows.map((r) => r.name)).toEqual(
          [...EXPECTED_SCHEMA_TABLES.strictTables.keys()].sort(),
        );
        for (const [tableName, expectedCols] of EXPECTED_SCHEMA_TABLES.strictTables) {
          const liveCols = invDb
            .prepare("SELECT name FROM pragma_table_info(?)")
            .all(tableName)
            .map((r) => String(r.name));
          expect(liveCols).toEqual([...expectedCols]);
        }

        const expectedStrictTables = [
          "topics",
          "threads",
          "runs",
          "messages",
          "session_mailbox",
          "worker_ask_relays",
          "attention_items",
          "checkpoints",
          "rewind_journal",
          "tool_receipts",
        ];
        for (const table of expectedStrictTables) {
          const info = invDb
            .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
            .get(table) as { sql?: string } | undefined;
          expect(info?.sql).toContain("STRICT");
        }

        for (const absentTable of [
          "bots",
          "runtime_queue",
          "thread_bots",
          "thread_events",
          "bot_memories",
          "pages",
        ]) {
          expect(
            invDb
              .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
              .get(absentTable),
          ).toBeUndefined();
        }

        const threadCols = invDb
          .prepare("PRAGMA table_info(threads)")
          .all()
          .map((r) => String(r.name));
        for (const col of ["run_epoch", "depth", "active_snapshot_id", "allowed_packs_json"]) {
          expect(threadCols).toContain(col);
        }
        expect(threadCols).not.toContain("takeover_baseline_msg_id");

        const runCols = invDb
          .prepare("PRAGMA table_info(runs)")
          .all()
          .map((r) => String(r.name));
        for (const col of ["owner_kind", "active_exec_count", "last_heartbeat_at"]) {
          expect(runCols).toContain(col);
        }
        expect(runCols).not.toContain("handoff_chain_id");
        expect(runCols).not.toContain("active_bot_id");

        const msgCols = invDb
          .prepare("PRAGMA table_info(messages)")
          .all()
          .map((r) => String(r.name));
        expect(msgCols).toContain("role");
        expect(msgCols).not.toContain("bot_id");

        const relayCols = invDb
          .prepare("PRAGMA table_info(worker_ask_relays)")
          .all()
          .map((r) => String(r.name));
        expect(relayCols).toContain("recommended_index");

        for (const idx of ["one_secretary_session", "checkpoints_by_topic_created"]) {
          expect(
            invDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(idx),
            `missing index ${idx}`,
          ).toBeTruthy();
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
        expect(() =>
          invDb
            .prepare(
              `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
               VALUES ('sec-2', '第二秘书', 'secretary', NULL, NULL, NULL, NULL, ?, ?)`,
            )
            .run(ts, ts),
        ).toThrow(/UNIQUE constraint failed/);

        expect(() =>
          invDb
            .prepare(
              `INSERT INTO attention_items (id, type, status, topic_id, payload_json, created_at, updated_at, resolved_at)
               VALUES ('bad-attn', 'INVALID_TYPE', 'open', 't1', '{}', ?, ?, NULL)`,
            )
            .run(ts, ts),
        ).toThrow(/CHECK constraint failed/);

        expect(() =>
          invDb
            .prepare(
              `INSERT INTO session_mailbox (target_thread_id, signal_kind, dedup_key, text, payload_json, created_at, updated_at)
               VALUES ('sec-1', 'invalid_signal', 'k1', '""', '{}', ?, ?)`,
            )
            .run(ts, ts),
        ).toThrow(/CHECK constraint failed/);

        expect(() =>
          invDb.prepare("UPDATE threads SET run_epoch = -1 WHERE id = 'sec-1'").run(),
        ).toThrow(/CHECK constraint failed/);
        expect(
          Number(invDb.prepare("SELECT depth FROM threads WHERE id = 'sec-1'").get()?.depth),
        ).toBe(1);
        invDb.prepare("UPDATE threads SET depth = 0 WHERE id = 'sec-1'").run();
        invDb.prepare("UPDATE threads SET depth = 2 WHERE id = 'sec-1'").run();
        invDb.prepare("UPDATE threads SET depth = 0 WHERE id = 'sec-1'").run();
        expect(() =>
          invDb.prepare("UPDATE threads SET depth = -1 WHERE id = 'sec-1'").run(),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          invDb.prepare("UPDATE threads SET depth = 3 WHERE id = 'sec-1'").run(),
        ).toThrow(/CHECK constraint failed/);
        invDb
          .prepare(`UPDATE threads SET allowed_packs_json = '["project_fs"]' WHERE id = 'sec-1'`)
          .run();
        expect(() =>
          invDb.prepare("UPDATE threads SET allowed_packs_json = '{}' WHERE id = 'sec-1'").run(),
        ).toThrow(/CHECK constraint failed/);
        invDb.prepare("UPDATE threads SET allowed_packs_json = NULL WHERE id = 'sec-1'").run();

        expect(invDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(invDb.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      } finally {
        invDb.close();
      }

      const reopened = openDatabase(invPath);
      try {
        expect(Number(reopened.prepare("PRAGMA user_version").get()?.user_version)).toBe(
          SCHEMA_VERSION,
        );
        expect(reopened.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(reopened.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("round-trips NUL, lone UTF-16 surrogates, astral emoji, and SQL metacharacters via encodeText/SessionStore while enforcing CHECK(char(0)) on raw columns", () => {
    const db = openDatabase(":memory:");
    try {
      const store = new SessionStore(db);
      store.ensureSecretarySession();

      const trickyPayloads = [
        "plain ascii",
        "contains-nul:\u0000:after-nul",
        "lone-high:\ud800:lone-low:\udfff:end",
        "valid-surrogate-pair:😀:𠜎:中文",
        "quotes: 'single' \"double\" \\backslash\\ -- ; DROP TABLE topics;",
      ];

      expect(hasLoneSurrogateOrNul("normal 😀")).toBe(false);
      expect(hasLoneSurrogateOrNul("nul\u0000")).toBe(true);
      expect(hasLoneSurrogateOrNul("high\ud800")).toBe(true);
      expect(hasLoneSurrogateOrNul("low\udfff")).toBe(true);
      expect(decodeText(null)).toBe("");
      expect(decodeText(undefined)).toBe("");
      expect(decodeText("")).toBe("");

      for (const sample of trickyPayloads) {
        expect(decodeText(encodeText(sample))).toBe(sample);
      }

      expect(() =>
        store.createTopic({
          title: "bad\u0000title",
          capabilityPackIds: [],
          autoDispatch: false,
          memoryDoc: "",
          workspacePath: null,
        }),
      ).toThrow();

      const topic = store.createTopic({
        title: "SQLite Text RoundTrip Topic",
        capabilityPackIds: [],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: null,
      });
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "Worker 'quote' 😀",
      });

      const specialBody = trickyPayloads.join(" | ");
      const started = store.startRun({
        threadId: worker.id,
        submissionId: "sub-special-1",
        userText: specialBody,
        ownerKind: "human",
      });
      store.completeRun({
        threadId: worker.id,
        runId: started.runId,
        replyText: specialBody,
        thinkingText: "thinking:\u0000:\ud800",
      });

      const messages = store.listMessages(worker.id);
      expect(messages).toHaveLength(2);
      expect(messages[0]?.text).toBe(specialBody);
      expect(messages[1]?.text).toBe(specialBody);
      if (messages[1]?.author === "assistant") {
        expect(messages[1].thinkingText).toBe("thinking:\u0000:\ud800");
      }

      store.mailbox.enqueueHumanTurn({
        threadId: worker.id,
        submissionId: "sub-queued-special",
        text: specialBody,
        message: {
          author: "user",
          senderKind: "user",
          id: "msg-queued-special",
          text: specialBody,
          createdAt: new Date().toISOString(),
        },
      });
      const shifted = store.mailbox.shiftHumanTurn(worker.id);
      expect(shifted?.text).toBe(specialBody);
    } finally {
      db.close();
    }
  });
});
