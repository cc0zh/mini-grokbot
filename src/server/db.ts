import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DecisionBlock,
  DecisionCard,
  DecisionOption,
  DecisionRecord,
  DecisionRecordStatus,
  DecisionResolution,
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
import { EXECUTION_JOBS_SCHEMA_SQL } from "./core/jobs.js";
import {
  createExecutionTraceRecorder,
  createExecutionTraceStore,
  EXECUTION_EVENTS_SCHEMA_SQL,
  type ExecutionTraceRecorder,
} from "./core/trace.js";
import { type Clock, systemClock } from "./infra/timers.js";

const serviceCreatedChannel = channel("mini-grokbot.service.created");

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
  default_policy_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE,
  parent_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  default_policy_json TEXT NOT NULL DEFAULT '{}',
  model TEXT,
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
  decision_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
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

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  topic_id TEXT REFERENCES topics(id) ON DELETE CASCADE,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  blocks_json TEXT NOT NULL DEFAULT '[]',
  options_json TEXT NOT NULL DEFAULT '[]',
  allow_free_text INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending','resolved','canceled','expired')),
  expires_at INTEGER,
  resolution_json TEXT,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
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
  time_zone TEXT,
  next_run_at INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  only_on_workspace_change INTEGER NOT NULL DEFAULT 0,
  probe_type TEXT,
  probe_config_json TEXT,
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
CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_decisions_thread ON decisions(thread_id, status);
CREATE INDEX IF NOT EXISTS idx_decisions_topic ON decisions(topic_id, status);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);
`;

const EXPECTED_TABLES = new Set([
  "topics",
  "threads",
  "runs",
  "messages",
  "decisions",
  "schedules",
  "messages_fts",
  "execution_events",
  "execution_jobs",
]);

const REGISTERED_MODULE_TABLES = new Set<string>(["workflows", "workflow_runs"]);

export function registerModuleTable(tableName: string): void {
  const trimmed = tableName.trim();
  if (trimmed) REGISTERED_MODULE_TABLES.add(trimmed);
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToTopic(row: Record<string, unknown>): Topic {
  const defaultPolicy = parseJson<RunPolicy>(row.default_policy_json as string | null, {});
  const hasPolicy = Object.keys(defaultPolicy).length > 0;
  return {
    id: String(row.id),
    title: String(row.title),
    workspacePath: String(row.workspace_path),
    ...(hasPolicy ? { defaultPolicy } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToThread(row: Record<string, unknown>): Thread {
  const model = row.model === null || row.model === undefined ? null : String(row.model);
  return {
    id: String(row.id),
    topicId: row.topic_id === null ? null : String(row.topic_id),
    parentThreadId: row.parent_thread_id === null ? null : String(row.parent_thread_id),
    title: String(row.title),
    defaultPolicy: parseJson<RunPolicy>(row.default_policy_json as string, {}),
    model,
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

function rowToRun(row: Record<string, unknown>, decisionCard: DecisionCard | null): Run {
  const decisionId =
    row.decision_id === null || row.decision_id === undefined ? null : String(row.decision_id);
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    status: String(row.status) as RunStatus,
    policy: parseJson<RunPolicy>(row.policy_json as string, {}),
    decisionId,
    decision: decisionCard,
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

function rowToDecision(row: Record<string, unknown>): DecisionRecord {
  const resolution = parseJson<DecisionResolution | undefined>(
    row.resolution_json as string | null,
    undefined,
  );
  const meta = parseJson<Record<string, unknown> | undefined>(
    row.meta_json as string | null,
    undefined,
  );
  const allowFreeText = Number(row.allow_free_text ?? 0) !== 0;
  return {
    id: String(row.id),
    runId: row.run_id === null ? null : String(row.run_id),
    threadId: row.thread_id === null ? null : String(row.thread_id),
    topicId: row.topic_id === null ? null : String(row.topic_id),
    owner: {
      kind: String(row.owner_kind),
      id: String(row.owner_id),
    },
    title: String(row.title),
    blocks: parseJson<DecisionBlock[]>(row.blocks_json as string, []),
    options: parseJson<DecisionOption[]>(row.options_json as string, []),
    ...(allowFreeText ? { allowFreeText: true } : {}),
    status: String(row.status) as DecisionRecordStatus,
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    ...(resolution ? { resolution } : {}),
    ...(meta ? { meta } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function decisionRecordToCard(rec: DecisionRecord): DecisionCard {
  return {
    id: rec.id,
    title: rec.title,
    blocks: rec.blocks,
    options: rec.options,
    ...(rec.allowFreeText !== undefined ? { allowFreeText: rec.allowFreeText } : {}),
    status: rec.status,
    ...(rec.resolution ? { resolution: rec.resolution } : {}),
    ...(rec.meta ? { meta: rec.meta } : {}),
  };
}

function rowToSchedule(row: Record<string, unknown>): Schedule {
  const timeZone =
    row.time_zone === null || row.time_zone === undefined ? null : String(row.time_zone);
  const probeType =
    row.probe_type === null || row.probe_type === undefined ? null : String(row.probe_type);
  const probeConfig = parseJson<Record<string, unknown> | null>(
    row.probe_config_json as string | null,
    null,
  );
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
    ...(timeZone !== null ? { timeZone } : {}),
    nextRunAt: Number(row.next_run_at),
    enabled: Number(row.enabled) !== 0,
    onlyOnWorkspaceChange: Number(row.only_on_workspace_change ?? 0) !== 0,
    ...(probeType !== null ? { probeType } : {}),
    ...(probeConfig !== null ? { probeConfig } : {}),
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

function assertCompatibleExistingDb(
  raw: DatabaseSync,
  dbPath: string,
  extraModuleTables?: readonly string[],
): void {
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
    const allowed = new Set([
      ...EXPECTED_TABLES,
      ...REGISTERED_MODULE_TABLES,
      ...(extraModuleTables ?? []),
    ]);
    const unexpected = tables.filter((t) => !allowed.has(t));
    if (unexpected.length > 0) {
      throw new IncompatibleDatabaseError(
        `Database "${dbPath}" contains unexpected tables (${unexpected.join(", ")}) for schema version ${KERNEL_SCHEMA_VERSION}.`,
      );
    }
  }
}

export interface OpenKernelDbOptions {
  readonly moduleTables?: readonly string[];
  readonly clock?: Clock;
  /** Set false when lifecycle is managed by a parent service (e.g. createKernelApp). */
  readonly trackLifecycle?: boolean;
}

export interface OrphanRecoveryReport {
  readonly recoveredRuns: number;
  readonly expiredDecisions: number;
  readonly canceledOrphanDecisions: number;
  readonly reconciledWaitingRuns: number;
}

export interface KernelDb {
  readonly raw: DatabaseSync;
  readonly dbPath: string;
  readonly clock: Clock;
  readonly trace: ExecutionTraceRecorder;
  close(): void;
  transaction<T>(fn: () => T): T;
  registerModuleTable(tableName: string): void;
  applyModuleSchema(sql: string, tableNames?: readonly string[]): void;

  // Topics
  upsertTopic(
    topic: Pick<Topic, "id" | "title" | "workspacePath"> &
      Partial<Pick<Topic, "defaultPolicy" | "createdAt" | "updatedAt">>,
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
      decisionId?: string | null;
      decision?: DecisionCard | null;
      usage?: RunUsage | null;
      error?: string | null;
      finishedAt?: number | null;
      expectedStatuses?: readonly RunStatus[];
    },
  ): Run | null;
  recoverOrphanRuns(nowMs?: number): number;
  recoverOrphanDecisionsAndRuns(nowMs?: number): OrphanRecoveryReport;

  // Decisions (first-class universal decision records)
  upsertDecision(
    decision: Omit<DecisionRecord, "createdAt" | "updatedAt"> &
      Partial<Pick<DecisionRecord, "createdAt" | "updatedAt">>,
  ): DecisionRecord;
  transitionDecisionStatus(params: {
    readonly id: string;
    readonly expectedStatuses: readonly DecisionRecordStatus[];
    readonly status: DecisionRecordStatus;
    readonly resolution?: DecisionResolution;
    readonly meta?: Record<string, unknown>;
    readonly updatedAt?: number;
  }): DecisionRecord | null;
  getDecision(id: string): DecisionRecord | null;
  listDecisions(filter?: {
    status?: DecisionRecordStatus;
    topicId?: string | null;
    threadId?: string | null;
    ownerKind?: string;
    ownerId?: string;
  }): DecisionRecord[];
  listPendingDecisions(nowMs?: number): DecisionRecord[];
  expireDecisions(nowMs?: number): number;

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

export function openKernelDb(dbPath: string, opts?: OpenKernelDbOptions): KernelDb {
  const clock = opts?.clock ?? systemClock;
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
      assertCompatibleExistingDb(raw, dbPath, opts?.moduleTables);
    }
    if (dbPath !== ":memory:") {
      raw.exec("PRAGMA journal_mode = WAL;");
    }
    raw.exec("PRAGMA busy_timeout = 5000;");
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec(SCHEMA_SQL);
    raw.exec(EXECUTION_EVENTS_SCHEMA_SQL);
    raw.exec(EXECUTION_JOBS_SCHEMA_SQL);
    const topicCols = raw.prepare("PRAGMA table_info(topics)").all() as { name: string }[];
    if (!topicCols.some((col) => col.name === "default_policy_json")) {
      raw.exec("ALTER TABLE topics ADD COLUMN default_policy_json TEXT NOT NULL DEFAULT '{}';");
    }
    const scheduleCols = raw.prepare("PRAGMA table_info(schedules)").all() as { name: string }[];
    if (!scheduleCols.some((col) => col.name === "only_on_workspace_change")) {
      raw.exec(
        "ALTER TABLE schedules ADD COLUMN only_on_workspace_change INTEGER NOT NULL DEFAULT 0;",
      );
    }
    if (!scheduleCols.some((col) => col.name === "cron_expr")) {
      raw.exec("ALTER TABLE schedules ADD COLUMN cron_expr TEXT;");
    }
    if (!scheduleCols.some((col) => col.name === "time_zone")) {
      raw.exec("ALTER TABLE schedules ADD COLUMN time_zone TEXT;");
    }
    if (!scheduleCols.some((col) => col.name === "probe_type")) {
      raw.exec("ALTER TABLE schedules ADD COLUMN probe_type TEXT;");
    }
    if (!scheduleCols.some((col) => col.name === "probe_config_json")) {
      raw.exec("ALTER TABLE schedules ADD COLUMN probe_config_json TEXT;");
    }
    const threadCols = raw.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
    if (!threadCols.some((col) => col.name === "todos_json")) {
      raw.exec("ALTER TABLE threads ADD COLUMN todos_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!threadCols.some((col) => col.name === "model")) {
      raw.exec("ALTER TABLE threads ADD COLUMN model TEXT;");
    }
    const runCols = raw.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!runCols.some((col) => col.name === "decision_id")) {
      raw.exec(
        "ALTER TABLE runs ADD COLUMN decision_id TEXT REFERENCES decisions(id) ON DELETE SET NULL;",
      );
      if (runCols.some((col) => col.name === "decision_json")) {
        const legacyRows = raw
          .prepare(
            "SELECT id, thread_id, decision_json, started_at, finished_at FROM runs WHERE decision_json IS NOT NULL",
          )
          .all() as Array<Record<string, unknown>>;
        for (const lr of legacyRows) {
          const card = parseJson<DecisionCard | null>(lr.decision_json as string | null, null);
          if (!card?.id) continue;
          const runId = String(lr.id);
          const threadId = String(lr.thread_id);
          const existingDec = raw.prepare("SELECT id FROM decisions WHERE id = ?").get(card.id) as
            | { id: string }
            | undefined;
          if (!existingDec) {
            const threadRow = raw
              .prepare("SELECT topic_id FROM threads WHERE id = ?")
              .get(threadId) as { topic_id: string | null } | undefined;
            const topicId = threadRow?.topic_id ?? null;
            const startedAt = Number(lr.started_at);
            const updatedAt = lr.finished_at === null ? startedAt : Number(lr.finished_at);
            raw
              .prepare(
                `INSERT INTO decisions (
                   id, run_id, thread_id, topic_id, owner_kind, owner_id,
                   title, blocks_json, options_json, allow_free_text,
                   status, expires_at, resolution_json, meta_json, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, 'run', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
              )
              .run(
                card.id,
                runId,
                threadId,
                topicId,
                runId,
                card.title,
                JSON.stringify(card.blocks ?? []),
                JSON.stringify(card.options ?? []),
                card.allowFreeText ? 1 : 0,
                card.status,
                card.resolution ? JSON.stringify(card.resolution) : null,
                card.meta ? JSON.stringify(card.meta) : null,
                startedAt,
                updatedAt,
              );
          }
          raw.prepare("UPDATE runs SET decision_id = ? WHERE id = ?").run(card.id, runId);
        }
      }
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
  const getDecisionStmt = raw.prepare("SELECT * FROM decisions WHERE id = ?");
  const getScheduleStmt = raw.prepare("SELECT * FROM schedules WHERE id = ?");

  const writeDecisionRow = (normalized: DecisionRecord): void => {
    raw
      .prepare(
        `INSERT INTO decisions (
           id, run_id, thread_id, topic_id, owner_kind, owner_id,
           title, blocks_json, options_json, allow_free_text,
           status, expires_at, resolution_json, meta_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           run_id = excluded.run_id,
           thread_id = excluded.thread_id,
           topic_id = excluded.topic_id,
           owner_kind = excluded.owner_kind,
           owner_id = excluded.owner_id,
           title = excluded.title,
           blocks_json = excluded.blocks_json,
           options_json = excluded.options_json,
           allow_free_text = excluded.allow_free_text,
           status = excluded.status,
           expires_at = excluded.expires_at,
           resolution_json = excluded.resolution_json,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        normalized.id,
        normalized.runId,
        normalized.threadId,
        normalized.topicId,
        normalized.owner.kind,
        normalized.owner.id,
        normalized.title,
        JSON.stringify(normalized.blocks ?? []),
        JSON.stringify(normalized.options ?? []),
        normalized.allowFreeText ? 1 : 0,
        normalized.status,
        normalized.expiresAt,
        normalized.resolution ? JSON.stringify(normalized.resolution) : null,
        normalized.meta ? JSON.stringify(normalized.meta) : null,
        normalized.createdAt,
        normalized.updatedAt,
      );
  };

  const hydrateRun = (row: Record<string, unknown>): Run => {
    const decisionId =
      row.decision_id === null || row.decision_id === undefined ? null : String(row.decision_id);
    const decisionRow = decisionId
      ? (getDecisionStmt.get(decisionId) as Record<string, unknown> | undefined)
      : undefined;
    const card = decisionRow ? decisionRecordToCard(rowToDecision(decisionRow)) : null;
    return rowToRun(row, card);
  };

  const syncDecisionFromRun = (
    runId: string,
    threadId: string,
    startedAt: number,
    card: DecisionCard,
    nowMs: number,
  ): void => {
    const existingRow = getDecisionStmt.get(card.id) as Record<string, unknown> | undefined;
    const existing = existingRow ? rowToDecision(existingRow) : null;
    const threadRow = getThreadStmt.get(threadId) as Record<string, unknown> | undefined;
    const topicId =
      existing?.topicId ??
      (threadRow && threadRow.topic_id !== null ? String(threadRow.topic_id) : null);
    const expiresAt =
      existing?.expiresAt ??
      (typeof card.meta?.expiresAt === "number" ? card.meta.expiresAt : null);
    writeDecisionRow({
      ...card,
      runId,
      threadId,
      topicId,
      owner: existing?.owner ?? { kind: "run", id: runId },
      expiresAt,
      createdAt: existing?.createdAt ?? startedAt,
      updatedAt: nowMs,
    });
  };

  const closedController = new AbortController();
  let closed = false;
  let txDepth = 0;
  const traceStore = createExecutionTraceStore(raw, clock);
  const trace = createExecutionTraceRecorder({ store: traceStore, clock });

  const db: KernelDb = {
    raw,
    dbPath,
    clock,
    trace,
    close() {
      if (closed) return;
      closed = true;
      closedController.abort();
      raw.close();
    },
    transaction<T>(fn: () => T): T {
      const depth = txDepth;
      if (depth === 0) {
        raw.exec("BEGIN IMMEDIATE");
      } else {
        raw.exec(`SAVEPOINT sp_${depth}`);
      }
      txDepth = depth + 1;
      try {
        const result = fn();
        if (depth === 0) {
          raw.exec("COMMIT");
        } else {
          raw.exec(`RELEASE SAVEPOINT sp_${depth}`);
        }
        return result;
      } catch (err) {
        try {
          if (depth === 0) {
            raw.exec("ROLLBACK");
          } else {
            raw.exec(`ROLLBACK TO SAVEPOINT sp_${depth}`);
            raw.exec(`RELEASE SAVEPOINT sp_${depth}`);
          }
        } catch {
          // Ignore rollback failure if SQLite already aborted the transaction
        }
        throw err;
      } finally {
        txDepth = depth;
      }
    },
    registerModuleTable(tableName) {
      registerModuleTable(tableName);
    },
    applyModuleSchema(sql, tableNames) {
      if (tableNames) {
        for (const name of tableNames) {
          registerModuleTable(name);
        }
      }
      raw.exec(sql);
    },

    upsertTopic(topic) {
      const now = clock.nowMs();
      const hasPolicy = topic.defaultPolicy && Object.keys(topic.defaultPolicy).length > 0;
      const normalized: Topic = {
        id: topic.id,
        title: topic.title,
        workspacePath: topic.workspacePath,
        ...(hasPolicy ? { defaultPolicy: topic.defaultPolicy } : {}),
        createdAt: topic.createdAt ?? now,
        updatedAt: topic.updatedAt ?? topic.createdAt ?? now,
      };
      raw
        .prepare(
          `INSERT INTO topics (id, title, workspace_path, default_policy_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             workspace_path = excluded.workspace_path,
             default_policy_json = excluded.default_policy_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          normalized.id,
          normalized.title,
          normalized.workspacePath,
          JSON.stringify(normalized.defaultPolicy ?? {}),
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
      const now = clock.nowMs();
      const normalized: Thread = {
        id: thread.id,
        topicId: thread.topicId ?? null,
        parentThreadId: thread.parentThreadId ?? null,
        title: thread.title,
        defaultPolicy: thread.defaultPolicy ?? {},
        model: thread.model ?? null,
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
             id, topic_id, parent_thread_id, title, default_policy_json, model,
             worktree_path, base_ref, head_ref, compacted_summary, compacted_before_id,
             todos_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             topic_id = excluded.topic_id,
             parent_thread_id = excluded.parent_thread_id,
             title = excluded.title,
             default_policy_json = excluded.default_policy_json,
             model = excluded.model,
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
          normalized.model ?? null,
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
          `INSERT INTO runs (id, thread_id, status, policy_json, decision_id, usage_json, error, started_at, finished_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.threadId,
          run.status,
          JSON.stringify(run.policy ?? {}),
          run.usage ? JSON.stringify(run.usage) : null,
          run.error,
          run.startedAt,
          run.finishedAt,
        );
      if (run.decision) {
        syncDecisionFromRun(
          run.id,
          run.threadId,
          run.startedAt,
          run.decision,
          run.finishedAt ?? run.startedAt,
        );
        raw.prepare("UPDATE runs SET decision_id = ? WHERE id = ?").run(run.decision.id, run.id);
      } else if (run.decisionId) {
        raw.prepare("UPDATE runs SET decision_id = ? WHERE id = ?").run(run.decisionId, run.id);
      }
      return db.getRun(run.id) ?? run;
    },
    getRun(id) {
      const row = getRunStmt.get(id) as Record<string, unknown> | undefined;
      return row ? hydrateRun(row) : null;
    },
    getActiveRunForThread(threadId) {
      const row = raw
        .prepare(
          `SELECT * FROM runs
           WHERE thread_id = ? AND status IN ('running', 'waiting_decision')
           ORDER BY started_at DESC LIMIT 1`,
        )
        .get(threadId) as Record<string, unknown> | undefined;
      return row ? hydrateRun(row) : null;
    },
    listRunsForThread(threadId) {
      const rows = raw
        .prepare("SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at ASC")
        .all(threadId) as Record<string, unknown>[];
      return rows.map(hydrateRun);
    },
    updateRun(id, patch) {
      const current = db.getRun(id);
      if (!current) return null;
      if (patch.expectedStatuses && !patch.expectedStatuses.includes(current.status)) {
        return null;
      }
      let nextDecisionId: string | null = current.decisionId ?? current.decision?.id ?? null;
      if (patch.decision !== undefined) {
        if (patch.decision === null) {
          nextDecisionId = null;
        } else {
          syncDecisionFromRun(
            current.id,
            current.threadId,
            current.startedAt,
            patch.decision,
            patch.finishedAt ?? clock.nowMs(),
          );
          nextDecisionId = patch.decision.id;
        }
      } else if (patch.decisionId !== undefined) {
        nextDecisionId = patch.decisionId;
      }

      const nextStatus = patch.status ?? current.status;
      const nextUsage = patch.usage !== undefined ? patch.usage : current.usage;
      const nextError = patch.error !== undefined ? patch.error : current.error;
      const nextFinishedAt = patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt;

      if (patch.expectedStatuses && patch.expectedStatuses.length > 0) {
        const placeholders = patch.expectedStatuses.map(() => "?").join(", ");
        const res = raw
          .prepare(
            `UPDATE runs
             SET status = ?, decision_id = ?, usage_json = ?, error = ?, finished_at = ?
             WHERE id = ? AND status IN (${placeholders})`,
          )
          .run(
            nextStatus,
            nextDecisionId,
            nextUsage ? JSON.stringify(nextUsage) : null,
            nextError,
            nextFinishedAt,
            id,
            ...patch.expectedStatuses,
          );
        if (Number(res.changes ?? 0) === 0) return null;
      } else {
        raw
          .prepare(
            `UPDATE runs
             SET status = ?, decision_id = ?, usage_json = ?, error = ?, finished_at = ?
             WHERE id = ?`,
          )
          .run(
            nextStatus,
            nextDecisionId,
            nextUsage ? JSON.stringify(nextUsage) : null,
            nextError,
            nextFinishedAt,
            id,
          );
      }
      return db.getRun(id);
    },
    recoverOrphanRuns(nowMs = clock.nowMs()) {
      const info = raw
        .prepare(
          `UPDATE runs
           SET status = 'failed', error = 'interrupted_by_restart', finished_at = ?
           WHERE status = 'running'`,
        )
        .run(nowMs);
      return Number(info.changes ?? 0);
    },
    recoverOrphanDecisionsAndRuns(nowMs = clock.nowMs()) {
      return db.transaction(() => {
        const recoveredRuns = db.recoverOrphanRuns(nowMs);
        const expiredDecisions = db.expireDecisions(nowMs);

        let canceledOrphanDecisions = 0;
        const orphanDecisionRows = raw
          .prepare(
            `SELECT d.id
             FROM decisions d
             JOIN runs r ON r.id = d.run_id
             WHERE d.status = 'pending'
               AND d.run_id IS NOT NULL
               AND r.status IN ('completed', 'failed', 'canceled')`,
          )
          .all() as Array<{ id: string }>;
        for (const row of orphanDecisionRows) {
          const canceled = db.transitionDecisionStatus({
            id: String(row.id),
            expectedStatuses: ["pending"],
            status: "canceled",
            updatedAt: nowMs,
          });
          if (canceled) canceledOrphanDecisions += 1;
        }

        let reconciledWaitingRuns = 0;
        const orphanWaitingRows = raw
          .prepare(
            `SELECT r.id AS run_id, d.status AS decision_status
             FROM runs r
             LEFT JOIN decisions d ON d.id = r.decision_id
             WHERE r.status = 'waiting_decision'
               AND (r.decision_id IS NULL OR d.id IS NULL OR d.status IN ('expired', 'canceled'))`,
          )
          .all() as Array<{ run_id: string; decision_status: string | null }>;
        for (const row of orphanWaitingRows) {
          const err = row.decision_status === "expired" ? "decision_expired" : "decision_canceled";
          const updated = db.updateRun(String(row.run_id), {
            status: "canceled",
            error: err,
            finishedAt: nowMs,
            expectedStatuses: ["waiting_decision"],
          });
          if (updated) reconciledWaitingRuns += 1;
        }

        return {
          recoveredRuns,
          expiredDecisions,
          canceledOrphanDecisions,
          reconciledWaitingRuns,
        };
      });
    },

    upsertDecision(decision) {
      const now = clock.nowMs();
      const existingRow = getDecisionStmt.get(decision.id) as Record<string, unknown> | undefined;
      const existing = existingRow ? rowToDecision(existingRow) : null;
      const normalized: DecisionRecord = {
        ...decision,
        createdAt: decision.createdAt ?? existing?.createdAt ?? now,
        updatedAt: decision.updatedAt ?? decision.createdAt ?? now,
      };
      writeDecisionRow(normalized);
      if (normalized.runId) {
        raw
          .prepare(
            "UPDATE runs SET decision_id = ? WHERE id = ? AND (decision_id IS NULL OR decision_id = ?)",
          )
          .run(normalized.id, normalized.runId, normalized.id);
      }
      return normalized;
    },
    transitionDecisionStatus(params) {
      if (params.expectedStatuses.length === 0) {
        return null;
      }
      const updatedAt = params.updatedAt ?? clock.nowMs();
      const resolutionJson =
        params.resolution !== undefined ? JSON.stringify(params.resolution) : null;
      const metaJson = params.meta !== undefined ? JSON.stringify(params.meta) : null;
      const placeholders = params.expectedStatuses.map(() => "?").join(", ");
      const info = raw
        .prepare(
          `UPDATE decisions
           SET status = ?,
               resolution_json = COALESCE(?, resolution_json),
               meta_json = COALESCE(?, meta_json),
               updated_at = ?
           WHERE id = ? AND status IN (${placeholders})`,
        )
        .run(
          params.status,
          resolutionJson,
          metaJson,
          updatedAt,
          params.id,
          ...params.expectedStatuses,
        );
      if (Number(info.changes ?? 0) === 0) {
        return null;
      }
      return db.getDecision(params.id);
    },
    getDecision(id) {
      const row = getDecisionStmt.get(id) as Record<string, unknown> | undefined;
      return row ? rowToDecision(row) : null;
    },
    listDecisions(filter) {
      const where: string[] = [];
      const params: Array<string | null> = [];
      if (filter?.status !== undefined) {
        where.push("status = ?");
        params.push(filter.status);
      }
      if (filter?.topicId !== undefined) {
        where.push(filter.topicId === null ? "topic_id IS NULL" : "topic_id = ?");
        if (filter.topicId !== null) params.push(filter.topicId);
      }
      if (filter?.threadId !== undefined) {
        where.push(filter.threadId === null ? "thread_id IS NULL" : "thread_id = ?");
        if (filter.threadId !== null) params.push(filter.threadId);
      }
      if (filter?.ownerKind !== undefined) {
        where.push("owner_kind = ?");
        params.push(filter.ownerKind);
      }
      if (filter?.ownerId !== undefined) {
        where.push("owner_id = ?");
        params.push(filter.ownerId);
      }
      const sql = `SELECT * FROM decisions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, created_at DESC`;
      const rows = raw.prepare(sql).all(...params) as Record<string, unknown>[];
      return rows.map(rowToDecision);
    },
    expireDecisions(nowMs = clock.nowMs()) {
      const info = raw
        .prepare(
          `UPDATE decisions
           SET status = 'expired', updated_at = ?
           WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .run(nowMs, nowMs);
      return Number(info.changes ?? 0);
    },
    listPendingDecisions(nowMs = clock.nowMs()) {
      db.expireDecisions(nowMs);
      const rows = raw
        .prepare(
          `SELECT * FROM decisions
           WHERE status = 'pending'
           ORDER BY updated_at DESC, created_at DESC`,
        )
        .all() as Record<string, unknown>[];
      return rows.map(rowToDecision);
    },

    appendMessage(input) {
      const createdAt = input.createdAt ?? clock.nowMs();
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
             kind, interval_ms, cron_expr, time_zone, next_run_at, enabled, only_on_workspace_change,
             probe_type, probe_config_json, last_workspace_digest, last_run_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             topic_id = excluded.topic_id,
             thread_id = excluded.thread_id,
             title = excluded.title,
             prompt = excluded.prompt,
             policy_json = excluded.policy_json,
             kind = excluded.kind,
             interval_ms = excluded.interval_ms,
             cron_expr = excluded.cron_expr,
             time_zone = excluded.time_zone,
             next_run_at = excluded.next_run_at,
             enabled = excluded.enabled,
             only_on_workspace_change = excluded.only_on_workspace_change,
             probe_type = excluded.probe_type,
             probe_config_json = excluded.probe_config_json,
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
          schedule.timeZone ?? null,
          schedule.nextRunAt,
          schedule.enabled ? 1 : 0,
          schedule.onlyOnWorkspaceChange ? 1 : 0,
          schedule.probeType ?? null,
          schedule.probeConfig ? JSON.stringify(schedule.probeConfig) : null,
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

  if (opts?.trackLifecycle !== false && serviceCreatedChannel.hasSubscribers) {
    serviceCreatedChannel.publish({
      close: () => db.close(),
      signal: closedController.signal,
      label: `KernelDb(${dbPath})`,
    });
  }

  return db;
}
