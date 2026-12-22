import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DecisionCard,
  Message,
  MessageContent,
  MessageRole,
  Run,
  RunPolicy,
  RunStatus,
  RunUsage,
  Schedule,
  ScheduleKind,
  Thread,
  TodoItem,
  Topic,
} from "../shared/protocol.js";

export const KERNEL_SCHEMA_VERSION = 200;

export class IncompatibleDatabaseError extends Error {
  readonly code = "incompatible_database";
  constructor(message: string) {
    super(message);
    this.name = "IncompatibleDatabaseError";
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE,
  parent_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  default_policy_json TEXT NOT NULL DEFAULT '{}',
  worktree_path TEXT,
  base_ref TEXT,
  head_ref TEXT,
  compacted_summary TEXT,
  compacted_before_id INTEGER,
  todos_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running','waiting_decision','completed','failed','canceled')),
  policy_json TEXT NOT NULL DEFAULT '{}',
  decision_json TEXT,
  usage_json TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content_json TEXT NOT NULL,
  checkpoint_ref TEXT,
  rewound_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL CHECK (kind IN ('once','interval','cron')),
  interval_ms INTEGER,
  cron_expr TEXT,
  next_run_at INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  only_on_workspace_change INTEGER NOT NULL DEFAULT 0,
  last_workspace_digest TEXT,
  last_run_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content_json);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content_json ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content_json);
END;

CREATE INDEX IF NOT EXISTS idx_threads_topic ON threads(topic_id);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_runs_thread_status ON runs(thread_id, status);
CREATE INDEX IF NOT EXISTS idx_messages_thread_id ON messages(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);
`;

const EXPECTED_TABLES = new Set([
  "topics",
  "threads",
  "runs",
  "messages",
  "schedules",
  "messages_fts",
]);

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToTopic(row: Record<string, unknown>): Topic {
  return {
    id: String(row.id),
    title: String(row.title),
    workspacePath: String(row.workspace_path),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToThread(row: Record<string, unknown>): Thread {
  return {
    id: String(row.id),
    topicId: row.topic_id === null ? null : String(row.topic_id),
    parentThreadId: row.parent_thread_id === null ? null : String(row.parent_thread_id),
    title: String(row.title),
    defaultPolicy: parseJson<RunPolicy>(row.default_policy_json as string, {}),
    worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
    baseRef: row.base_ref === null ? null : String(row.base_ref),
    headRef: row.head_ref === null ? null : String(row.head_ref),
    compactedSummary: row.compacted_summary === null ? null : String(row.compacted_summary),
    compactedBeforeId: row.compacted_before_id === null ? null : Number(row.compacted_before_id),
    todos: parseJson<TodoItem[]>(row.todos_json as string | null, []),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToRun(row: Record<string, unknown>): Run {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    status: String(row.status) as RunStatus,
    policy: parseJson<RunPolicy>(row.policy_json as string, {}),
    decision: parseJson<DecisionCard | null>(row.decision_json as string | null, null),
    usage: parseJson<RunUsage | null>(row.usage_json as string | null, null),
    error: row.error === null ? null : String(row.error),
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  };
}

function rowToMessage(row: Record<string, unknown>): Message {
  return {
    id: Number(row.id),
    threadId: String(row.thread_id),
    runId: row.run_id === null ? null : String(row.run_id),
    role: String(row.role) as MessageRole,
    content: parseJson<MessageContent>(row.content_json as string, {}),
    checkpointRef: row.checkpoint_ref === null ? null : String(row.checkpoint_ref),
    rewoundAt: row.rewound_at === null ? null : Number(row.rewound_at),
    createdAt: Number(row.created_at),
  };
}

function rowToSchedule(row: Record<string, unknown>): Schedule {
  return {
    id: String(row.id),
    topicId: String(row.topic_id),
    threadId: row.thread_id === null ? null : String(row.thread_id),
    title: String(row.title),
    prompt: String(row.prompt),
    policy: parseJson<RunPolicy>(row.policy_json as string, {}),
    kind: String(row.kind) as ScheduleKind,
    intervalMs: row.interval_ms === null ? null : Number(row.interval_ms),
    cronExpr: row.cron_expr === null || row.cron_expr === undefined ? null : String(row.cron_expr),
    nextRunAt: Number(row.next_run_at),
    enabled: Number(row.enabled) !== 0,
    onlyOnWorkspaceChange: Number(row.only_on_workspace_change ?? 0) !== 0,
    lastWorkspaceDigest:
      row.last_workspace_digest === null ? null : String(row.last_workspace_digest),
    lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at),
    createdAt: Number(row.created_at),
  };
}

function isExistingNonEmptyFile(dbPath: string): boolean {
  if (dbPath === ":memory:") return false;
  if (!existsSync(dbPath)) return false;
  try {
    return statSync(dbPath).size > 0;
  } catch {
    return false;
  }
}

function listUserTables(raw: DatabaseSync): string[] {
  const rows = raw
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE 'messages_fts_%'`,
    )
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

function assertCompatibleExistingDb(raw: DatabaseSync, dbPath: string): void {
  let version = 0;
  let tables: string[] = [];
  try {
    const versionRow = raw.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    version = Number(versionRow?.user_version ?? 0);
    tables = listUserTables(raw);
  } catch (err) {
    throw new IncompatibleDatabaseError(
      `Database "${dbPath}" is corrupted or unreadable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (version !== 0 && version !== KERNEL_SCHEMA_VERSION) {
    throw new IncompatibleDatabaseError(
      `Database "${dbPath}" has incompatible user_version=${version} (expected ${KERNEL_SCHEMA_VERSION}). Refusing to overwrite.`,
    );
  }
  if (version === 0 && tables.length > 0) {
    throw new IncompatibleDatabaseError(
      `Database "${dbPath}" contains unversioned legacy tables (${tables.join(", ")}). Refusing to overwrite.`,
    );
  }
  if (version === KERNEL_SCHEMA_VERSION) {
    const unexpected = tables.filter((t) => !EXPECTED_TABLES.has(t));
    if (unexpected.length > 0) {
      throw new IncompatibleDatabaseError(
        `Database "${dbPath}" contains unexpected tables (${unexpected.join(", ")}) for schema version ${KERNEL_SCHEMA_VERSION}.`,
      );
    }
  }
}

export interface KernelDb {
  readonly raw: DatabaseSync;
  readonly dbPath: string;
  close(): void;

  // Topics
  upsertTopic(
    topic: Pick<Topic, "id" | "title" | "workspacePath"> &
      Partial<Pick<Topic, "createdAt" | "updatedAt">>,
  ): Topic;
  getTopic(id: string): Topic | null;
  listTopics(): Topic[];
  deleteTopic(id: string): void;

  // Threads (100% isomorphic)
  upsertThread(
    thread: Pick<Thread, "id" | "title"> & Partial<Omit<Thread, "id" | "title">>,
  ): Thread;
  getThread(id: string): Thread | null;
  listThreads(filter?: { topicId?: string | null; parentThreadId?: string | null }): Thread[];
  updateThreadCompaction(
    threadId: string,
    summary: string | null,
    compactedBeforeId: number | null,
    updatedAt: number,
  ): void;
  updateThreadRefs(
    threadId: string,
    refs: { worktreePath?: string | null; baseRef?: string | null; headRef?: string | null },
    updatedAt: number,
  ): void;
  updateThreadTodos(threadId: string, todos: TodoItem[], updatedAt: number): Thread | null;
  deleteThread(id: string): void;

  // Runs
  insertRun(run: Run): Run;
  getRun(id: string): Run | null;
  getActiveRunForThread(threadId: string): Run | null;
  listRunsForThread(threadId: string): Run[];
  updateRun(
    id: string,
    patch: {
      status?: RunStatus;
      decision?: DecisionCard | null;
      usage?: RunUsage | null;
      error?: string | null;
      finishedAt?: number | null;
    },
  ): Run | null;
  recoverOrphanRuns(nowMs?: number): number;

  // Messages
  appendMessage(input: {
    threadId: string;
    runId?: string | null;
    role: MessageRole;
    content: MessageContent;
    checkpointRef?: string | null;
    createdAt?: number;
  }): Message;
  getMessage(id: number): Message | null;
  listActiveMessages(threadId: string, opts?: { afterId?: number; limit?: number }): Message[];
  listAllMessages(threadId: string): Message[];
  setMessageCheckpointRef(messageId: number, checkpointRef: string): void;
  rewindMessagesFrom(threadId: string, fromMessageId: number, rewoundAt: number): number;
  searchMessages(query: string, opts?: { threadId?: string; limit?: number }): Message[];

  // Schedules
  upsertSchedule(schedule: Schedule): Schedule;
  getSchedule(id: string): Schedule | null;
  listSchedules(topicId?: string): Schedule[];
  listDueSchedules(nowMs: number): Schedule[];
  deleteSchedule(id: string): void;

  // Introspection
  listSchemaObjects(): { tables: string[]; virtualTables: string[] };
}

export function openKernelDb(dbPath: string): KernelDb {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const existingNonEmpty = isExistingNonEmptyFile(dbPath);
  let raw: DatabaseSync;
  try {
    raw = new DatabaseSync(dbPath);
  } catch (err) {
    throw new IncompatibleDatabaseError(
      `Failed to open database "${dbPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    if (existingNonEmpty) {
      assertCompatibleExistingDb(raw, dbPath);
    }
    if (dbPath !== ":memory:") {
      raw.exec("PRAGMA journal_mode = WAL;");
    }
    raw.exec("PRAGMA busy_timeout = 5000;");
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec(SCHEMA_SQL);
    const scheduleCols = raw.prepare("PRAGMA table_info(schedules)").all() as { name: string }[];
    if (!scheduleCols.some((col) => col.name === "only_on_workspace_change")) {
      raw.exec(
        "ALTER TABLE schedules ADD COLUMN only_on_workspace_change INTEGER NOT NULL DEFAULT 0;",
      );
    }
    if (!scheduleCols.some((col) => col.name === "cron_expr")) {
      raw.exec("ALTER TABLE schedules ADD COLUMN cron_expr TEXT;");
    }
    const threadCols = raw.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
    if (!threadCols.some((col) => col.name === "todos_json")) {
      raw.exec("ALTER TABLE threads ADD COLUMN todos_json TEXT NOT NULL DEFAULT '[]';");
    }
    raw.exec(`PRAGMA user_version = ${KERNEL_SCHEMA_VERSION};`);
  } catch (err) {
    try {
      raw.close();
    } catch {
      // ignore close error on rejected db
    }
    throw err;
  }

  const getTopicStmt = raw.prepare("SELECT * FROM topics WHERE id = ?");
  const getThreadStmt = raw.prepare("SELECT * FROM threads WHERE id = ?");
  const getRunStmt = raw.prepare("SELECT * FROM runs WHERE id = ?");
  const getMessageStmt = raw.prepare("SELECT * FROM messages WHERE id = ?");
  const getScheduleStmt = raw.prepare("SELECT * FROM schedules WHERE id = ?");

  const db: KernelDb = {
    raw,
    dbPath,
    close() {
      raw.close();
    },

    upsertTopic(topic) {
      const now = Date.now();
      const normalized: Topic = {
        id: topic.id,
        title: topic.title,
        workspacePath: topic.workspacePath,
        createdAt: topic.createdAt ?? now,
        updatedAt: topic.updatedAt ?? topic.createdAt ?? now,
      };
      raw
        .prepare(
          `INSERT INTO topics (id, title, workspace_path, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             workspace_path = excluded.workspace_path,
             updated_at = excluded.updated_at`,
        )
        .run(
          normalized.id,
          normalized.title,
          normalized.workspacePath,
          normalized.createdAt,
          normalized.updatedAt,
        );
      return normalized;
    },
    getTopic(id) {
      const row = getTopicStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToTopic(row) : null;
    },
    listTopics() {
      const rows = raw.prepare("SELECT * FROM topics ORDER BY updated_at DESC").all() as Record<
        string,
        unknown
      >[];
      return rows.map(rowToTopic);
    },
    deleteTopic(id) {
      raw.prepare("DELETE FROM topics WHERE id = ?").run(id);
    },

    upsertThread(thread) {
      const now = Date.now();
      const normalized: Thread = {
        id: thread.id,
        topicId: thread.topicId ?? null,
        parentThreadId: thread.parentThreadId ?? null,
        title: thread.title,
        defaultPolicy: thread.defaultPolicy ?? {},
        worktreePath: thread.worktreePath ?? null,
        baseRef: thread.baseRef ?? null,
        headRef: thread.headRef ?? null,
        compactedSummary: thread.compactedSummary ?? null,
        compactedBeforeId: thread.compactedBeforeId ?? null,
        todos: thread.todos ?? [],
        createdAt: thread.createdAt ?? now,
        updatedAt: thread.updatedAt ?? thread.createdAt ?? now,
      };
      raw
        .prepare(
          `INSERT INTO threads (
             id, topic_id, parent_thread_id, title, default_policy_json,
             worktree_path, base_ref, head_ref, compacted_summary, compacted_before_id,
             todos_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             topic_id = excluded.topic_id,
             parent_thread_id = excluded.parent_thread_id,
             title = excluded.title,
             default_policy_json = excluded.default_policy_json,
             worktree_path = excluded.worktree_path,
             base_ref = excluded.base_ref,
             head_ref = excluded.head_ref,
             compacted_summary = excluded.compacted_summary,
             compacted_before_id = excluded.compacted_before_id,
             todos_json = excluded.todos_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          normalized.id,
          normalized.topicId,
          normalized.parentThreadId,
          normalized.title,
          JSON.stringify(normalized.defaultPolicy),
          normalized.worktreePath,
          normalized.baseRef,
          normalized.headRef,
          normalized.compactedSummary,
          normalized.compactedBeforeId,
          JSON.stringify(normalized.todos),
          normalized.createdAt,
          normalized.updatedAt,
        );
      return normalized;
    },
    getThread(id) {
      const row = getThreadStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToThread(row) : null;
    },
    listThreads(filter) {
      if (filter?.topicId !== undefined && filter.parentThreadId !== undefined) {
        const rows = raw
          .prepare(
            "SELECT * FROM threads WHERE topic_id IS ? AND parent_thread_id IS ? ORDER BY updated_at DESC",
          )
          .all(filter.topicId, filter.parentThreadId) as Record<string, unknown>[];
        return rows.map(rowToThread);
      }
      if (filter?.topicId !== undefined) {
        const rows = raw
          .prepare("SELECT * FROM threads WHERE topic_id IS ? ORDER BY updated_at DESC")
          .all(filter.topicId) as Record<string, unknown>[];
        return rows.map(rowToThread);
      }
      if (filter?.parentThreadId !== undefined) {
        const rows = raw
          .prepare("SELECT * FROM threads WHERE parent_thread_id IS ? ORDER BY updated_at DESC")
          .all(filter.parentThreadId) as Record<string, unknown>[];
        return rows.map(rowToThread);
      }
      const rows = raw.prepare("SELECT * FROM threads ORDER BY updated_at DESC").all() as Record<
        string,
        unknown
      >[];
      return rows.map(rowToThread);
    },
    updateThreadCompaction(threadId, summary, compactedBeforeId, updatedAt) {
      raw
        .prepare(
          `UPDATE threads
           SET compacted_summary = ?, compacted_before_id = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(summary, compactedBeforeId, updatedAt, threadId);
    },
    updateThreadRefs(threadId, refs, updatedAt) {
      const current = db.getThread(threadId);
      if (!current) return;
      raw
        .prepare(
          `UPDATE threads
           SET worktree_path = ?, base_ref = ?, head_ref = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          refs.worktreePath !== undefined ? refs.worktreePath : current.worktreePath,
          refs.baseRef !== undefined ? refs.baseRef : current.baseRef,
          refs.headRef !== undefined ? refs.headRef : current.headRef,
          updatedAt,
          threadId,
        );
    },
    updateThreadTodos(threadId, todos, updatedAt) {
      const res = raw
        .prepare("UPDATE threads SET todos_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(todos), updatedAt, threadId);
      if (Number(res.changes) === 0) return null;
      return db.getThread(threadId);
    },
    deleteThread(id) {
      raw.prepare("DELETE FROM threads WHERE id = ?").run(id);
    },

    insertRun(run) {
      raw
        .prepare(
          `INSERT INTO runs (id, thread_id, status, policy_json, decision_json, usage_json, error, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.threadId,
          run.status,
          JSON.stringify(run.policy ?? {}),
          run.decision ? JSON.stringify(run.decision) : null,
          run.usage ? JSON.stringify(run.usage) : null,
          run.error,
          run.startedAt,
          run.finishedAt,
        );
      return run;
    },
    getRun(id) {
      const row = getRunStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToRun(row) : null;
    },
    getActiveRunForThread(threadId) {
      const row = raw
        .prepare(
          `SELECT * FROM runs
           WHERE thread_id = ? AND status IN ('running', 'waiting_decision')
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(threadId) as Record<string, unknown> | undefined;
      return row ? rowToRun(row) : null;
    },
    listRunsForThread(threadId) {
      const rows = raw
        .prepare("SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at ASC")
        .all(threadId) as Record<string, unknown>[];
      return rows.map(rowToRun);
    },
    updateRun(id, patch) {
      const current = db.getRun(id);
      if (!current) return null;
      const next: Run = {
        ...current,
        status: patch.status ?? current.status,
        decision: patch.decision !== undefined ? patch.decision : current.decision,
        usage: patch.usage !== undefined ? patch.usage : current.usage,
        error: patch.error !== undefined ? patch.error : current.error,
        finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt,
      };
      raw
        .prepare(
          `UPDATE runs
           SET status = ?, decision_json = ?, usage_json = ?, error = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(
          next.status,
          next.decision ? JSON.stringify(next.decision) : null,
          next.usage ? JSON.stringify(next.usage) : null,
          next.error,
          next.finishedAt,
          id,
        );
      return next;
    },
    recoverOrphanRuns(nowMs = Date.now()) {
      const info = raw
        .prepare(
          `UPDATE runs
           SET status = 'failed', error = 'interrupted_by_restart', finished_at = ?
           WHERE status = 'running'`,
        )
        .run(nowMs);
      return Number(info.changes ?? 0);
    },

    appendMessage(input) {
      const createdAt = input.createdAt ?? Date.now();
      const contentJson = JSON.stringify(input.content ?? {});
      const info = raw
        .prepare(
          `INSERT INTO messages (thread_id, run_id, role, content_json, checkpoint_ref, rewound_at, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          input.threadId,
          input.runId ?? null,
          input.role,
          contentJson,
          input.checkpointRef ?? null,
          createdAt,
        );
      return {
        id: Number(info.lastInsertRowid),
        threadId: input.threadId,
        runId: input.runId ?? null,
        role: input.role,
        content: input.content,
        checkpointRef: input.checkpointRef ?? null,
        rewoundAt: null,
        createdAt,
      };
    },
    getMessage(id) {
      const row = getMessageStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToMessage(row) : null;
    },
    listActiveMessages(threadId, opts) {
      const afterId = opts?.afterId ?? 0;
      const limit = opts?.limit;
      if (limit !== undefined) {
        const rows = raw
          .prepare(
            `SELECT * FROM messages
             WHERE thread_id = ? AND rewound_at IS NULL AND id > ?
             ORDER BY id ASC LIMIT ?`,
          )
          .all(threadId, afterId, limit) as Record<string, unknown>[];
        return rows.map(rowToMessage);
      }
      const rows = raw
        .prepare(
          `SELECT * FROM messages
           WHERE thread_id = ? AND rewound_at IS NULL AND id > ?
           ORDER BY id ASC`,
        )
        .all(threadId, afterId) as Record<string, unknown>[];
      return rows.map(rowToMessage);
    },
    listAllMessages(threadId) {
      const rows = raw
        .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY id ASC")
        .all(threadId) as Record<string, unknown>[];
      return rows.map(rowToMessage);
    },
    setMessageCheckpointRef(messageId, checkpointRef) {
      raw
        .prepare("UPDATE messages SET checkpoint_ref = ? WHERE id = ?")
        .run(checkpointRef, messageId);
    },
    rewindMessagesFrom(threadId, fromMessageId, rewoundAt) {
      const info = raw
        .prepare(
          `UPDATE messages
           SET rewound_at = ?
           WHERE thread_id = ? AND id >= ? AND rewound_at IS NULL`,
        )
        .run(rewoundAt, threadId, fromMessageId);
      return Number(info.changes ?? 0);
    },
    searchMessages(query, opts) {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const safeMatch = `"${trimmed.replaceAll('"', '""')}"`;
      const limit = opts?.limit ?? 20;
      if (opts?.threadId) {
        const rows = raw
          .prepare(
            `SELECT m.* FROM messages_fts f
             JOIN messages m ON m.id = f.rowid
             WHERE f.content MATCH ? AND m.thread_id = ? AND m.rewound_at IS NULL
             ORDER BY m.id DESC LIMIT ?`,
          )
          .all(safeMatch, opts.threadId, limit) as Record<string, unknown>[];
        return rows.map(rowToMessage);
      }
      const rows = raw
        .prepare(
          `SELECT m.* FROM messages_fts f
           JOIN messages m ON m.id = f.rowid
           WHERE f.content MATCH ? AND m.rewound_at IS NULL
           ORDER BY m.id DESC LIMIT ?`,
        )
        .all(safeMatch, limit) as Record<string, unknown>[];
      return rows.map(rowToMessage);
    },

    upsertSchedule(schedule) {
      raw
        .prepare(
          `INSERT INTO schedules (
             id, topic_id, thread_id, title, prompt, policy_json,
             kind, interval_ms, cron_expr, next_run_at, enabled, only_on_workspace_change,
             last_workspace_digest, last_run_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             topic_id = excluded.topic_id,
             thread_id = excluded.thread_id,
             title = excluded.title,
             prompt = excluded.prompt,
             policy_json = excluded.policy_json,
             kind = excluded.kind,
             interval_ms = excluded.interval_ms,
             cron_expr = excluded.cron_expr,
             next_run_at = excluded.next_run_at,
             enabled = excluded.enabled,
             only_on_workspace_change = excluded.only_on_workspace_change,
             last_workspace_digest = excluded.last_workspace_digest,
             last_run_at = excluded.last_run_at`,
        )
        .run(
          schedule.id,
          schedule.topicId,
          schedule.threadId,
          schedule.title,
          schedule.prompt,
          JSON.stringify(schedule.policy ?? {}),
          schedule.kind,
          schedule.intervalMs,
          schedule.cronExpr ?? null,
          schedule.nextRunAt,
          schedule.enabled ? 1 : 0,
          schedule.onlyOnWorkspaceChange ? 1 : 0,
          schedule.lastWorkspaceDigest,
          schedule.lastRunAt,
          schedule.createdAt,
        );
      return schedule;
    },
    getSchedule(id) {
      const row = getScheduleStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToSchedule(row) : null;
    },
    listSchedules(topicId) {
      if (topicId) {
        const rows = raw
          .prepare("SELECT * FROM schedules WHERE topic_id = ? ORDER BY next_run_at ASC")
          .all(topicId) as Record<string, unknown>[];
        return rows.map(rowToSchedule);
      }
      const rows = raw.prepare("SELECT * FROM schedules ORDER BY next_run_at ASC").all() as Record<
        string,
        unknown
      >[];
      return rows.map(rowToSchedule);
    },
    listDueSchedules(nowMs) {
      const rows = raw
        .prepare(
          "SELECT * FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC",
        )
        .all(nowMs) as Record<string, unknown>[];
      return rows.map(rowToSchedule);
    },
    deleteSchedule(id) {
      raw.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    },

    listSchemaObjects() {
      const rows = raw
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE 'messages_fts_%'
           ORDER BY name ASC`,
        )
        .all() as { name: string; sql: string }[];
      const tables: string[] = [];
      const virtualTables: string[] = [];
      for (const r of rows) {
        if (/^CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql ?? "")) {
          virtualTables.push(r.name);
        } else {
          tables.push(r.name);
        }
      }
      return { tables, virtualTables };
    },
  };

  return db;
}
