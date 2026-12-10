import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type Message,
  messageSchema,
  type StandaloneSession,
  standaloneSessionSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

export function standaloneFromRow(row: Row): StandaloneSession {
  const decodedSummary =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return standaloneSessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "standalone",
    topicId: row.topic_id ?? null,
    parentThreadId: row.parent_thread_id ?? null,
    workerState: null,
    handoffSummary: decodedSummary.length > 0 ? decodedSummary : null,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export function createStandaloneSessionRow(
  db: DatabaseSync,
  input: {
    id?: string;
    name?: string;
    topicId?: string | null;
    parentThreadId?: string | null;
    handoffSummary?: string | null;
  },
): StandaloneSession {
  const ts = nowIso();
  const session = standaloneSessionSchema.parse({
    id: input.id ?? randomUUID(),
    name: input.name?.trim() || "独立会话",
    sessionKind: "standalone",
    topicId: input.topicId ?? null,
    parentThreadId: input.parentThreadId ?? null,
    workerState: null,
    handoffSummary: input.handoffSummary ?? null,
    archivedAt: null,
    createdAt: ts,
    updatedAt: ts,
  });
  db.prepare(
    `INSERT INTO threads (
       id, name, session_kind, topic_id, parent_thread_id, worker_state,
       last_receipt_json, handoff_summary, handoff_boundary_msg_id, archived_at, created_at, updated_at
     ) VALUES (?, ?, 'standalone', ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?)`,
  ).run(
    session.id,
    session.name,
    session.topicId,
    session.parentThreadId,
    encodeText(session.handoffSummary ?? ""),
    ts,
    ts,
  );
  return session;
}

export function getStandaloneSessionRow(
  db: DatabaseSync,
  threadId: string,
): StandaloneSession | null {
  const row = db
    .prepare("SELECT * FROM threads WHERE id = ? AND session_kind = 'standalone'")
    .get(threadId);
  return row ? standaloneFromRow(row) : null;
}

export function listStandaloneSessionRows(db: DatabaseSync): StandaloneSession[] {
  return db
    .prepare(
      "SELECT * FROM threads WHERE session_kind = 'standalone' AND archived_at IS NULL ORDER BY updated_at DESC, rowid DESC",
    )
    .all()
    .map(standaloneFromRow);
}

export function setThreadHandoffBoundary(
  db: DatabaseSync,
  threadId: string,
  handoffSummary: string,
  boundaryMsgId: string | null,
): void {
  const ts = nowIso();
  db.prepare(
    `UPDATE threads
     SET handoff_summary = ?, handoff_boundary_msg_id = ?, updated_at = ?
     WHERE id = ?`,
  ).run(encodeText(handoffSummary), boundaryMsgId, ts, threadId);
}

export function clearThreadHandoffBoundary(db: DatabaseSync, threadId: string): void {
  setThreadHandoffBoundary(db, threadId, "", null);
}

export function archiveStandaloneSessionRow(db: DatabaseSync, threadId: string): void {
  const ts = nowIso();
  db.prepare("UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?").run(
    ts,
    ts,
    threadId,
  );
}

export function getThreadHandoffContext(
  db: DatabaseSync,
  threadId: string,
): { handoffSummary: string | null; boundaryMsgId: string | null } {
  const row = db
    .prepare("SELECT handoff_summary, handoff_boundary_msg_id FROM threads WHERE id = ?")
    .get(threadId);
  if (!row) return { handoffSummary: null, boundaryMsgId: null };
  return {
    handoffSummary:
      row.handoff_summary !== null && row.handoff_summary !== undefined
        ? String(decodeText(row.handoff_summary))
        : null,
    boundaryMsgId: row.handoff_boundary_msg_id ? String(row.handoff_boundary_msg_id) : null,
  };
}

export function resolveLiveTargetSessionId(
  db: DatabaseSync,
  targetSessionId: string | null | undefined,
): string {
  if (!targetSessionId || targetSessionId === "secretary") return "secretary";
  let cursor: string | null = targetSessionId;
  for (let hop = 0; hop < 8 && cursor; hop += 1) {
    const row = db
      .prepare("SELECT id, session_kind, archived_at FROM threads WHERE id = ?")
      .get(cursor);
    if (row?.session_kind !== "standalone") return "secretary";
    if (!row.archived_at) return String(row.id);
    const child: Row | undefined = db
      .prepare(
        "SELECT id FROM threads WHERE session_kind = 'standalone' AND parent_thread_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(cursor);
    cursor = child ? String(child.id) : null;
  }
  return "secretary";
}

export function listMessagesSinceHandoffBoundary(db: DatabaseSync, threadId: string): Message[] {
  const { boundaryMsgId } = getThreadHandoffContext(db, threadId);
  let minPos = 0;
  if (boundaryMsgId) {
    const posRow = db
      .prepare("SELECT position FROM messages WHERE thread_id = ? AND id = ?")
      .get(threadId, boundaryMsgId);
    if (posRow) {
      minPos = Number(posRow.position ?? 0);
    }
  }
  return db
    .prepare(
      "SELECT id, text, created_at, bot_id, run_id FROM messages WHERE thread_id = ? AND position > ? ORDER BY position",
    )
    .all(threadId, minPos)
    .map((row) =>
      messageSchema.parse({
        id: row.id,
        text: decodeText(row.text),
        createdAt: row.created_at,
        ...(row.bot_id
          ? { author: "bot" as const, botId: row.bot_id, runId: row.run_id }
          : { author: "user" as const }),
      }),
    );
}
