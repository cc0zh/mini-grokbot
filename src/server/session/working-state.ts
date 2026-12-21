import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CLOSED_ENTRY_INJECTION_MS,
  failsWorkingStateContentReview,
  type WorkingStateCommand,
  workingStateCloseReasonSchema,
  workingStateEntryIdSchema,
  workingStateKindSchema,
  workingStateScopeSchema,
  workingStateTextSchema,
  workingStateToolSchema,
} from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { escapePromptData, escapeXmlAttr } from "../infra/prompt-xml.js";
import { decodeText, encodeText, sqlEnumList, stmt } from "../infra/sql-primitives.js";
import type { SqliteDatabase, SqliteExecutor } from "../infra/sqlite-executor.js";
import type { Clock } from "../infra/timers.js";

const closeReasons = workingStateCloseReasonSchema.options;
const GLOBAL_CONSTRAINT_EXCERPT_TOKENS = 500;
export const FULL_BLOCK_LEDGER_TOKENS = 2_500;

const sourceMessageId = z.string().min(1);
const workingStateOperation = z.discriminatedUnion("op", [
  z
    .strictObject({
      op: z.literal("add"),
      kind: workingStateKindSchema,
      scope: workingStateScopeSchema.default("global"),
      text: workingStateTextSchema,
      replaces: workingStateTextSchema.nullish(),
      supersedes: workingStateEntryIdSchema.nullish(),
      expiresAtMs: z.int().positive().nullish(),
      sourceMessageId,
    })
    .refine(
      (op) =>
        (op.kind === "context_gap" || op.scope === "global") &&
        (op.kind === "correction" || op.replaces == null),
    ),
  z
    .strictObject({
      op: z.literal("close"),
      entryId: workingStateEntryIdSchema,
      reason: workingStateCloseReasonSchema,
      note: workingStateTextSchema.nullish(),
      sourceMessageId,
    })
    .refine((op) => op.reason === "done" || !!op.note),
]);

type WorkingStateOperation = z.infer<typeof workingStateOperation>;

export interface WorkingStateEntry {
  readonly id: string;
  readonly kind: z.infer<typeof workingStateKindSchema>;
  readonly scope: string;
  readonly text: string;
  readonly replaces: string | null;
  readonly supersedes: string | null;
  readonly status: "active" | "done" | "superseded";
  readonly closeReason: (typeof closeReasons)[number] | "expired" | null;
  readonly closeNote: string | null;
  readonly sourceMessageId: string;
  readonly author: "compactor" | "front" | "user";
  readonly inferred: boolean;
  readonly expiresAtMs: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkingStateDelta {
  readonly threadId: string;
  readonly batchId: string;
  readonly coveredMessageIds: readonly string[];
  /** Preserve invalid slots. Filtering before validation would renumber replay keys. */
  readonly operations: readonly unknown[];
}

export type WorkingStateDeltaDropReason =
  | "invalid"
  | "source-out-of-range"
  | "duplicate"
  | "target-not-active"
  | "content-review";

function isInjectedWorkingStateEntry(entry: WorkingStateEntry, nowMs: number) {
  if (entry.status === "active") return true;
  return (
    entry.status === "done" &&
    entry.closeReason !== "withdrawn" &&
    nowMs - Date.parse(entry.updatedAt) < CLOSED_ENTRY_INJECTION_MS
  );
}

const TRUNCATION_TIERS: readonly ((entry: WorkingStateEntry) => boolean)[] = [
  (e) => e.status !== "active",
  (e) => e.kind === "open_question",
  (e) => e.kind === "context_gap",
  () => true,
];

function entryLine(e: WorkingStateEntry) {
  const state = e.status === "active" ? "active" : `closed:${e.closeReason}`;
  const details = [
    `[msg:${e.sourceMessageId}] ${e.text}`,
    e.replaces ? `（已推翻原话 ${e.replaces}）` : "",
    e.closeNote ? `（${e.closeNote}）` : "",
  ].join("");
  return `<entry id="${escapeXmlAttr(e.id)}" kind="${e.kind}" scope="${escapeXmlAttr(e.scope)}" status="${state}">${escapePromptData(details)}</entry>`;
}

export function renderWorkingStateHeader(
  entries: readonly WorkingStateEntry[],
  nowMs: number,
  budgetTokens = FULL_BLOCK_LEDGER_TOKENS,
  topicId?: string | null,
) {
  const ordered = entries
    .filter(
      (e) =>
        isInjectedWorkingStateEntry(e, nowMs) &&
        (!topicId || e.scope === "global" || e.scope === `topic:${topicId}`),
    )
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const kept = new Map(ordered.map((e) => [e.id, entryLine(e)]));
  const render = () => {
    const truncated = ordered.length - kept.size;
    return [
      "<working-state>",
      ...kept.values(),
      ...(truncated ? [`<omitted count="${truncated}" />`] : []),
      "</working-state>",
    ].join("\n");
  };
  // Drop whole entries. Each line is charged once, then verify the fully
  // rendered fragment (including the omission marker) at the boundary.
  let estimate = [...kept.values()].reduce((n, line) => n + estimateTextTokens(`${line}\n`) - 1, 0);
  for (const tier of TRUNCATION_TIERS) {
    for (const entry of ordered) {
      if (!tier(entry)) continue;
      const line = kept.get(entry.id);
      if (!line) continue;
      if (estimate <= budgetTokens && estimateTextTokens(render()) <= budgetTokens) break;
      kept.delete(entry.id);
      estimate -= estimateTextTokens(`${line}\n`) - 1;
    }
  }
  const block = render();
  const text = estimateTextTokens(block) <= budgetTokens ? block : "";
  return {
    text,
    entryIds: [...kept.keys()],
    truncated: ordered.length - kept.size,
    tokens: estimateTextTokens(text),
  };
}

export function renderGlobalConstraintExcerpt(
  entries: readonly WorkingStateEntry[],
  maxTokens = GLOBAL_CONSTRAINT_EXCERPT_TOKENS,
) {
  const lines: string[] = [];
  const block = () => ["<global-constraints>", ...lines, "</global-constraints>"].join("\n");
  for (const entry of entries
    .filter((e) => e.kind === "constraint" && e.status === "active" && e.scope === "global")
    .reverse()
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    lines.push(`- ${escapePromptData(entry.text)}`);
    if (estimateTextTokens(block()) > maxTokens) lines.pop();
  }
  return lines.length ? block() : "";
}

export const WORKING_STATE_DDL = `
  CREATE TABLE IF NOT EXISTS working_state_entries (
    thread_id TEXT NOT NULL REFERENCES threads(id),
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (${sqlEnumList(workingStateKindSchema.options)})),
    text TEXT NOT NULL CHECK (json_type(text) = 'text'),
    replaces TEXT CHECK (replaces IS NULL OR (kind = 'correction' AND json_type(replaces) = 'text')),
    supersedes TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'done')),
    close_reason TEXT CHECK (close_reason IN (${sqlEnumList([...closeReasons, "expired"])})),
    close_note TEXT CHECK (close_note IS NULL OR json_type(close_note) = 'text'),
    source_message_id TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('compactor', 'front', 'user')),
    inferred INTEGER NOT NULL DEFAULT 1 CHECK (inferred IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global' CHECK (scope='global' OR (kind='context_gap' AND scope GLOB 'topic:?*')),
    expires_at_ms INTEGER,
    PRIMARY KEY (thread_id, id),
    FOREIGN KEY (thread_id, source_message_id) REFERENCES messages(thread_id, id),
    CHECK ((status = 'done') = (close_reason IS NOT NULL)),
    CHECK (status = 'done' OR close_note IS NULL)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS working_state_source ON working_state_entries(thread_id,kind,source_message_id);
  CREATE TABLE IF NOT EXISTS working_state_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    operation_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    operation_json TEXT NOT NULL CHECK (json_type(operation_json) = 'object'),
    created_at TEXT NOT NULL,
    UNIQUE (thread_id, operation_id),
    FOREIGN KEY (thread_id, source_message_id) REFERENCES messages(thread_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS working_state_by_thread ON working_state_events(thread_id, seq);

`;

export function migrateWorkingState(db: SqliteDatabase) {
  const columns = stmt(db, "PRAGMA table_info(working_state_entries)")
    .all()
    .map((r) => r.name)
    .join(",");
  if (
    columns !==
    "thread_id,id,kind,text,replaces,supersedes,status,close_reason,close_note,source_message_id,author,inferred,created_at,updated_at"
  )
    return;
  // M1's unique (source, kind) cannot represent two edits in a single live turn.
  db.exec(`ALTER TABLE working_state_entries RENAME TO working_state_v1;
    ${WORKING_STATE_DDL}
    INSERT INTO working_state_entries (${columns}) SELECT ${columns} FROM working_state_v1 ORDER BY rowid;
    DROP TABLE working_state_v1;`);
}

const updateOperation = z.strictObject({
  op: z.literal("update"),
  entryId: workingStateEntryIdSchema,
  text: workingStateTextSchema,
  replaces: workingStateTextSchema.optional(),
  sourceMessageId: z.string().min(1),
  expiresAtMs: z.int().positive().nullish(),
});

function blocked(op: WorkingStateOperation) {
  return (op.op === "close" ? [op.note] : [op.text, op.replaces]).some(
    (value) => value && failsWorkingStateContentReview(value),
  );
}

function operationFor(command: WorkingStateCommand, sourceMessageId: string) {
  const {
    action,
    kind,
    text,
    scope,
    replaces,
    reason,
    note,
    entry_id: entryId,
    expires_at,
  } = command;
  const expiresAtMs =
    expires_at === undefined ? undefined : expires_at ? Date.parse(expires_at) : null;
  if (command.status) return null;
  switch (action) {
    case "add":
      return entryId || reason || note
        ? null
        : { op: action, kind, text, replaces, scope, sourceMessageId, expiresAtMs };
    case "update":
      return kind || scope || reason || note
        ? null
        : { op: action, entryId, text, replaces, sourceMessageId, expiresAtMs };
    case "close":
      return kind || scope || text || replaces || expires_at !== undefined
        ? null
        : { op: action, entryId, reason, note, sourceMessageId };
    case "list":
      return null;
  }
}

export function createWorkingStateProjection(executor: SqliteExecutor, clock: Clock) {
  const { db } = executor;
  // Only the projection is mutable. Both live application and replay use this transition,
  // including the target of a correction (one operation, one event).
  function projectLedgerOperation(
    threadId: string,
    id: string,
    op: WorkingStateOperation,
    at: string,
    author: "compactor" | "front",
  ): WorkingStateDeltaDropReason | null {
    if (op.op === "close") {
      const result = stmt(
        db,
        `UPDATE working_state_entries
        SET status='done', close_reason=?, close_note=?, updated_at=?
        WHERE thread_id=? AND id=? AND status='active' AND (expires_at_ms IS NULL OR expires_at_ms>?)`,
      ).run(op.reason, op.note ? encodeText(op.note) : null, at, threadId, id, Date.parse(at));
      return result.changes ? null : "target-not-active";
    }
    if (
      !op.supersedes &&
      stmt(
        db,
        `SELECT 1 FROM working_state_entries
        WHERE thread_id=? AND kind=? AND source_message_id=? AND scope=? AND (text=? OR ?='compactor')`,
      ).get(threadId, op.kind, op.sourceMessageId, op.scope, encodeText(op.text), author)
    )
      return "duplicate";
    if (op.supersedes) {
      const target = stmt(
        db,
        `UPDATE working_state_entries SET status='superseded', updated_at=?
        WHERE thread_id=? AND id=? AND status='active' AND (expires_at_ms IS NULL OR expires_at_ms>?)`,
      ).run(at, threadId, op.supersedes, Date.parse(at));
      if (!target.changes) return "target-not-active";
    }
    stmt(
      db,
      `INSERT INTO working_state_entries
      (thread_id,id,kind,text,replaces,supersedes,status,source_message_id,author,inferred,created_at,updated_at,scope,expires_at_ms)
      VALUES (?,?,?,?,?,?,'active',?,?,?,?,?,?,?)`,
    ).run(
      threadId,
      id,
      op.kind,
      encodeText(op.text),
      op.kind === "correction" && op.replaces ? encodeText(op.replaces) : null,
      op.supersedes ?? null,
      op.sourceMessageId,
      author,
      Number(author === "compactor"),
      at,
      at,
      op.scope,
      op.expiresAtMs ?? null,
    );
    return null;
  }

  function rebuildWorkingState(threadId: string) {
    stmt(db, "DELETE FROM working_state_entries WHERE thread_id=?").run(threadId);
    const events = stmt(
      db,
      `SELECT e.* FROM working_state_events e
      JOIN session_live_messages m ON m.thread_id=e.thread_id AND m.id=e.source_message_id
      WHERE e.thread_id=? ORDER BY e.seq`,
    ).all(threadId);
    for (const event of events) {
      const { author, ...raw } = JSON.parse(String(event.operation_json));
      const parsed = workingStateOperation.safeParse(raw);
      if (!parsed.success || blocked(parsed.data)) continue;
      // If a target itself left this branch, dependent closes/replacements have no effect.
      projectLedgerOperation(
        threadId,
        String(event.entry_id),
        parsed.data,
        String(event.created_at),
        author === "front" ? "front" : "compactor",
      );
    }
  }

  function list(threadId: string): WorkingStateEntry[] {
    return stmt(db, "SELECT * FROM working_state_entries WHERE thread_id=? ORDER BY rowid")
      .all(threadId)
      .map((row): WorkingStateEntry => {
        const expired =
          row.status === "active" &&
          row.expires_at_ms != null &&
          Number(row.expires_at_ms) <= clock.nowMs();
        return {
          id: String(row.id),
          scope: String(row.scope),
          expiresAtMs: row.expires_at_ms == null ? null : Number(row.expires_at_ms),
          kind: row.kind as WorkingStateEntry["kind"],
          text: decodeText(row.text),
          replaces: row.replaces == null ? null : decodeText(row.replaces),
          supersedes: row.supersedes == null ? null : String(row.supersedes),
          status: expired ? "done" : (row.status as WorkingStateEntry["status"]),
          closeReason: expired ? "expired" : (row.close_reason as WorkingStateEntry["closeReason"]),
          closeNote: row.close_note == null ? null : decodeText(row.close_note),
          sourceMessageId: String(row.source_message_id),
          author: row.author as WorkingStateEntry["author"],
          inferred: Boolean(row.inferred),
          createdAt: String(row.created_at),
          updatedAt: expired
            ? new Date(Number(row.expires_at_ms)).toISOString()
            : String(row.updated_at),
        };
      })
      .filter(
        (e) =>
          ![e.text, e.replaces, e.closeNote].some((v) => v && failsWorkingStateContentReview(v)),
      );
  }

  function applyDelta(
    { threadId, batchId, coveredMessageIds, operations }: WorkingStateDelta,
    author: "compactor" | "front",
  ) {
    if (!batchId.trim()) throw new TypeError("batchId is required");
    return executor.transaction(() => {
      const covered = new Set(coveredMessageIds);
      const alreadyApplied = stmt(
        db,
        "SELECT 1 FROM working_state_events WHERE thread_id=? AND operation_id=?",
      );
      const live = stmt(db, "SELECT 1 FROM session_live_messages WHERE thread_id=? AND id=?");
      const insert = stmt(
        db,
        `INSERT INTO working_state_events
          (thread_id,operation_id,entry_id,source_message_id,operation_json,created_at)
          VALUES (?,?,?,?,?,?)`,
      );
      const at = new Date(clock.nowMs()).toISOString();
      const drops: Array<{ index: number; reason: WorkingStateDeltaDropReason }> = [];
      const entryIds: string[] = [];
      let replayed = 0;
      operations.forEach((raw, index) => {
        const operationId = `${batchId}:${index}`;
        if (alreadyApplied.get(threadId, operationId)) {
          replayed++;
          return;
        }
        const update = updateOperation.safeParse(raw);
        let candidate = raw;
        if (update.success) {
          const op = update.data;
          const target = list(threadId).find((e) => e.id === op.entryId && e.status === "active");
          if (!target) {
            drops.push({ index, reason: "target-not-active" });
            return;
          }
          candidate = {
            op: "add",
            kind: target.kind,
            scope: target.scope,
            text: op.text,
            replaces: op.replaces ?? target.replaces,
            supersedes: target.id,
            sourceMessageId: op.sourceMessageId,
            expiresAtMs: op.expiresAtMs === undefined ? target.expiresAtMs : op.expiresAtMs,
          };
        }
        const parsed = workingStateOperation.safeParse(candidate);
        if (!parsed.success) {
          const badSource = parsed.error.issues.some(
            (issue) => issue.path[0] === "sourceMessageId",
          );
          drops.push({ index, reason: badSource ? "source-out-of-range" : "invalid" });
          return;
        }
        const op = parsed.data;
        if (!covered.has(op.sourceMessageId) || !live.get(threadId, op.sourceMessageId)) {
          drops.push({ index, reason: "source-out-of-range" });
          return;
        }
        if (blocked(op)) {
          drops.push({ index, reason: "content-review" });
          return;
        }
        if (
          op.op === "add" &&
          ((op.expiresAtMs != null &&
            (op.expiresAtMs <= clock.nowMs() || op.expiresAtMs > 8640000000000000)) ||
            (op.scope !== "global" &&
              !stmt(db, "SELECT 1 FROM topics WHERE id=?").get(op.scope.slice(6))))
        ) {
          drops.push({ index, reason: "invalid" });
          return;
        }
        const id = op.op === "close" ? op.entryId : randomUUID();
        const reason = projectLedgerOperation(threadId, id, op, at, author);
        if (reason) {
          drops.push({ index, reason });
          return;
        }
        insert.run(
          threadId,
          operationId,
          id,
          op.sourceMessageId,
          JSON.stringify({ ...op, author }),
          at,
        );
        entryIds.push(id);
      });
      return { written: entryIds.length, entryIds, replayed, dropped: drops.length, drops };
    });
  }

  function forRun(threadId: string, runId: string, epoch: number) {
    return {
      execute(raw: WorkingStateCommand): {
        readonly ok: boolean;
        readonly code?: string;
        readonly [key: string]: unknown;
      } {
        return executor.transaction(() => {
          const run = stmt(
            db,
            `SELECT m.id FROM runs r JOIN threads t ON t.id=r.thread_id
          JOIN session_live_messages m ON m.thread_id=r.thread_id AND m.id=r.input_message_id
          WHERE t.id='secretary' AND t.id=? AND t.run_epoch=? AND r.id=? AND r.status='running'`,
          ).get(threadId, epoch, runId);
          if (!run) return { ok: false, code: "stale_epoch" };
          const parsed = workingStateToolSchema.safeParse(raw);
          if (!parsed.success) return { ok: false, code: "invalid" };
          const command = parsed.data;
          if (command.action === "list") {
            const entries = list(threadId).filter(
              (e) =>
                (command.status
                  ? e.status === command.status
                  : isInjectedWorkingStateEntry(e, clock.nowMs())) &&
                (!command.kind || command.kind === e.kind) &&
                (!command.scope || command.scope === e.scope),
            );
            const revision = Number(
              stmt(db, "SELECT max(seq) n FROM working_state_events WHERE thread_id=?").get(
                threadId,
              )?.n ?? 0,
            );
            return { ok: true, revision, entries };
          }
          const source = String(run.id);
          const delta = applyDelta(
            {
              threadId,
              batchId: randomUUID(),
              coveredMessageIds: [source],
              operations: [operationFor(command, source)],
            },
            "front",
          );
          if (delta.drops[0]) return { ok: false, code: delta.drops[0].reason };
          const entry = list(threadId).find((e) => e.id === delta.entryIds[0]);
          return { ok: true, ...entry };
        });
      },
    };
  }

  function withdrawals(threadId: string) {
    const rows = stmt(
      db,
      `SELECT e.seq,e.entry_id FROM working_state_events e
      JOIN threads t ON t.id=e.thread_id
      JOIN session_live_messages m ON m.thread_id=t.id AND m.id=e.source_message_id
      JOIN working_state_entries a ON a.thread_id=t.id AND a.id=e.entry_id
      WHERE t.id=? AND a.close_reason='withdrawn' AND json_extract(e.operation_json,'$.reason')='withdrawn'
        AND e.seq>COALESCE(json_extract(t.meta_json,'$.withdrawalsThrough'),0)
      ORDER BY e.seq LIMIT 32`,
    ).all(threadId);
    return { through: Number(rows.at(-1)?.seq ?? 0), ids: rows.map((row) => String(row.entry_id)) };
  }

  function acknowledgeWithdrawals(threadId: string, through: number) {
    if (through > 0)
      stmt(
        db,
        `UPDATE threads SET meta_json=json_set(meta_json,'$.withdrawalsThrough',?)
      WHERE id=? AND COALESCE(json_extract(meta_json,'$.withdrawalsThrough'),0)<?`,
      ).run(through, threadId, through);
  }

  const workingState = Object.freeze({
    list,
    forRun,
    withdrawals,
    acknowledgeWithdrawals,
    applyDelta: (delta: WorkingStateDelta) => applyDelta(delta, "compactor"),
  });
  return { workingState, rebuildWorkingState };
}
