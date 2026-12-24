import { randomUUID } from "node:crypto";
import type {
  ExecutionEvent,
  ExecutionEventType,
  ExecutionTraceSummary,
} from "../../shared/trace.js";
import { type Clock, systemClock } from "../infra/timers.js";

export const EXECUTION_EVENTS_TABLE = "execution_events";

export const EXECUTION_EVENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS execution_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  thread_id TEXT,
  run_id TEXT,
  decision_id TEXT,
  job_id TEXT,
  event_type TEXT NOT NULL,
  status TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER,
  error_code TEXT,
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(trace_id, seq)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_execution_events_trace_seq
  ON execution_events(trace_id, seq);
CREATE INDEX IF NOT EXISTS idx_execution_events_run_created
  ON execution_events(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_execution_events_thread_created
  ON execution_events(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_execution_events_created
  ON execution_events(created_at);
`;

export type TraceSqlInputValue = null | number | bigint | string | NodeJS.ArrayBufferView;

export interface TraceSqlStatement {
  all(...params: TraceSqlInputValue[]): Record<string, unknown>[];
  get(...params: TraceSqlInputValue[]): Record<string, unknown> | undefined;
  run(...params: TraceSqlInputValue[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
}

export interface TraceSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): TraceSqlStatement;
}

export interface ExecutionEventFilter {
  readonly traceId?: string | undefined;
  readonly runId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly jobId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface TracePruneOptions {
  readonly maxRows?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface RecordExecutionEventInput {
  readonly id?: string | undefined;
  readonly traceId: string;
  readonly spanId?: string | undefined;
  readonly parentSpanId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly decisionId?: string | null | undefined;
  readonly jobId?: string | null | undefined;
  readonly eventType: ExecutionEventType;
  readonly status?: string | null | undefined;
  readonly summary?: Record<string, unknown> | undefined;
  readonly durationMs?: number | null | undefined;
  readonly errorCode?: string | null | undefined;
  readonly createdAt?: number | undefined;
}

export interface CreateExecutionTraceStoreOptions {
  readonly terminalEventStatuses?: Readonly<Record<string, string>> | undefined;
}

export interface ExecutionTraceStore {
  init(): void;
  insertEvent(event: ExecutionEvent): ExecutionEvent;
  getMaxSeq(traceId: string): number;
  getTrace(traceId: string): ExecutionTraceSummary | null;
  findTraceIdByRunId(runId: string): string | null;
  listEvents(filter?: ExecutionEventFilter): ExecutionEvent[];
  prune(opts?: TracePruneOptions): number;
  registerTerminalEventStatuses?(mappings: Readonly<Record<string, string>>): void;
}

export interface CreateExecutionTraceRecorderOptions {
  readonly store: ExecutionTraceStore;
  readonly clock?: Clock | undefined;
  readonly maxRows?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly maxSummaryBytes?: number | undefined;
  readonly terminalEventStatuses?: Readonly<Record<string, string>> | undefined;
}

export interface ExecutionTraceRecorder {
  record(input: RecordExecutionEventInput): ExecutionEvent;
  getTrace(traceId: string): ExecutionTraceSummary | null;
  findTraceIdByRunId(runId: string): string | null;
  listEvents(filter?: ExecutionEventFilter): ExecutionEvent[];
  prune(opts?: TracePruneOptions): number;
  registerTerminalEventStatuses(mappings: Readonly<Record<string, string>>): void;
}

const DEFAULT_MAX_SUMMARY_BYTES = 1024;
const DEFAULT_MAX_STRING_CHARS = 240;
const MAX_SANITIZE_DEPTH = 8;
const MAX_ARRAY_ITEMS = 32;
const REDACTED_PLACEHOLDER = "[REDACTED]";
const SENSITIVE_KEY_RE = /(?:api[_-]?key|token|secret|password|authorization|cookie|credential)/i;

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
  "waiting_decision",
  "expired",
]);

const EVENT_TYPE_TERMINAL_STATUS: Readonly<Record<string, string>> = {
  "run.completed": "completed",
  "run.failed": "failed",
  "run.canceled": "canceled",
  "run.waiting_decision": "waiting_decision",
  "job.completed": "completed",
  "job.failed": "failed",
  "job.canceled": "canceled",
};

export function createTraceId(): string {
  return `tr_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

export function createSpanId(): string {
  return `sp_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function createEventId(): string {
  return `evt_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncateString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 3) return value.slice(0, Math.max(0, maxChars));
  let end = maxChars - 3;
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, Math.max(0, end))}...`;
}

function truncateStringByUtf8Bytes(value: string, maxUtf8Bytes: number): string {
  if (utf8ByteLength(value) <= maxUtf8Bytes) return value;
  if (maxUtf8Bytes <= 3) return "";
  const ellipsis = "...";
  const target = maxUtf8Bytes - ellipsis.length;
  let end = Math.min(value.length, target);
  while (end > 0) {
    let candidateEnd = end;
    const lastCode = value.charCodeAt(candidateEnd - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      candidateEnd -= 1;
    }
    const slice = value.slice(0, candidateEnd);
    if (utf8ByteLength(slice) <= target) {
      return `${slice}${ellipsis}`;
    }
    end = candidateEnd - 1;
  }
  return ellipsis;
}

function sanitizeValue(
  value: unknown,
  maxStringChars: number,
  depth: number,
  ancestors: Set<object>,
): unknown {
  if (value === null) return null;
  if (typeof value === "string") {
    return truncateString(value, maxStringChars);
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return truncateString(value.toString(), maxStringChars);
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: truncateString(value.name || "Error", maxStringChars),
      message: truncateString(value.message || "", maxStringChars),
    };
  }
  if (typeof value !== "object") return undefined;

  if (ancestors.has(value)) {
    return "[Circular]";
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return "[Truncated]";
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      const count = Math.min(value.length, MAX_ARRAY_ITEMS);
      for (let i = 0; i < count; i += 1) {
        const cleaned = sanitizeValue(value[i], maxStringChars, depth + 1, ancestors);
        out.push(cleaned === undefined ? null : cleaned);
      }
      if (value.length > MAX_ARRAY_ITEMS) {
        out.push(`...(+${value.length - MAX_ARRAY_ITEMS})`);
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED_PLACEHOLDER;
        continue;
      }
      const cleaned = sanitizeValue(entryVal, maxStringChars, depth + 1, ancestors);
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function fitSummaryWithinBytes(
  sanitized: Record<string, unknown>,
  limitBytes: number,
): Record<string, unknown> {
  if (utf8ByteLength(JSON.stringify(sanitized)) <= limitBytes) {
    return sanitized;
  }

  const markerObj: Record<string, unknown> = { _truncated: true };
  const markerBytes = utf8ByteLength(JSON.stringify(markerObj));
  if (limitBytes < markerBytes) {
    return {};
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(sanitized)) {
    const candidate = { ...out, [key]: val, _truncated: true };
    if (utf8ByteLength(JSON.stringify(candidate)) <= limitBytes) {
      out[key] = val;
      continue;
    }
    if (typeof val === "string") {
      const baseBytes = utf8ByteLength(JSON.stringify({ ...out, [key]: "", _truncated: true }));
      const available = limitBytes - baseBytes;
      if (available > 6) {
        const clipped = truncateStringByUtf8Bytes(val, available);
        const clippedCandidate = { ...out, [key]: clipped, _truncated: true };
        if (utf8ByteLength(JSON.stringify(clippedCandidate)) <= limitBytes) {
          out[key] = clipped;
        }
      }
    }
  }

  out._truncated = true;
  if (utf8ByteLength(JSON.stringify(out)) <= limitBytes) {
    return out;
  }
  return markerObj;
}

export function sanitizeTraceSummary(
  raw: Record<string, unknown> | undefined,
  maxBytes = DEFAULT_MAX_SUMMARY_BYTES,
): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const limit = Number.isFinite(maxBytes)
    ? Math.max(2, Math.floor(maxBytes))
    : DEFAULT_MAX_SUMMARY_BYTES;

  const primary = sanitizeValue(raw, DEFAULT_MAX_STRING_CHARS, 0, new Set<object>()) as Record<
    string,
    unknown
  >;
  if (utf8ByteLength(JSON.stringify(primary)) <= limit) {
    return primary;
  }

  // Try tighter string caps before dropping keys so small multi-key summaries remain intact.
  for (const tighterChars of [96, 48, 24]) {
    const tighter = sanitizeValue(raw, tighterChars, 0, new Set<object>()) as Record<
      string,
      unknown
    >;
    if (utf8ByteLength(JSON.stringify(tighter)) <= limit) {
      return tighter;
    }
  }

  return fitSummaryWithinBytes(primary, limit);
}

function parseSummaryJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function rowToExecutionEvent(row: Record<string, unknown>): ExecutionEvent {
  return {
    id: String(row.id),
    traceId: String(row.trace_id),
    spanId: String(row.span_id),
    parentSpanId:
      row.parent_span_id === null || row.parent_span_id === undefined
        ? null
        : String(row.parent_span_id),
    threadId: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
    runId: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    decisionId:
      row.decision_id === null || row.decision_id === undefined ? null : String(row.decision_id),
    jobId: row.job_id === null || row.job_id === undefined ? null : String(row.job_id),
    eventType: String(row.event_type),
    status: row.status === null || row.status === undefined ? null : String(row.status),
    summary: parseSummaryJson(row.summary_json),
    durationMs:
      row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    errorCode:
      row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    seq: Number(row.seq),
    createdAt: Number(row.created_at),
  };
}

function deriveTerminalStatus(
  events: readonly ExecutionEvent[],
  registeredTerminalStatuses?: ReadonlyMap<string, string>,
): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if (!evt) continue;
    if (evt.eventType.startsWith("run.") || evt.eventType.startsWith("job.")) {
      if (evt.status && TERMINAL_STATUSES.has(evt.status)) {
        return evt.status;
      }
      const mapped =
        EVENT_TYPE_TERMINAL_STATUS[evt.eventType] ?? registeredTerminalStatuses?.get(evt.eventType);
      if (mapped) return mapped;
      return null;
    }
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i];
    if (!evt) continue;
    if (evt.status && TERMINAL_STATUSES.has(evt.status)) {
      return evt.status;
    }
    const mapped =
      EVENT_TYPE_TERMINAL_STATUS[evt.eventType] ?? registeredTerminalStatuses?.get(evt.eventType);
    if (mapped) return mapped;
  }
  return null;
}

export function createExecutionTraceStore(
  rawDb: TraceSqliteDatabase,
  clock: Clock = systemClock,
  options?: CreateExecutionTraceStoreOptions,
): ExecutionTraceStore {
  let initialized = false;
  const registeredTerminalStatuses = new Map<string, string>();
  const registerMappings = (mappings: Readonly<Record<string, string>>) => {
    for (const [eventType, status] of Object.entries(mappings)) {
      if (eventType && status) {
        registeredTerminalStatuses.set(eventType, status);
      }
    }
  };
  if (options?.terminalEventStatuses) {
    registerMappings(options.terminalEventStatuses);
  }
  const ensureInit = () => {
    if (initialized) return;
    rawDb.exec(EXECUTION_EVENTS_SCHEMA_SQL);
    initialized = true;
  };

  return {
    init() {
      ensureInit();
    },

    registerTerminalEventStatuses(mappings: Readonly<Record<string, string>>) {
      registerMappings(mappings);
    },

    insertEvent(event: ExecutionEvent): ExecutionEvent {
      ensureInit();
      const normalizedDuration =
        event.durationMs !== null && Number.isFinite(event.durationMs)
          ? Math.max(0, Math.round(event.durationMs))
          : null;
      const normalizedSeq = Math.floor(event.seq);
      const normalizedCreatedAt = Math.floor(event.createdAt);

      rawDb
        .prepare(
          `INSERT INTO execution_events (
             id, trace_id, span_id, parent_span_id, thread_id, run_id,
             decision_id, job_id, event_type, status, summary_json,
             duration_ms, error_code, seq, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.id,
          event.traceId,
          event.spanId,
          event.parentSpanId,
          event.threadId,
          event.runId,
          event.decisionId,
          event.jobId,
          event.eventType,
          event.status,
          JSON.stringify(event.summary ?? {}),
          normalizedDuration,
          event.errorCode,
          normalizedSeq,
          normalizedCreatedAt,
        );

      return {
        ...event,
        durationMs: normalizedDuration,
        seq: normalizedSeq,
        createdAt: normalizedCreatedAt,
      };
    },

    getMaxSeq(traceId: string): number {
      ensureInit();
      const row = rawDb
        .prepare("SELECT MAX(seq) AS max_seq FROM execution_events WHERE trace_id = ?")
        .get(traceId);
      const val = row?.max_seq;
      return val === null || val === undefined ? 0 : Number(val);
    },

    getTrace(traceId: string): ExecutionTraceSummary | null {
      ensureInit();
      const rows = rawDb
        .prepare(
          `SELECT * FROM execution_events
           WHERE trace_id = ?
           ORDER BY seq ASC, created_at ASC`,
        )
        .all(traceId);
      if (rows.length === 0) return null;

      const events = rows.map(rowToExecutionEvent);
      let startedAt = events[0]?.createdAt ?? 0;
      let endedAt = startedAt;
      for (const evt of events) {
        if (evt.createdAt < startedAt) startedAt = evt.createdAt;
        if (evt.createdAt > endedAt) endedAt = evt.createdAt;
      }

      return {
        traceId,
        eventCount: events.length,
        startedAt,
        endedAt,
        totalDurationMs: Math.max(0, endedAt - startedAt),
        terminalStatus: deriveTerminalStatus(events, registeredTerminalStatuses),
        events,
      };
    },

    findTraceIdByRunId(runId: string): string | null {
      ensureInit();
      const row = rawDb
        .prepare(
          `SELECT trace_id FROM execution_events
           WHERE run_id = ?
           ORDER BY created_at DESC, seq DESC
           LIMIT 1`,
        )
        .get(runId);
      return row?.trace_id === null || row?.trace_id === undefined ? null : String(row.trace_id);
    },

    listEvents(filter?: ExecutionEventFilter): ExecutionEvent[] {
      ensureInit();
      const clauses: string[] = [];
      const params: TraceSqlInputValue[] = [];

      if (filter?.traceId !== undefined) {
        clauses.push("trace_id = ?");
        params.push(filter.traceId);
      }
      if (filter?.runId !== undefined) {
        clauses.push("run_id = ?");
        params.push(filter.runId);
      }
      if (filter?.threadId !== undefined) {
        clauses.push("thread_id = ?");
        params.push(filter.threadId);
      }
      if (filter?.jobId !== undefined) {
        clauses.push("job_id = ?");
        params.push(filter.jobId);
      }

      if (filter?.limit !== undefined) {
        if (!Number.isFinite(filter.limit) || filter.limit <= 0) {
          return [];
        }
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const orderSql =
        filter?.traceId !== undefined
          ? "ORDER BY seq ASC, created_at ASC"
          : "ORDER BY created_at ASC, seq ASC";
      const limitSql = filter?.limit !== undefined ? "LIMIT ?" : "";
      if (filter?.limit !== undefined) {
        params.push(Math.floor(filter.limit));
      }

      const rows = rawDb
        .prepare(`SELECT * FROM execution_events ${whereSql} ${orderSql} ${limitSql}`)
        .all(...params);
      return rows.map(rowToExecutionEvent);
    },

    prune(opts?: TracePruneOptions): number {
      ensureInit();
      const nowMs = opts?.nowMs ?? clock.nowMs();
      let deleted = 0;

      if (opts?.maxAgeMs !== undefined && Number.isFinite(opts.maxAgeMs)) {
        const cutoff = Math.floor(nowMs - Math.max(0, opts.maxAgeMs));
        const res = rawDb.prepare("DELETE FROM execution_events WHERE created_at < ?").run(cutoff);
        deleted += Number(res.changes);
      }

      if (opts?.maxRows !== undefined && Number.isFinite(opts.maxRows)) {
        const keep = Math.max(0, Math.floor(opts.maxRows));
        if (keep === 0) {
          const res = rawDb.prepare("DELETE FROM execution_events").run();
          deleted += Number(res.changes);
        } else {
          const res = rawDb
            .prepare(
              `DELETE FROM execution_events
               WHERE id NOT IN (
                 SELECT id FROM execution_events
                 ORDER BY created_at DESC, seq DESC, rowid DESC
                 LIMIT ?
               )`,
            )
            .run(keep);
          deleted += Number(res.changes);
        }
      }

      return deleted;
    },
  };
}

export function createExecutionTraceRecorder(
  options: CreateExecutionTraceRecorderOptions,
): ExecutionTraceRecorder {
  const { store } = options;
  const clock = options.clock ?? systemClock;
  const maxSummaryBytes = options.maxSummaryBytes ?? DEFAULT_MAX_SUMMARY_BYTES;
  const lastSeqByTrace = new Map<string, number>();
  if (options.terminalEventStatuses) {
    store.registerTerminalEventStatuses?.(options.terminalEventStatuses);
  }

  return {
    registerTerminalEventStatuses(mappings: Readonly<Record<string, string>>) {
      store.registerTerminalEventStatuses?.(mappings);
    },
    record(input: RecordExecutionEventInput): ExecutionEvent {
      const dbMaxSeq = store.getMaxSeq(input.traceId);
      const cachedSeq = lastSeqByTrace.get(input.traceId) ?? 0;
      const nextSeq = Math.max(dbMaxSeq, cachedSeq) + 1;

      const event: ExecutionEvent = {
        id: input.id ?? createEventId(),
        traceId: input.traceId,
        spanId: input.spanId ?? createSpanId(),
        parentSpanId: input.parentSpanId ?? null,
        threadId: input.threadId ?? null,
        runId: input.runId ?? null,
        decisionId: input.decisionId ?? null,
        jobId: input.jobId ?? null,
        eventType: input.eventType,
        status: input.status ?? null,
        summary: sanitizeTraceSummary(input.summary, maxSummaryBytes),
        durationMs:
          input.durationMs !== undefined && input.durationMs !== null ? input.durationMs : null,
        errorCode: input.errorCode ?? null,
        seq: nextSeq,
        createdAt: input.createdAt ?? clock.nowMs(),
      };

      const saved = store.insertEvent(event);
      lastSeqByTrace.set(input.traceId, saved.seq);
      return saved;
    },

    getTrace(traceId: string): ExecutionTraceSummary | null {
      return store.getTrace(traceId);
    },

    findTraceIdByRunId(runId: string): string | null {
      return store.findTraceIdByRunId(runId);
    },

    listEvents(filter?: ExecutionEventFilter): ExecutionEvent[] {
      return store.listEvents(filter);
    },

    prune(opts?: TracePruneOptions): number {
      const effectiveMaxRows = opts?.maxRows ?? options.maxRows;
      const effectiveMaxAgeMs = opts?.maxAgeMs ?? options.maxAgeMs;
      const effectiveNowMs = opts?.nowMs ?? clock.nowMs();
      return store.prune({
        ...(effectiveMaxRows !== undefined ? { maxRows: effectiveMaxRows } : {}),
        ...(effectiveMaxAgeMs !== undefined ? { maxAgeMs: effectiveMaxAgeMs } : {}),
        nowMs: effectiveNowMs,
      });
    },
  };
}
