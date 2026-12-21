import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { decodeText, encodeText, parsePositiveIntEnv, stmt } from "../infra/sql-primitives.js";
import { getSqliteExecutor, openDatabase } from "../infra/sqlite-executor.js";
import { getMemoryStore } from "../memory/memory.js";
import { getScheduleStore } from "../schedule/schedule-runner.js";
import { createSessionStore } from "../session/session-store.js";
import { WORKFLOW_PRESETS } from "../workflow/workflow-kernel.js";
import { getWorkflowStore } from "../workflow/workflow-store.js";
import { getSnapshotStore } from "../workspace/snapshots.js";

const fileSha256 = (filePath: string): string =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");

describe("SQLite Schema v1 invariants, version gate & encoded text round-trip", () => {
  it("opens fresh file DB in WAL mode at schema version 1 and rejects all incompatible user_version / stale v1 databases with 0-byte file mutation", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-schema-v1-"));
    try {
      const freshPath = path.join(tmpDir, "fresh.sqlite");
      const freshDb = openDatabase(freshPath);
      freshDb.close();

      const checkFresh = new DatabaseSync(freshPath, { readOnly: true });
      try {
        expect(Number(checkFresh.prepare("PRAGMA user_version").get()?.user_version)).toBe(1);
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
        }).toThrow(new RegExp(`数据库版本 ${version} 不兼容（需要 1）.*删除数据库文件`));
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

  it("migrates topic-only watermarks, batches, dead letters and inferred memories atomically on disk", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mgb-memory-upgrade-"));
    const dbPath = path.join(dir, "memory.sqlite");
    try {
      const old = openDatabase(dbPath);
      let topicId = "",
        memoryId = "";
      try {
        topicId = createSessionStore(old).createTopic({ title: "原项目" }).id;
        const memory = getMemoryStore(old);
        const created = memory.recordExperience({
          topicId,
          summary: "核对登记表日期的约定",
          detail: "按登记表日期核对交付版本。",
        });
        if (!created.ok) throw new Error(created.code);
        memoryId = created.item.id;
        old.exec(`ALTER TABLE memory_items DROP COLUMN category;
         ALTER TABLE memory_items DROP COLUMN basis;
         DROP TABLE memory_consolidation_state;
         DROP TABLE memory_compaction_watermarks;
         CREATE TABLE memory_compaction_watermarks(
           topic_id TEXT PRIMARY KEY NOT NULL REFERENCES topics(id),
           settled_seq INTEGER NOT NULL, compacted_seq INTEGER NOT NULL, unmerged_turns INTEGER NOT NULL,
           last_message_rowid INTEGER NOT NULL, compacted_message_rowid INTEGER NOT NULL,updated_at TEXT NOT NULL
         ) STRICT;`);
        for (const name of ["memory_compaction_batches", "memory_compaction_dead_letters"]) {
          const ddl = String(
            old.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(name)?.sql,
          );
          old.exec(
            `DROP TABLE ${name}; ${ddl.replace("topic_id TEXT REFERENCES", "topic_id TEXT NOT NULL REFERENCES")}`,
          );
        }
        const when = "2026-12-18T10:00:00.000Z";
        old
          .prepare("INSERT INTO memory_compaction_watermarks VALUES(?,8,6,2,16,12,?)")
          .run(topicId, when);
        old
          .prepare(
            "INSERT INTO memory_compaction_batches VALUES('before',?,4,6,8,12,?,'[]','committed',?,NULL)",
          )
          .run(topicId, JSON.stringify([memoryId]), when);
        old
          .prepare("INSERT INTO memory_compaction_dead_letters VALUES('stale',?,4,8,?,?,3,?)")
          .run(topicId, encodeText("解析失败"), "0".repeat(64), when);
        old.exec("PRAGMA journal_mode=DELETE;");
      } finally {
        old.close();
      }
      // A later incompatible table must roll back even the earlier ALTERs.
      const damaged = new DatabaseSync(dbPath);
      try {
        damaged.exec("ALTER TABLE topics ADD COLUMN unknown TEXT;");
      } finally {
        damaged.close();
      }
      const hash = fileSha256(dbPath);
      expect(() => openDatabase(dbPath).close()).toThrow(/不兼容/u);
      expect(fileSha256(dbPath)).toBe(hash);
      const repaired = new DatabaseSync(dbPath);
      try {
        repaired.exec("ALTER TABLE topics DROP COLUMN unknown;");
      } finally {
        repaired.close();
      }
      for (let pass = 0; pass < 2; pass++) {
        const db = openDatabase(dbPath);
        try {
          const memory = getMemoryStore(db);
          expect(memory.getWatermark(topicId)).toMatchObject({
            settledSeq: 8,
            compactedSeq: 6,
            unmergedTurns: 2,
            ledgerSeq: 0,
            compactedMessageRowid: 12,
          });
          expect(memory.getById(memoryId)).toMatchObject({
            summary: "核对登记表日期的约定",
            basis: "ai_inferred",
            category: "practice",
          });
          expect(
            db
              .prepare("SELECT created_ids_json FROM memory_compaction_batches WHERE id='before'")
              .get()?.created_ids_json,
          ).toBe(JSON.stringify([memoryId]));
          expect(
            decodeText(
              db
                .prepare(
                  "SELECT error_summary FROM memory_compaction_dead_letters WHERE id='stale'",
                )
                .get()?.error_summary,
            ),
          ).toBe("解析失败");
          memory.saveWatermark({ ...memory.getWatermark(null), ledgerSeq: 3 });
          expect(memory.getWatermark(null).ledgerSeq).toBe(3);
          expect(db.prepare("SELECT COUNT(*) n FROM memory_compaction_watermarks").get()?.n).toBe(
            2,
          );
          expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
          expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
        } finally {
          db.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces STRICT tables, FTS5, retired table absence, unique secretary index, CHECK constraints, foreign keys, and idempotent reopen", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-schema-inv-"));
    try {
      const invPath = path.join(tmpDir, "schema-v1-invariants.sqlite");
      openDatabase(invPath).close();

      const invDb = new DatabaseSync(invPath);
      try {
        expect(Number(invDb.prepare("PRAGMA user_version").get()?.user_version)).toBe(1);
        expect(String(invDb.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase()).toBe(
          "wal",
        );

        const rows = invDb
          .prepare(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'memory_items_fts*' AND name NOT GLOB 'messages_fts*' ORDER BY name",
          )
          .all() as Array<{ name: string; sql: string }>;
        expect(rows.length).toBeGreaterThanOrEqual(10);
        for (const row of rows) {
          expect(row.sql, `table ${row.name} must be STRICT`).toMatch(/\)\s*STRICT\b/i);
          const cols = invDb.prepare(`PRAGMA table_info(${row.name})`).all();
          expect(cols.length).toBeGreaterThan(0);
        }
        const expectedStrictTables = [
          "topics",
          "threads",
          "runs",
          "messages",
          "memory_consolidation_state",
          "working_state_entries",
          "working_state_events",
          "ptc_store_versions",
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
        expect(
          invDb.prepare("SELECT sql FROM sqlite_schema WHERE name = 'messages_fts'").get()?.sql,
        ).toMatch(/USING fts5/i);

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
        expect(Number(reopened.prepare("PRAGMA user_version").get()?.user_version)).toBe(1);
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
      const store = createSessionStore(db);
      store.ensureSecretarySession();

      const trickyPayloads = [
        "plain ascii",
        "contains-nul:\u0000:after-nul",
        "lone-high:\ud800:lone-low:\udfff:end",
        "valid-surrogate-pair:😀:𠜎:中文",
        "quotes: 'single' \"double\" \\backslash\\ -- ; DROP TABLE topics;",
      ];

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

      // Every decodeText free-text column across domains must reject unencoded raw strings at the SQLite CHECK layer
      getMemoryStore(db);
      getScheduleStore(db);
      const rootSnap = getSnapshotStore(db).ensureRootSnapshot({
        topicId: topic.id,
        baseManifest: {},
      });
      getWorkflowStore(db);
      const now = new Date().toISOString();
      for (const badPayload of ["raw-unencoded-plain-string", "12345"]) {
        const rejectedRawStatements: ReadonlyArray<readonly [string, () => unknown]> = [
          [
            "messages.text",
            () =>
              stmt(
                db,
                "INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id) VALUES (?, 'm-raw', 999, 'user', 'user', ?, ?, NULL)",
              ).run(worker.id, badPayload, now),
          ],
          [
            "memory_tombstones.summary_excerpt",
            () =>
              stmt(
                db,
                "INSERT INTO memory_tombstones (fingerprint, scope, topic_id, summary_excerpt, created_at) VALUES ('fp-raw', 'topic', ?, ?, ?)",
              ).run(topic.id, badPayload, now),
          ],
          [
            "memory_compaction_dead_letters.error_summary",
            () =>
              stmt(
                db,
                "INSERT INTO memory_compaction_dead_letters (id, topic_id, from_rowid, to_rowid, error_summary, raw_output_sha256, attempts, created_at) VALUES ('dlq-raw', ?, 1, 2, ?, ?, 1, ?)",
              ).run(topic.id, badPayload, "0".repeat(64), now),
          ],
          [
            "schedules.task_prompt",
            () =>
              stmt(
                db,
                "INSERT INTO schedules (id, topic_id, kind, cron_expr, task_prompt, status, created_at, updated_at) VALUES ('sch-raw', ?, 'recurring', 'every 30m', ?, 'active', ?, ?)",
              ).run(topic.id, badPayload, now, now),
          ],
          [
            "workflow_runs.title",
            () =>
              stmt(
                db,
                "INSERT INTO workflow_runs (id, topic_id, root_snapshot_id, title, blueprint_json, status, created_at, updated_at) VALUES ('wf-raw', ?, ?, ?, '{}', 'running', ?, ?)",
              ).run(topic.id, rootSnap.id, badPayload, now, now),
          ],
          [
            "checkpoints.intent_summary",
            () =>
              stmt(
                db,
                "INSERT INTO checkpoints (id, topic_id, kind, intent_summary, created_at) VALUES ('cp-raw', ?, 'manual', ?, ?)",
              ).run(topic.id, badPayload, now),
          ],
        ];
        for (const [label, badInsert] of rejectedRawStatements) {
          expect(badInsert, `${label} must reject unencoded payload ${badPayload}`).toThrow(
            /malformed JSON|CHECK constraint failed/,
          );
        }
      }
    } finally {
      db.close();
    }
  });

  it("evolves an existing persistent disk .sqlite DB from core session tables to full memory/schedule/workflow/workspace modules without data loss while preserving 0-byte rejection on tampered columns or user_version", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-disk-evolve-"));
    try {
      const diskDbPath = path.join(tmpDir, "persisted-desk.sqlite");
      let topicId = "";
      let workerId = "";

      // Stage 1: Open real disk .sqlite with ONLY core sessions DDL on disk
      const stage1Db = openDatabase(diskDbPath, { moduleIds: ["sessions"] });
      try {
        const tableNamesStage1 = stage1Db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
          )
          .all()
          .map((r) => String(r.name));
        expect(tableNamesStage1).toContain("topics");
        expect(tableNamesStage1).toContain("threads");
        expect(tableNamesStage1).not.toContain("memory_items");
        expect(tableNamesStage1).not.toContain("schedules");
        expect(tableNamesStage1).not.toContain("workflow_runs");
        expect(tableNamesStage1).not.toContain("snapshots");
        expect(tableNamesStage1).not.toContain("checkpoints");

        const sessions1 = createSessionStore(stage1Db);
        sessions1.ensureSecretarySession();
        const topic = sessions1.createTopic({
          title: "存量持久化演进项目",
          capabilityPackIds: ["project_fs"],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: null,
        });
        topicId = topic.id;
        const worker = sessions1.createWorkerSession({
          topicId: topic.id,
          name: "持久化会话同事",
        });
        workerId = worker.id;
        // Simulate a pre-envelope v1 database, including an encoded NUL and index zero.
        stage1Db.exec("ALTER TABLE worker_ask_relays DROP COLUMN payload_json");
        stage1Db
          .prepare(`INSERT INTO worker_ask_relays (ask_id, target_thread_id, worker_session_id,
          topic_id, status, question, options_json, receipt_ids_json, recommended_index, answer, created_at, updated_at)
          VALUES ('old', 'secretary', ?, ?, 'answered', ?, '["A","B"]', '["r1"]', 0, ?, 't', 't')`)
          .run(workerId, topicId, encodeText("旧\0问题"), encodeText("答复"));
        const started = sessions1.startRun({
          threadId: worker.id,
          submissionId: "sub-disk-1",
          userText: "阶段一真实磁盘消息",
          ownerKind: "human",
        });
        sessions1.completeRun({
          threadId: worker.id,
          runId: started.runId,
          replyText: "阶段一真实磁盘回复",
        });
      } finally {
        stage1Db.close();
      }

      // Stage 2a: Runtime ensureModuleDdl on an already-open persistent disk DB
      const stage2aDb = openDatabase(diskDbPath, { moduleIds: ["sessions"] });
      let scheduleId = "";
      try {
        const schedules2a = getScheduleStore(stage2aDb);
        const createdSchedule = schedules2a.create({
          topicId,
          workerSessionId: workerId,
          kind: "recurring",
          cronExpr: "every 30m",
          taskPrompt: "增量模块定时巡检",
        });
        scheduleId = createdSchedule.id;
      } finally {
        stage2aDb.close();
      }

      // Stage 2b: Reopen the EXACT SAME disk .sqlite file with ALL modules registered
      const stage2bDb = openDatabase(diskDbPath);
      try {
        const sessions2 = createSessionStore(stage2bDb);
        expect(sessions2.mailbox.listWorkerAskRelays(workerId, false)).toMatchObject([
          {
            askId: "old",
            status: "answered",
            answer: "答复",
            spec: {
              question: "旧\0问题",
              options: ["A", "B"],
              receiptIds: ["r1"],
              recommendedIndex: 0,
            },
          },
        ]);
        expect(sessions2.getTopic(topicId)?.title).toBe("存量持久化演进项目");
        const msgs = sessions2.listMessages(workerId);
        expect(msgs).toHaveLength(2);
        expect(msgs[0]?.text).toBe("阶段一真实磁盘消息");
        expect(msgs[1]?.text).toBe("阶段一真实磁盘回复");

        const schedules2 = getScheduleStore(stage2bDb);
        expect(schedules2.getById(scheduleId)?.taskPrompt).toBe("增量模块定时巡检");

        const memory2 = getMemoryStore(stage2bDb);
        const memCreated = memory2.createOwner({
          scope: "topic",
          topicId,
          kind: "rule",
          summary: "磁盘增量演进后写入记忆规则",
          detail: "完整保留阶段一会话与阶段二日程",
        });
        expect(memCreated.ok).toBe(true);
        if (memCreated.ok) {
          expect(memory2.getRecordById(memCreated.item.id)?.item.summary).toBe(
            "磁盘增量演进后写入记忆规则",
          );
        }

        const snapshots2 = getSnapshotStore(stage2bDb);
        const rootSnap = snapshots2.ensureRootSnapshot({
          topicId,
          baseManifest: {},
        });
        expect(snapshots2.getById(rootSnap.id)?.topicId).toBe(topicId);

        const workflows2 = getWorkflowStore(stage2bDb);
        expect(workflows2.listByTopic(topicId)).toEqual([]);
        expect(
          stage2bDb
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type='index' AND name='workflow_runs_by_topic_created'",
            )
            .get(),
        ).toBeTruthy();
        const run = workflows2.createRun({
          topicId,
          rootSnapshotId: rootSnap.id,
          title: "Schema validation",
          blueprint: WORKFLOW_PRESETS.build("tdd-critic-loop", { title: "Schema validation" }),
        });
        for (const column of [
          "blueprint_json",
          "node_states_json",
          "slot_threads_json",
          "edge_bounces_json",
        ]) {
          expect(() =>
            stage2bDb.prepare(`UPDATE workflow_runs SET ${column} = '[]' WHERE id = ?`).run(run.id),
          ).toThrow(/CHECK constraint failed/);
        }
        expect(workflows2.getById(run.id)).toEqual(run);

        expect(stage2bDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(stage2bDb.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      } finally {
        stage2bDb.close();
      }

      // Tamper guard check: tampered column on evolved disk DB rejects with 0-byte file mutation
      const tamperDb = new DatabaseSync(diskDbPath);
      try {
        tamperDb.exec(
          "PRAGMA foreign_keys = OFF; DROP INDEX IF EXISTS schedules_by_topic_status; ALTER TABLE schedules DROP COLUMN task_prompt; PRAGMA journal_mode = DELETE;",
        );
      } finally {
        tamperDb.close();
      }
      const beforeTamperedColHash = fileSha256(diskDbPath);
      expect(() => {
        const leaked = openDatabase(diskDbPath);
        leaked.close();
      }).toThrow(/数据库版本 1 不兼容（需要 1）.*删除数据库文件/);
      expect(fileSha256(diskDbPath)).toBe(beforeTamperedColHash);

      const tamperVerDb = new DatabaseSync(diskDbPath);
      try {
        tamperVerDb.exec("PRAGMA user_version = 77; PRAGMA journal_mode = DELETE;");
      } finally {
        tamperVerDb.close();
      }
      const beforeTamperedVerHash = fileSha256(diskDbPath);
      expect(() => {
        const leaked = openDatabase(diskDbPath);
        leaked.close();
      }).toThrow(/数据库版本 77 不兼容（需要 1）.*删除数据库文件/);
      expect(fileSha256(diskDbPath)).toBe(beforeTamperedVerHash);

      // Verify nested savepoints + afterCommit rollback on inner error
      const memDb = openDatabase(":memory:", { moduleIds: ["sessions"] });
      try {
        const exec = getSqliteExecutor(memDb);
        const committed: string[] = [];
        exec.transaction(() => {
          stmt(
            memDb,
            "INSERT INTO topics (id, title, created_at, updated_at) VALUES ('tp-1', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
          ).run(encodeText("outer"));
          exec.afterCommit(() => committed.push("outer"));
          expect(() =>
            exec.transaction(() => {
              exec.afterCommit(() => committed.push("inner"));
              throw new Error("abort_inner");
            }),
          ).toThrow("abort_inner");
        });
        expect(committed).toEqual(["outer"]);
        expect(parsePositiveIntEnv(" 42 ")).toBe(42);
      } finally {
        memDb.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
