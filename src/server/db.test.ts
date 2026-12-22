import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { IncompatibleDatabaseError, KERNEL_SCHEMA_VERSION, openKernelDb } from "./db.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fp-db-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("kernel db (STRICT business tables + FTS5 schema invariants)", () => {
  it("enforces STRICT on all business tables, zero memory tables, foreign_keys=1, and user_version=200", () => {
    const db = openKernelDb(":memory:");
    try {
      const objects = db.listSchemaObjects();
      expect(objects.tables.length).toBeGreaterThan(0);
      expect(objects.virtualTables).toContain("messages_fts");

      const ver = db.raw.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(ver.user_version).toBe(KERNEL_SCHEMA_VERSION);

      const fk = db.raw.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);

      // Verify zero memory tables exist
      expect(objects.tables.some((name) => name.includes("memory"))).toBe(false);

      // Verify every non-FTS business table is declared STRICT
      const tableSqlRows = db.raw
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE 'messages_fts_%'
             AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'`,
        )
        .all() as { name: string; sql: string }[];
      for (const row of tableSqlRows) {
        expect(row.sql, `table "${row.name}" must be STRICT`).toMatch(/\bSTRICT\s*$/i);
      }
    } finally {
      db.close();
    }
  });

  it("initializes a 0-byte file cleanly in WAL mode without error", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "empty.sqlite");
    writeFileSync(dbPath, Buffer.alloc(0));

    const db = openKernelDb(dbPath);
    try {
      const mode = db.raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");
      const fk = db.raw.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);
      expect(db.listSchemaObjects().tables.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("refuses to overwrite an incompatible versioned DB and keeps bytes intact", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "old.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("CREATE TABLE legacy_tbl (id TEXT PRIMARY KEY); PRAGMA user_version = 42;");
    legacy.close();
    const before = readFileSync(dbPath);

    expect(() => openKernelDb(dbPath)).toThrow(IncompatibleDatabaseError);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });

  it("refuses to overwrite an unversioned legacy DB with tables and keeps bytes intact", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "unversioned.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("CREATE TABLE memory_items (id TEXT PRIMARY KEY);");
    legacy.close();
    const before = readFileSync(dbPath);

    expect(() => openKernelDb(dbPath)).toThrow(IncompatibleDatabaseError);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });

  it("refuses to overwrite a corrupted non-SQLite file and keeps bytes intact", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "corrupt.sqlite");
    const garbage = Buffer.from("NOT_A_SQLITE_DATABASE_HEADER_AT_ALL_123456");
    writeFileSync(dbPath, garbage);

    expect(() => openKernelDb(dbPath)).toThrow(IncompatibleDatabaseError);
    expect(readFileSync(dbPath).equals(garbage)).toBe(true);
  });

  it("supports isomorphic threads, orphan run recovery, and FTS filtering rewound_at IS NULL", () => {
    const db = openKernelDb(":memory:");
    try {
      const now = 1_700_000_000_000;
      db.upsertTopic({
        id: "t1",
        title: "Core",
        workspacePath: "/tmp/ws",
        createdAt: now,
        updatedAt: now,
      });
      // Global orchestrator (topicId = null, parentThreadId = null)
      db.upsertThread({
        id: "global",
        topicId: null,
        parentThreadId: null,
        title: "Global",
        defaultPolicy: { orchestrator: true },
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });
      // Topic main thread
      db.upsertThread({
        id: "main",
        topicId: "t1",
        parentThreadId: "global",
        title: "Main",
        defaultPolicy: {},
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });
      // Orphan running run
      db.insertRun({
        id: "r1",
        threadId: "main",
        status: "running",
        policy: { readOnly: true },
        decision: null,
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });
      expect(db.recoverOrphanRuns(now + 5000)).toBe(1);
      expect(db.getRun("r1")).toMatchObject({
        status: "failed",
        error: "interrupted_by_restart",
        finishedAt: now + 5000,
      });

      const m1 = db.appendMessage({
        threadId: "main",
        role: "user",
        content: { text: "keep_needle alpha" },
        createdAt: now,
      });
      const m2 = db.appendMessage({
        threadId: "main",
        role: "assistant",
        content: { text: "rewind_needle hallucination" },
        createdAt: now + 1,
      });

      expect(db.searchMessages("rewind_needle", { threadId: "main" }).map((m) => m.id)).toEqual([
        m2.id,
      ]);

      expect(db.rewindMessagesFrom("main", m2.id, now + 10)).toBe(1);
      expect(db.listActiveMessages("main").map((m) => m.id)).toEqual([m1.id]);
      expect(db.searchMessages("rewind_needle", { threadId: "main" })).toEqual([]);
      expect(db.searchMessages("keep_needle", { threadId: "main" }).map((m) => m.id)).toEqual([
        m1.id,
      ]);
    } finally {
      db.close();
    }
  });
});
