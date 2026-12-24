import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { IncompatibleDatabaseError, KERNEL_SCHEMA_VERSION, openKernelDb } from "./db.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";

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
      expect(objects.tables).toContain("execution_events");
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
      const sync = db.raw.prepare("PRAGMA synchronous").get() as { synchronous: number };
      expect(sync.synchronous).toBe(1);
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

  it("persists first-class decisions as single source of truth via runs.decision_id FK (no decision_json column)", () => {
    const db = openKernelDb(":memory:");
    try {
      // Schema invariant: runs has decision_id FK and zero duplicate decision_json column
      const runCols = db.raw.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
      expect(runCols.map((c) => c.name)).toContain("decision_id");
      expect(runCols.map((c) => c.name)).not.toContain("decision_json");
      const now = 1_700_000_000_000;
      const topic = db.upsertTopic({
        id: "t-dec",
        title: "Decisions Topic",
        workspacePath: "/tmp/ws-dec",
        defaultPolicy: { readOnly: true, maxTurns: 6 },
        createdAt: now,
        updatedAt: now,
      });
      expect(db.getTopic(topic.id)?.defaultPolicy).toEqual({ readOnly: true, maxTurns: 6 });

      db.upsertThread({
        id: "th-dec",
        topicId: topic.id,
        title: "Decision Thread",
        createdAt: now,
        updatedAt: now,
      });

      // Run-bound decision synced via insertRun / updateRun
      db.insertRun({
        id: "run-dec-1",
        threadId: "th-dec",
        status: "waiting_decision",
        policy: {},
        decision: {
          id: "dec-run-1",
          title: "Approve action?",
          blocks: [{ kind: "markdown", text: "Confirm?" }],
          options: [{ id: "approve", label: "Approve", tone: "primary" }],
          status: "pending",
          meta: { kind: "ask_user" },
        },
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });

      const fromDecisions = db.getDecision("dec-run-1");
      expect(fromDecisions).toMatchObject({
        id: "dec-run-1",
        runId: "run-dec-1",
        threadId: "th-dec",
        topicId: topic.id,
        owner: { kind: "run", id: "run-dec-1" },
        status: "pending",
      });

      // Standalone decision with expiration
      db.upsertDecision({
        id: "dec-wf-expiring",
        runId: null,
        threadId: null,
        topicId: topic.id,
        owner: { kind: "workflow", id: "wf-1" },
        title: "Workflow Gate",
        blocks: [{ kind: "markdown", text: "Ship release?" }],
        options: [{ id: "ship", label: "Ship" }],
        status: "pending",
        expiresAt: now + 1000,
        createdAt: now,
        updatedAt: now,
      });

      expect(db.listPendingDecisions(now + 500).map((d) => d.id)).toEqual(
        expect.arrayContaining(["dec-run-1", "dec-wf-expiring"]),
      );
      expect(db.listDecisions({ ownerKind: "workflow", ownerId: "wf-1" })).toHaveLength(1);

      // Past expiresAt -> auto-expired
      const pendingAfter = db.listPendingDecisions(now + 1500);
      expect(pendingAfter.map((d) => d.id)).toEqual(["dec-run-1"]);
      expect(db.getDecision("dec-wf-expiring")?.status).toBe("expired");

      // Updating decision via upsertDecision projects live onto getRun().decision via decision_id FK
      expect(fromDecisions).not.toBeNull();
      if (fromDecisions) {
        db.upsertDecision({
          ...fromDecisions,
          status: "resolved",
          resolution: { optionId: "approve", answeredBy: "secretary", resolvedAt: now + 2000 },
          updatedAt: now + 2000,
        });
      }
      expect(db.getRun("run-dec-1")?.decisionId).toBe("dec-run-1");
      expect(db.getRun("run-dec-1")?.decision?.status).toBe("resolved");
      expect(db.getRun("run-dec-1")?.decision?.resolution?.answeredBy).toBe("secretary");
    } finally {
      db.close();
    }
  });

  it("keeps a bare kernel free of module tables, reserves internal names and rolls back invalid declarations", () => {
    expect(() => openKernelDb(":memory:", { moduleTables: ["Runs"] })).toThrow(/Reserved/);
    const db = openKernelDb(":memory:");
    try {
      expect(db).not.toHaveProperty("getSchedule");
      expect(db.listSchemaObjects().tables).not.toContain("schedules");
      expect(() =>
        db.applyModuleSchema("CREATE TABLE partial (id TEXT) STRICT", ["missing"]),
      ).toThrow(/Missing declared/);
      expect(db.listSchemaObjects().tables).not.toContain("partial");
    } finally {
      db.close();
    }
  });

  it("supports pluggable module schemas via applyModuleSchema while rejecting unknown tables", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "modular.sqlite");
    const db1 = openKernelDb(dbPath);
    try {
      db1.applyModuleSchema(
        `CREATE TABLE IF NOT EXISTS custom_plugin_items (
          id TEXT PRIMARY KEY,
          label TEXT NOT NULL
        ) STRICT;`,
        ["custom_plugin_items"],
      );
      db1.raw
        .prepare("INSERT INTO custom_plugin_items (id, label) VALUES (?, ?)")
        .run("item-1", "hello");
    } finally {
      db1.close();
    }

    // Loading a module on one connection must not grant it to every database.
    expect(() => openKernelDb(dbPath)).toThrow(IncompatibleDatabaseError);
    const db2 = openKernelDb(dbPath, { moduleTables: ["custom_plugin_items"] });
    try {
      const row = db2.raw
        .prepare("SELECT label FROM custom_plugin_items WHERE id = ?")
        .get("item-1") as { label: string };
      expect(row.label).toBe("hello");
    } finally {
      db2.close();
    }

    // Unknown unregistered table in v200 DB still rejected
    const roguePath = path.join(dir, "rogue.sqlite");
    const rogue = openKernelDb(roguePath);
    rogue.raw.exec("CREATE TABLE rogue_unknown_tbl (id TEXT PRIMARY KEY) STRICT;");
    rogue.close();
    expect(() => openKernelDb(roguePath)).toThrow(IncompatibleDatabaseError);
  });

  it("supports transaction() commit, rollback on error, and nested savepoint partial rollback", () => {
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const now = 1_700_000_000_000;

    // 1. Top-level commit returns callback result and persists all writes
    const committedTitle = db.transaction(() => {
      db.upsertTopic({
        id: "tx-topic-1",
        title: "Committed Topic",
        workspacePath: "/tmp/ws-tx-1",
        createdAt: now,
        updatedAt: now,
      });
      db.upsertThread({
        id: "tx-th-1",
        topicId: "tx-topic-1",
        title: "Committed Thread",
        createdAt: now,
        updatedAt: now,
      });
      return "ok-committed";
    });
    expect(committedTitle).toBe("ok-committed");
    expect(db.getTopic("tx-topic-1")?.title).toBe("Committed Topic");
    expect(db.getThread("tx-th-1")?.title).toBe("Committed Thread");

    // 2. Top-level error rolls back all writes and resets transaction depth cleanly
    expect(() =>
      db.transaction(() => {
        db.upsertTopic({
          id: "tx-topic-rollback",
          title: "Should Roll Back",
          workspacePath: "/tmp/ws-tx-rb",
          createdAt: now,
          updatedAt: now,
        });
        throw new Error("boom_top_level");
      }),
    ).toThrow("boom_top_level");
    expect(db.getTopic("tx-topic-rollback")).toBeNull();

    // Subsequent top-level transaction succeeds (depth cleanly reset to 0)
    db.transaction(() => {
      db.upsertTopic({
        id: "tx-topic-after-err",
        title: "After Error",
        workspacePath: "/tmp/ws-tx-after",
        createdAt: now,
        updatedAt: now,
      });
    });
    expect(db.getTopic("tx-topic-after-err")?.title).toBe("After Error");

    // 3. Nested savepoint partial rollback + outer commit (and repeated savepoint reuse)
    db.transaction(() => {
      db.upsertThread({
        id: "tx-outer-keep-1",
        topicId: "tx-topic-1",
        title: "Outer Keep 1",
        createdAt: now,
        updatedAt: now,
      });

      expect(() =>
        db.transaction(() => {
          db.upsertThread({
            id: "tx-inner-rollback",
            topicId: "tx-topic-1",
            title: "Inner Rolled Back",
            createdAt: now,
            updatedAt: now,
          });
          throw new Error("boom_savepoint");
        }),
      ).toThrow("boom_savepoint");

      // Second nested savepoint at the same depth commits cleanly
      db.transaction(() => {
        db.upsertThread({
          id: "tx-inner-commit",
          topicId: "tx-topic-1",
          title: "Inner Committed",
          createdAt: now,
          updatedAt: now,
        });
      });

      db.upsertThread({
        id: "tx-outer-keep-2",
        topicId: "tx-topic-1",
        title: "Outer Keep 2",
        createdAt: now,
        updatedAt: now,
      });
    });

    expect(db.getThread("tx-outer-keep-1")?.title).toBe("Outer Keep 1");
    expect(db.getThread("tx-inner-rollback")).toBeNull();
    expect(db.getThread("tx-inner-commit")?.title).toBe("Inner Committed");
    expect(db.getThread("tx-outer-keep-2")?.title).toBe("Outer Keep 2");

    // 4. Uncaught nested error rolls back both inner and outer writes
    expect(() =>
      db.transaction(() => {
        db.upsertThread({
          id: "tx-outer-aborted",
          topicId: "tx-topic-1",
          title: "Outer Aborted",
          createdAt: now,
          updatedAt: now,
        });
        db.transaction(() => {
          db.upsertThread({
            id: "tx-inner-aborted",
            topicId: "tx-topic-1",
            title: "Inner Aborted",
            createdAt: now,
            updatedAt: now,
          });
          throw new Error("boom_uncaught_nested");
        });
      }),
    ).toThrow("boom_uncaught_nested");

    expect(db.getThread("tx-outer-aborted")).toBeNull();
    expect(db.getThread("tx-inner-aborted")).toBeNull();
  });

  it("performs atomic CAS via transitionDecisionStatus and rejects duplicate or mismatched transitions", () => {
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const now = 1_700_000_000_000;
    db.upsertDecision({
      id: "dec-cas-1",
      runId: null,
      threadId: null,
      topicId: null,
      owner: { kind: "test", id: "o-1" },
      title: "CAS Gate",
      blocks: [{ kind: "markdown", text: "Confirm?" }],
      options: [{ id: "yes", label: "Yes" }],
      status: "pending",
      expiresAt: null,
      meta: { kind: "gate", seq: 1 },
      createdAt: now,
      updatedAt: now,
    });

    // Empty expectedStatuses always returns null
    expect(
      db.transitionDecisionStatus({
        id: "dec-cas-1",
        expectedStatuses: [],
        status: "resolved",
        updatedAt: now + 1,
      }),
    ).toBeNull();

    // Non-existent id returns null
    expect(
      db.transitionDecisionStatus({
        id: "dec-does-not-exist",
        expectedStatuses: ["pending"],
        status: "resolved",
        updatedAt: now + 1,
      }),
    ).toBeNull();

    // Mismatched expected status returns null and leaves row intact
    expect(
      db.transitionDecisionStatus({
        id: "dec-cas-1",
        expectedStatuses: ["resolved", "canceled"],
        status: "expired",
        updatedAt: now + 2,
      }),
    ).toBeNull();
    expect(db.getDecision("dec-cas-1")?.status).toBe("pending");

    // First matching CAS succeeds and updates status, resolution, meta, and updatedAt
    const first = db.transitionDecisionStatus({
      id: "dec-cas-1",
      expectedStatuses: ["pending"],
      status: "resolved",
      resolution: { optionId: "yes", answeredBy: "operator", resolvedAt: now + 10 },
      meta: { kind: "gate", seq: 1, answeredBy: "operator" },
      updatedAt: now + 10,
    });
    expect(first).toMatchObject({
      id: "dec-cas-1",
      status: "resolved",
      resolution: { optionId: "yes", answeredBy: "operator", resolvedAt: now + 10 },
      meta: { kind: "gate", seq: 1, answeredBy: "operator" },
      updatedAt: now + 10,
    });

    // Second attempt with expectedStatuses: ["pending"] returns null (strictly once)
    const second = db.transitionDecisionStatus({
      id: "dec-cas-1",
      expectedStatuses: ["pending"],
      status: "canceled",
      resolution: { optionId: "no", resolvedAt: now + 20 },
      updatedAt: now + 20,
    });
    expect(second).toBeNull();
    expect(db.getDecision("dec-cas-1")).toMatchObject({
      status: "resolved",
      resolution: { optionId: "yes", answeredBy: "operator", resolvedAt: now + 10 },
      updatedAt: now + 10,
    });

    // Omitting resolution/meta preserves existing JSON via COALESCE
    db.upsertDecision({
      id: "dec-cas-2",
      runId: null,
      threadId: null,
      topicId: null,
      owner: { kind: "test", id: "o-2" },
      title: "Expiring Gate",
      blocks: [],
      options: [],
      status: "pending",
      expiresAt: now + 5,
      meta: { keepMe: true },
      createdAt: now,
      updatedAt: now,
    });
    const expired = db.transitionDecisionStatus({
      id: "dec-cas-2",
      expectedStatuses: ["pending"],
      status: "expired",
      updatedAt: now + 10,
    });
    expect(expired).toMatchObject({
      id: "dec-cas-2",
      status: "expired",
      meta: { keepMe: true },
      updatedAt: now + 10,
    });
    expect(expired?.resolution).toBeUndefined();
  });

  it("keeps KERNEL_SCHEMA_VERSION=200 compatible with existing DBs lacking or containing execution_events", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "compat-trace.sqlite");

    // 1. Open fresh DB, drop execution_events to simulate a pre-1C v200 DB, and reopen
    const db1 = openKernelDb(dbPath);
    db1.raw.exec("DROP TABLE execution_events;");
    db1.close();

    const db2 = openKernelDb(dbPath);
    try {
      expect(db2.listSchemaObjects().tables).toContain("execution_events");
      const evt = db2.trace.record({
        traceId: "tr_compat_1",
        runId: "run_compat_1",
        eventType: "run.completed",
        status: "completed",
        summary: { ok: true },
      });
      expect(evt.seq).toBe(1);
    } finally {
      db2.close();
    }

    // 2. Reopen DB that now contains execution_events — must pass compatibility guard
    const db3 = openKernelDb(dbPath);
    try {
      expect(db3.trace.findTraceIdByRunId("run_compat_1")).toBe("tr_compat_1");
      expect(db3.trace.getTrace("tr_compat_1")?.eventCount).toBe(1);
    } finally {
      db3.close();
    }
  });

  it("keeps KERNEL_SCHEMA_VERSION=200 compatible with execution_jobs table and reconciles orphan decisions & runs", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "compat-jobs-recovery.sqlite");

    // 1. Simulate pre-1D v200 DB lacking execution_jobs, reopen and verify idempotent creation + compatibility
    const db1 = openKernelDb(dbPath);
    expect(db1.listSchemaObjects().tables).toContain("execution_jobs");
    db1.raw.exec("DROP TABLE execution_jobs;");
    db1.close();

    const db2 = openKernelDb(dbPath);
    try {
      expect(db2.listSchemaObjects().tables).toContain("execution_jobs");

      const now = 1_700_000_000_000;
      db2.upsertTopic({
        id: "t_rec",
        title: "Recovery Topic",
        workspacePath: "/tmp/ws-rec",
        createdAt: now,
        updatedAt: now,
      });
      db2.upsertThread({
        id: "th_rec",
        topicId: "t_rec",
        title: "Recovery Thread",
        createdAt: now,
        updatedAt: now,
      });

      // (a) Running run -> failed (interrupted_by_restart)
      db2.insertRun({
        id: "run_running",
        threadId: "th_rec",
        status: "running",
        policy: {},
        decision: null,
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });

      // (b) Overdue pending decision bound to waiting_decision run -> decision expired + run canceled (decision_expired)
      db2.insertRun({
        id: "run_wait_expired",
        threadId: "th_rec",
        status: "waiting_decision",
        policy: {},
        decision: {
          id: "dec_overdue",
          title: "Overdue",
          blocks: [],
          options: [{ id: "ok", label: "OK" }],
          status: "pending",
          meta: { expiresAt: now + 1000 },
        },
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });

      // (c) Pending decision whose bound run is already terminal (completed) -> decision CAS canceled
      db2.insertRun({
        id: "run_terminal_with_pending_dec",
        threadId: "th_rec",
        status: "completed",
        policy: {},
        decision: null,
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: now + 10,
      });
      db2.upsertDecision({
        id: "dec_orphan_terminal_run",
        runId: "run_terminal_with_pending_dec",
        threadId: "th_rec",
        topicId: "t_rec",
        owner: { kind: "run", id: "run_terminal_with_pending_dec" },
        title: "Orphan Pending",
        blocks: [],
        options: [{ id: "ok", label: "OK" }],
        status: "pending",
        expiresAt: null,
        createdAt: now,
        updatedAt: now,
      });

      // (d1) Waiting run pointing to canceled decision -> run canceled (decision_canceled)
      db2.insertRun({
        id: "run_wait_canceled_dec",
        threadId: "th_rec",
        status: "waiting_decision",
        policy: {},
        decision: {
          id: "dec_already_canceled",
          title: "Canceled",
          blocks: [],
          options: [{ id: "ok", label: "OK" }],
          status: "canceled",
        },
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });

      // (d2) Waiting run with missing decision_id (NULL) -> run canceled (decision_canceled)
      db2.insertRun({
        id: "run_wait_missing_dec",
        threadId: "th_rec",
        status: "waiting_decision",
        policy: {},
        decision: null,
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });

      // (e) Valid waiting_decision run with non-expired pending decision -> preserved!
      db2.insertRun({
        id: "run_wait_valid",
        threadId: "th_rec",
        status: "waiting_decision",
        policy: {},
        decision: {
          id: "dec_valid_pending",
          title: "Valid Pending",
          blocks: [],
          options: [{ id: "ok", label: "OK" }],
          status: "pending",
          meta: { expiresAt: now + 60_000 },
        },
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      });

      const recoveryAt = now + 5_000;
      const report = db2.recoverOrphanDecisionsAndRuns(recoveryAt);
      expect(report).toEqual({
        recoveredRuns: 1,
        expiredDecisions: 1,
        canceledOrphanDecisions: 1,
        reconciledWaitingRuns: 3,
      });

      expect(db2.getRun("run_running")).toMatchObject({
        status: "failed",
        error: "interrupted_by_restart",
        finishedAt: recoveryAt,
      });
      expect(db2.getDecision("dec_overdue")?.status).toBe("expired");
      expect(db2.getRun("run_wait_expired")).toMatchObject({
        status: "canceled",
        error: "decision_expired",
        finishedAt: recoveryAt,
      });
      expect(db2.getDecision("dec_orphan_terminal_run")?.status).toBe("canceled");
      expect(db2.getRun("run_wait_canceled_dec")).toMatchObject({
        status: "canceled",
        error: "decision_canceled",
        finishedAt: recoveryAt,
      });
      expect(db2.getRun("run_wait_missing_dec")).toMatchObject({
        status: "canceled",
        error: "decision_canceled",
        finishedAt: recoveryAt,
      });
      expect(db2.getDecision("dec_valid_pending")?.status).toBe("pending");
      expect(db2.getRun("run_wait_valid")?.status).toBe("waiting_decision");
    } finally {
      db2.close();
    }
  });
});
