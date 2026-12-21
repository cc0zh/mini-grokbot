import {
  CLOSED_ENTRY_INJECTION_MS,
  failsWorkingStateContentReview,
} from "../../shared/session-protocol.js";
import { decodeText, stmt } from "../infra/sql-primitives.js";
import type { SqliteDatabase } from "../infra/sqlite-executor.js";

export interface SettledMainlineTurnSlice {
  readonly steers: readonly { readonly id: string; readonly text: string }[];
  readonly role: "secretary" | "coworker";
  readonly human: boolean;
  readonly runId: string;
  readonly threadId: string;
  readonly inputMessageId: string;
  readonly assistantMessageId: string;
  readonly assistantMessageRowid: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolCount: number;
  readonly touchedFiles: readonly string[];
  readonly completedAt: string;
}

export interface SettledLedgerEntry {
  readonly id: string;
  readonly seq: number;
  readonly threadId: string;
  readonly sourceMessageId: string;
  readonly sourceText: string;
  readonly kind: "constraint" | "correction";
  readonly text: string;
  readonly replaces: string | null;
  readonly human: boolean;
  readonly active: boolean;
  readonly evidence: boolean;
}

export function queryHasForegroundActivity(db: SqliteDatabase): boolean {
  return Boolean(
    stmt(
      db,
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM runs WHERE status='running' OR active_exec_count>0)
      OR EXISTS(SELECT 1 FROM threads WHERE worker_state='running')
      OR EXISTS(SELECT 1 FROM session_mailbox WHERE signal_kind='human_turn')`,
    ).get(),
  );
}

export function querySettledTurns(
  db: SqliteDatabase,
  topicId: string | null,
): SettledMainlineTurnSlice[] {
  const rows = stmt(
    db,
    `SELECT u.position AS start,a.position AS finish,r.thread_id,r.id AS run_id,r.input_message_id,r.owner_kind,r.ended_at,
    u.sender_kind,u.text AS user_text,a.id AS assistant_message_id,a.message_rowid AS assistant_rowid,a.text AS assistant_text
    FROM runs r JOIN threads t ON t.id=r.thread_id
    JOIN session_live_messages u ON u.thread_id=t.id AND u.id=r.input_message_id
    JOIN session_live_messages a ON a.thread_id=t.id AND a.run_id=r.id
    WHERE r.status='completed' AND t.topic_id IS ? AND t.active_snapshot_id IS NULL
          AND (t.session_kind='coworker' OR (t.id='secretary' AND r.owner_kind='human'))
    ORDER BY a.message_rowid`,
  ).all(topicId);
  const steers = stmt(
    db,
    `SELECT m.id,m.text FROM session_live_messages m
    WHERE m.thread_id=? AND m.role='user' AND m.sender_kind='user'
    AND m.position>? AND m.position<? AND NOT EXISTS (
      SELECT 1 FROM runs other WHERE other.thread_id=m.thread_id AND other.input_message_id=m.id
    ) ORDER BY m.position`,
  );
  const receipts = stmt(
    db,
    "SELECT target_path FROM tool_receipts WHERE thread_id=? AND run_id=? AND ok=1 ORDER BY seq",
  );
  return rows.map((row) => {
    const threadId = String(row.thread_id);
    const runId = String(row.run_id);
    const tools = receipts.all(threadId, runId);
    return {
      threadId,
      runId,
      role: threadId === "secretary" ? "secretary" : "coworker",
      human: row.sender_kind === "user" && row.owner_kind === "human",
      steers: steers
        .all(threadId, Number(row.start), Number(row.finish))
        .map((s) => ({ id: String(s.id), text: decodeText(s.text) })),
      inputMessageId: String(row.input_message_id),
      assistantMessageId: String(row.assistant_message_id),
      assistantMessageRowid: Number(row.assistant_rowid),
      userText: decodeText(row.user_text),
      assistantText: decodeText(row.assistant_text),
      toolCount: tools.length,
      touchedFiles: [
        ...new Set(tools.map((t) => String(t.target_path ?? "").trim()).filter(Boolean)),
      ],
      completedAt: String(row.ended_at),
    };
  });
}

export function querySettledLedger(
  db: SqliteDatabase,
  topicId: string | null,
  nowMs: number,
): SettledLedgerEntry[] {
  const rows = stmt(
    db,
    `SELECT a.id,a.thread_id,a.source_message_id,a.text,a.replaces,a.kind,a.status,a.updated_at,a.expires_at_ms,
      MAX(e.seq) AS revision,origin.sender_kind,origin.text AS source_text
    FROM working_state_entries a JOIN threads t ON t.id=a.thread_id
    JOIN session_live_messages origin ON origin.thread_id=t.id AND origin.id=a.source_message_id
    JOIN runs r ON r.thread_id=t.id AND r.id=coalesce(origin.run_id,(
      SELECT run_id FROM session_live_messages WHERE thread_id=t.id AND role='assistant'
      AND position>origin.position ORDER BY position LIMIT 1))
    JOIN session_live_messages first ON first.thread_id=t.id AND first.id=r.input_message_id AND first.position<=origin.position
    JOIN session_live_messages reply ON reply.thread_id=t.id AND reply.run_id=r.id
    JOIN working_state_events e ON e.thread_id=t.id AND e.entry_id=a.id
    JOIN session_live_messages event_source ON event_source.thread_id=t.id AND event_source.id=e.source_message_id
    WHERE (t.id='secretary' OR (t.session_kind='coworker' AND t.topic_id=? AND t.active_snapshot_id IS NULL))
      AND (t.id!='secretary' OR r.owner_kind='human')
      AND a.kind IN ('constraint','correction') AND a.scope='global' AND a.status!='superseded'
      AND (a.close_reason IS NULL OR a.close_reason!='withdrawn')
      AND r.status='completed'
    GROUP BY t.id,a.id ORDER BY revision`,
  ).all(topicId);
  return rows.flatMap<SettledLedgerEntry>((row) => {
    const text = decodeText(row.text);
    const replaces = row.replaces === null ? null : decodeText(row.replaces);
    if (
      failsWorkingStateContentReview(text) ||
      (replaces && failsWorkingStateContentReview(replaces))
    )
      return [];
    const expired = row.expires_at_ms !== null && Number(row.expires_at_ms) <= nowMs;
    const recent = nowMs - Date.parse(String(row.updated_at)) < CLOSED_ENTRY_INJECTION_MS;
    const active = row.status === "active" && !expired;
    if (!active && !recent && !replaces) return [];
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      sourceMessageId: String(row.source_message_id),
      sourceText: decodeText(row.source_text),
      kind: row.kind === "constraint" ? "constraint" : "correction",
      text,
      replaces,
      seq: Number(row.revision),
      human: row.sender_kind === "user",
      active,
      evidence: active || (recent && !expired),
    };
  });
}
