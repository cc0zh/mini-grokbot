import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { EXPECTED_SCHEMA_TABLES, openDatabase } from "./db.js";
import { DeskStore } from "./desk-store.js";
import { decodeText, encodeText, hasLoneSurrogateOrNul } from "./sql-primitives.js";

describe("SQLite :memory: schema invariants & encoded text round-trip", () => {
  it("enforces STRICT mode, non-empty PRAGMA table_info, and foreign_key_check across all user tables", () => {
    const db = openDatabase(":memory:");
    try {
      const rows = db
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'memory_items_fts*' ORDER BY name",
        )
        .all() as Array<{ name: string; sql: string }>;

      expect(rows.length).toBeGreaterThanOrEqual(15);
      for (const row of rows) {
        expect(row.sql, `table ${row.name} must be STRICT`).toMatch(/\)\s*STRICT\b/i);
        const cols = db.prepare(`PRAGMA table_info(${row.name})`).all();
        expect(cols.length, `table ${row.name} must define columns`).toBeGreaterThan(0);
      }
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(rows.map((r) => r.name)).toEqual(
        [...EXPECTED_SCHEMA_TABLES.strictTables.keys()].sort(),
      );
      for (const [tableName, expectedCols] of EXPECTED_SCHEMA_TABLES.strictTables) {
        const liveCols = db
          .prepare("SELECT name FROM pragma_table_info(?)")
          .all(tableName)
          .map((r) => String(r.name));
        expect(liveCols).toEqual([...expectedCols]);
      }
    } finally {
      db.close();
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-stale-ddl-"));
    try {
      const stalePath = path.join(tmpDir, "stale.sqlite");
      const rawDb = new DatabaseSync(stalePath);
      rawDb.exec("CREATE TABLE topics (id TEXT PRIMARY KEY NOT NULL, stages_json TEXT) STRICT;");
      rawDb.exec("PRAGMA user_version = 1;");
      rawDb.close();
      expect(() => openDatabase(stalePath)).toThrow(/不兼容/);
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

      // Raw title column enforces SQLite CHECK (instr(title, char(0)) = 0)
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
