import { describe, expect, it } from "vitest";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import {
  CAPABILITY_BADGE,
  deriveCapability,
  getCapabilityBadge,
  grant,
  grantModuleStorage,
} from "./capabilities.js";

function openDb() {
  const db = openKernelDb(":memory:", { moduleTables: ["items", "item_tags", "sibling_table"] });
  onTestFinished(() => db.close());
  return db;
}

describe("grantModuleStorage SQL guard", () => {
  it("allows owned table DDL via applyModuleSchema and CRUD + PRAGMA table_info via sql", () => {
    const db = openDb();
    const cap = grantModuleStorage(db, "inventory", ["items", "item_tags"], "transaction");

    expect(getCapabilityBadge(cap)).toBe("inventory");
    expect(Object.isFrozen(cap)).toBe(true);
    expect(Object.isFrozen(cap.sql)).toBe(true);
    expect(Object.isFrozen(cap.trace)).toBe(true);

    cap.applyModuleSchema(
      `
      -- Create owned tables with foreign keys to allowed kernel tables
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE,
        thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        decision_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
        label TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS item_tags (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        tag TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_items_label ON items(label);
      `,
      ["items", "item_tags"],
    );

    // Column migration through applyModuleSchema
    cap.applyModuleSchema("ALTER TABLE items ADD COLUMN note TEXT;", ["items"]);

    // PRAGMA table_info on owned table
    const cols = cap.sql.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("note");

    // Comments and string literals mentioning kernel tables or forbidden commands are stripped safely
    cap.sql
      .prepare(
        `/* comment mentioning topics and ATTACH DATABASE */
         INSERT INTO items (id, label, note)
         VALUES (?, 'SELECT * FROM topics; DROP TABLE decisions;', '-- PRAGMA writable_schema = ON')`,
      )
      .run("i1");

    cap.sql.exec(`
      -- Multi-statement DML on owned tables
      INSERT INTO item_tags (item_id, tag) VALUES ('i1', 'alpha');
      UPDATE items SET note = 'updated' WHERE id = 'i1';
    `);

    // JOIN + CTE + subquery on owned tables
    const rows = cap.sql
      .prepare(
        `WITH tagged AS (SELECT item_id, tag FROM item_tags)
         SELECT items.id, tagged.tag
         FROM items
         JOIN tagged ON tagged.item_id = items.id
         WHERE items.id IN (SELECT id FROM items WHERE note = ?)`,
      )
      .all("updated") as Array<{ id: string; tag: string }>;
    expect(rows).toEqual([{ id: "i1", tag: "alpha" }]);

    // DELETE on owned table
    cap.sql.prepare("DELETE FROM items WHERE id = ?").run("i1");
    expect(cap.sql.prepare("SELECT * FROM items").all()).toEqual([]);
  });

  it("blocks access to kernel tables, sibling tables, sqlite_master, and bypass forms", () => {
    const db = openDb();
    const cap = grantModuleStorage(db, "inventory", ["items"], "transaction");
    cap.applyModuleSchema("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY) STRICT;", [
      "items",
    ]);

    const blockedQueries = [
      // Kernel tables
      "SELECT * FROM topics",
      "SELECT * FROM threads",
      "SELECT * FROM runs",
      "SELECT * FROM messages",
      "SELECT * FROM decisions",
      "SELECT * FROM execution_events",
      "SELECT * FROM execution_jobs",
      // Sibling module table
      "SELECT * FROM sibling_table",
      // sqlite_master / sqlite_schema
      "SELECT * FROM sqlite_master",
      "SELECT * FROM sqlite_schema",
      "SELECT * FROM sqlite_temp_master",
      "UPDATE sqlite_master SET sql = ''",
      // Quoted identifiers
      'SELECT * FROM "topics"',
      "SELECT * FROM [topics]",
      "SELECT * FROM `topics`",
      // Comma-separated FROM & JOIN
      "SELECT * FROM items, topics",
      "SELECT * FROM items AS i, decisions AS d",
      "SELECT * FROM items JOIN topics ON items.id = topics.id",
      "SELECT * FROM items LEFT OUTER JOIN threads ON items.id = threads.id",
      "SELECT * FROM (items JOIN topics)",
      // Subqueries & CTEs & UNION
      "SELECT (SELECT id FROM topics LIMIT 1) FROM items",
      "SELECT * FROM items WHERE id IN (SELECT id FROM decisions)",
      "SELECT * FROM items WHERE id IN ((SELECT id FROM threads))",
      "SELECT * FROM items WHERE EXISTS (SELECT 1 FROM runs)",
      "WITH leaked AS (SELECT id FROM topics) SELECT * FROM leaked",
      "SELECT id FROM items UNION SELECT id FROM topics",
      "INSERT INTO items SELECT id FROM topics",
      "UPDATE items SET id = (SELECT id FROM topics LIMIT 1)",
      "DELETE FROM items WHERE id IN (SELECT id FROM topics)",
      // Mutations on unowned tables
      "INSERT INTO topics (id, title, workspace_path, created_at, updated_at) VALUES ('x','x','x',0,0)",
      "UPDATE topics SET title = 'pwned'",
      "DELETE FROM topics",
      "REPLACE INTO topics (id, title, workspace_path, created_at, updated_at) VALUES ('x','x','x',0,0)",
      // Schema-qualified & table-valued functions
      "SELECT * FROM main.items",
      "SELECT * FROM temp.items",
      "SELECT * FROM pragma_table_info('topics')",
      "SELECT * FROM pragma_database_list",
      // Unsafe SQLite commands
      "ATTACH DATABASE ':memory:' AS extra",
      "DETACH DATABASE main",
      "VACUUM",
      "REINDEX",
      "ANALYZE",
      "EXPLAIN SELECT * FROM items",
      "BEGIN IMMEDIATE",
      "COMMIT",
      "ROLLBACK",
      // Disallowed PRAGMAs
      "PRAGMA foreign_keys = OFF",
      "PRAGMA writable_schema = ON",
      "PRAGMA database_list",
      "PRAGMA table_info(topics)",
      "PRAGMA table_info(sibling_table)",
      "PRAGMA main.table_info(items)",
      "PRAGMA table_info(items) = 1",
      // DDL through sql.exec / sql.prepare
      "CREATE TABLE items2 (id TEXT PRIMARY KEY)",
      "ALTER TABLE items ADD COLUMN extra TEXT",
      "DROP TABLE items",
      "DROP TABLE topics",
      "CREATE TRIGGER evil AFTER INSERT ON items BEGIN DELETE FROM topics; END",
      // Malformed / unterminated inputs
      "",
      "   -- only a comment",
      "SELECT * FROM items /* unterminated comment",
      "SELECT 'unterminated string FROM items",
    ];

    for (const stmt of blockedQueries) {
      expect(() => cap.sql.prepare(stmt), `prepare should reject: ${stmt}`).toThrow(
        /SQL guard rejected/,
      );
      expect(() => cap.sql.exec(stmt), `exec should reject: ${stmt}`).toThrow(/SQL guard rejected/);
    }

    // Multi-statement rejected in prepare even for owned tables
    expect(() => cap.sql.prepare("SELECT * FROM items; SELECT * FROM items;")).toThrow(
      /multi-statement/,
    );

    // Multi-statement smuggling rejected in exec before reaching SQLite
    expect(() => cap.sql.exec("INSERT INTO items (id) VALUES ('ok'); DELETE FROM topics;")).toThrow(
      /SQL guard rejected/,
    );
    expect(cap.sql.prepare("SELECT * FROM items").all()).toEqual([]);
  });

  it("validates schemaSql inside applyModuleSchema and rejects unowned DDL", () => {
    const db = openDb();
    const cap = grantModuleStorage(db, "inventory", ["items"], "transaction");
    cap.applyModuleSchema("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY) STRICT;", [
      "items",
    ]);

    const blockedDdl = [
      // Unowned table even though tableNames lists only ["items"]
      "CREATE TABLE IF NOT EXISTS evil (id TEXT PRIMARY KEY) STRICT;",
      "CREATE TABLE items AS SELECT * FROM topics;",
      "CREATE INDEX IF NOT EXISTS idx_topics_evil ON topics(id);",
      "ALTER TABLE topics ADD COLUMN pwned TEXT;",
      "ALTER TABLE sibling_table ADD COLUMN pwned TEXT;",
      // Disallowed FK target (kernel table outside topics/threads/decisions)
      "CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id)) STRICT;",
      "CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, msg_id INTEGER REFERENCES messages(id)) STRICT;",
      "ALTER TABLE items ADD COLUMN run_id TEXT REFERENCES runs(id);",
      // Table rename, drops, triggers, views, temp tables, DML, PRAGMA
      "ALTER TABLE items RENAME TO evil;",
      "DROP TABLE topics;",
      "DROP TABLE items;",
      "DROP INDEX idx_threads_topic;",
      "CREATE TRIGGER evil AFTER INSERT ON items BEGIN DELETE FROM topics; END;",
      "CREATE VIEW evil_view AS SELECT * FROM topics;",
      "CREATE TEMP TABLE items (id TEXT);",
      "DELETE FROM topics;",
      "PRAGMA foreign_keys = OFF;",
      // Multi-statement smuggling
      "CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY) STRICT; DROP TABLE topics;",
    ];

    for (const ddl of blockedDdl) {
      expect(() => cap.applyModuleSchema(ddl, ["items"]), `DDL should reject: ${ddl}`).toThrow(
        /SQL guard rejected/,
      );
    }

    // Unowned tableNames still rejected
    expect(() =>
      cap.applyModuleSchema("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY) STRICT;", [
        "topics",
      ]),
    ).toThrow(/unowned table/);
  });
});

describe("deriveCapability", () => {
  it("preserves non-enumerable CAPABILITY_BADGE, supports omit, and freezes derived properties", () => {
    const db = openDb();
    const base = grant(db, "demo", "clock", "getThread", "upsertThread");
    const derived = deriveCapability(
      base,
      {
        trace: Object.freeze({ record: db.trace.record }),
        extra: () => "ok",
      },
      { omit: ["upsertThread"] },
    );

    expect(getCapabilityBadge(derived)).toBe("demo");
    expect(Object.isFrozen(derived)).toBe(true);
    expect(Object.isFrozen(derived.trace)).toBe(true);
    expect(Object.keys(derived).sort()).toEqual(["clock", "extra", "getThread", "trace"]);
    expect(Object.propertyIsEnumerable.call(derived, CAPABILITY_BADGE)).toBe(false);
    expect("upsertThread" in derived).toBe(false);
  });

  it("rejects unbadged source objects and forbidden extension keys", () => {
    const db = openDb();
    expect(() => deriveCapability({ clock: db.clock }, { ok: true })).toThrow(/unbadged/);

    const base = grant(db, "demo", "clock");
    expect(() => deriveCapability(base, { raw: db.raw })).toThrow(/Forbidden capability method/);
    expect(() => deriveCapability(base, { close: db.close })).toThrow(
      /Forbidden capability method/,
    );
    expect(() => deriveCapability(base, { applyModuleSchema: db.applyModuleSchema })).toThrow(
      /Forbidden capability method/,
    );
  });
});
