import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import "./schedule-store.js";
import { EXPECTED_SCHEMA_TABLES, openDatabase, SCHEMA_VERSION } from "./db.js";
import { DeskStore } from "./desk-store.js";
import { decodeText, encodeText, hasLoneSurrogateOrNul } from "./sql-primitives.js";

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
      expect(() => openDatabase(staleV1Path)).toThrow(
        /数据库版本 1 不兼容（需要 1）.*删除数据库文件/,
      );
      expect(fileSha256(staleV1Path)).toBe(staleBefore);

      const staleColsPath = path.join(tmpDir, "stale-cols.sqlite");
      const rawColsDb = new DatabaseSync(staleColsPath);
      try {
        rawColsDb.exec(
          "CREATE TABLE topics (id TEXT PRIMARY KEY NOT NULL, stages_json TEXT) STRICT;",
        );
        rawColsDb.exec("PRAGMA user_version = 1;");
      } finally {
        rawColsDb.close();
      }
      const colsBefore = fileSha256(staleColsPath);
      expect(() => openDatabase(staleColsPath)).toThrow(/删除数据库文件/);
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
        expect(rows.length).toBeGreaterThanOrEqual(15);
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
          "schedules",
          "checkpoints",
          "rewind_journal",
          "snapshots",
          "workflow_runs",
          "memory_items",
          "memory_tombstones",
          "memory_funnel_stats",
          "memory_compaction_watermarks",
          "memory_compaction_batches",
          "tool_receipts",
        ];
        for (const table of expectedStrictTables) {
          const info = invDb
            .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
            .get(table) as { sql?: string } | undefined;
          expect(info?.sql).toContain("STRICT");
        }

        expect(
          invDb
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_items_fts'",
            )
            .get(),
        ).toBeTruthy();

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

        const memoryCols = invDb
          .prepare("PRAGMA table_info(memory_items)")
          .all()
          .map((r) => String(r.name));
        for (const col of ["snapshot_id", "supersedes_target_id"]) {
          expect(memoryCols).toContain(col);
        }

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

        for (const idx of [
          "one_secretary_session",
          "snapshots_by_topic_status",
          "snapshots_by_parent",
          "snapshots_by_workflow_run",
          "workflow_runs_by_topic_created",
          "memory_items_by_scope_topic_status",
        ]) {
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

        invDb
          .prepare(
            `INSERT INTO snapshots (id, topic_id, sandbox_mode, status, created_at, updated_at)
             VALUES ('snap-1', 't1', 'cow_isolated', 'active', ?, ?)`,
          )
          .run(ts, ts);
        expect(() =>
          invDb
            .prepare(
              `INSERT INTO snapshots (id, topic_id, sandbox_mode, status, created_at, updated_at)
               VALUES ('snap-bad-mode', 't1', 'invalid_mode', 'active', ?, ?)`,
            )
            .run(ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          invDb
            .prepare(
              `INSERT INTO snapshots (id, topic_id, sandbox_mode, status, created_at, updated_at)
               VALUES ('snap-bad-status', 't1', 'readonly_shared', 'invalid_status', ?, ?)`,
            )
            .run(ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          invDb
            .prepare(
              `INSERT INTO snapshots (id, topic_id, parent_snapshot_id, sandbox_mode, status, created_at, updated_at)
               VALUES ('snap-self', 't1', 'snap-self', 'cow_isolated', 'active', ?, ?)`,
            )
            .run(ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          invDb.prepare("UPDATE snapshots SET base_manifest_json = '[]' WHERE id = 'snap-1'").run(),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          invDb.prepare("UPDATE snapshots SET write_set_json = '{}' WHERE id = 'snap-1'").run(),
        ).toThrow(/CHECK constraint failed/);

        const validBlueprintJson = JSON.stringify({
          title: "赛马验证",
          entryNodeId: "n1",
          nodes: [{ kind: "task", nodeId: "n1", title: "测试节点", promptTemplate: "verify" }],
          edges: [],
        });
        invDb
          .prepare(
            `INSERT INTO workflow_runs (
               id, topic_id, root_snapshot_id, title, blueprint_json, status, created_at, updated_at
             ) VALUES ('wf-1', 't1', 'snap-1', '"赛马验证"', ?, 'running', ?, ?)`,
          )
          .run(validBlueprintJson, ts, ts);
        expect(() =>
          invDb
            .prepare(
              `INSERT INTO workflow_runs (
                 id, topic_id, root_snapshot_id, title, blueprint_json, status, created_at, updated_at
               ) VALUES ('wf-bad-status', 't1', 'snap-1', '"非法态"', '{}', 'invalid_status', ?, ?)`,
            )
            .run(ts, ts),
        ).toThrow(/CHECK constraint failed/);
        for (const col of [
          "blueprint_json",
          "node_states_json",
          "slot_threads_json",
          "edge_bounces_json",
        ]) {
          expect(() =>
            invDb.prepare(`UPDATE workflow_runs SET ${col} = '[]' WHERE id = 'wf-1'`).run(),
          ).toThrow(/CHECK constraint failed/);
        }

        const insertMem = invDb.prepare(
          `INSERT INTO memory_items (
             id, scope, topic_id, kind, summary, detail, keywords, dirty_reason,
             appearances, hit_count, source, checkpoint_id,
             status, superseded_by, snapshot_id, supersedes_target_id, created_at, updated_at
           ) VALUES (?, 'topic', 't1', 'experience', '"摘要"', '"详情"', '""', ?, ?, ?, 'agent_inferred', ?, ?, ?, ?, ?, ?, ?)`,
        );
        insertMem.run("m-active", null, 0, 0, null, "active", null, null, null, ts, ts);
        insertMem.run(
          "m-soft-dirty",
          "file_modified",
          2,
          1,
          null,
          "active",
          null,
          null,
          null,
          ts,
          ts,
        );
        insertMem.run(
          "m-superseded-null",
          "file_missing",
          1,
          0,
          null,
          "superseded",
          null,
          null,
          null,
          ts,
          ts,
        );
        insertMem.run(
          "m-superseded-by",
          null,
          0,
          0,
          null,
          "superseded",
          "m-active",
          null,
          null,
          ts,
          ts,
        );

        expect(() =>
          insertMem.run("m-bad-staged", null, 0, 0, null, "staged", null, null, null, ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run("m-bad-dropped", null, 0, 0, null, "dropped", null, null, null, ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run(
            "m-bad-active-snap",
            null,
            0,
            0,
            null,
            "active",
            null,
            "snap-1",
            null,
            ts,
            ts,
          ),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run("m-bad-active-cp", null, 0, 0, "cp-1", "active", null, null, null, ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run(
            "m-bad-active-sup",
            null,
            0,
            0,
            null,
            "active",
            "m-active",
            null,
            null,
            ts,
            ts,
          ),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run("m-bad-target", null, 0, 0, null, "active", null, null, "m-active", ts, ts),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run(
            "m-bad-dirty",
            "bogus_reason",
            0,
            0,
            null,
            "active",
            null,
            null,
            null,
            ts,
            ts,
          ),
        ).toThrow(/CHECK constraint failed/);
        expect(() =>
          insertMem.run("m-bad-neg", null, -1, 0, null, "active", null, null, null, ts, ts),
        ).toThrow(/CHECK constraint failed/);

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

  it("round-trips NUL, lone UTF-16 surrogates, astral emoji, and SQL metacharacters via encodeText/DeskStore while enforcing CHECK(char(0)) on raw columns", () => {
    const db = openDatabase(":memory:");
    try {
      const store = new DeskStore(db);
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
