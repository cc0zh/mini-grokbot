import type { DatabaseSync } from "node:sqlite";
import type { FrozenSessionL1Memory, Message } from "../contracts/index.js";
import {
  messageFromRow,
  parseRawThreadMeta,
  type Row,
  type StoredThreadMetaJson,
} from "./row-mappers.js";
import { threadMutations } from "./session-store.js";
import { decodeText, stmt } from "./sql-primitives.js";

const nowIso = () => new Date().toISOString();

export interface ThreadExecutionConfig {
  readonly verifyCommand: string | null;
  readonly writeScope: readonly string[] | null;
  readonly subagentMode: "scout" | "subworker" | null;
}

export function getThreadExecutionConfig(
  db: DatabaseSync,
  threadId: string,
): ThreadExecutionConfig {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) {
    return { verifyCommand: null, writeScope: null, subagentMode: null };
  }
  const parsed = parseRawThreadMeta(row);
  const verifyCommand =
    typeof parsed.verifyCommand === "string" && parsed.verifyCommand.trim().length > 0
      ? parsed.verifyCommand.trim()
      : null;
  const writeScope = Array.isArray(parsed.writeScope)
    ? parsed.writeScope.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : null;
  const subagentMode =
    parsed.subagentMode === "scout" || parsed.subagentMode === "subworker"
      ? parsed.subagentMode
      : null;
  return {
    verifyCommand,
    writeScope: writeScope && writeScope.length > 0 ? writeScope : null,
    subagentMode,
  };
}

export function setThreadExecutionConfig(
  db: DatabaseSync,
  threadId: string,
  patch: {
    verifyCommand?: string | null;
    writeScope?: readonly string[] | null;
    subagentMode?: "scout" | "subworker" | null;
  },
): void {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return;
  const current: StoredThreadMetaJson = parseRawThreadMeta(row);
  if (patch.verifyCommand !== undefined) {
    current.verifyCommand = patch.verifyCommand?.trim() || null;
  }
  if (patch.writeScope !== undefined) {
    current.writeScope = patch.writeScope ? [...patch.writeScope] : [];
  }
  if (patch.subagentMode !== undefined) {
    if (patch.subagentMode) current.subagentMode = patch.subagentMode;
    else delete current.subagentMode;
  }
  threadMutations.updateMetaJsonOnly(db, threadId, JSON.stringify(current), nowIso());
}

export function setThreadHandoffBoundary(
  db: DatabaseSync,
  threadId: string,
  handoffSummary: string,
  boundaryMsgId: string | null,
): void {
  threadMutations.setHandoffBoundary(db, threadId, handoffSummary, boundaryMsgId, nowIso());
}

export function clearThreadHandoffBoundary(db: DatabaseSync, threadId: string): void {
  setThreadHandoffBoundary(db, threadId, "", null);
}

export function getThreadHandoffContext(
  db: DatabaseSync,
  threadId: string,
): { handoffSummary: string | null; boundaryMsgId: string | null } {
  const row = db
    .prepare("SELECT handoff_summary, handoff_boundary_msg_id FROM threads WHERE id = ?")
    .get(threadId);
  if (!row) return { handoffSummary: null, boundaryMsgId: null };
  const raw =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return {
    handoffSummary: raw.length > 0 ? raw : null,
    boundaryMsgId: row.handoff_boundary_msg_id ? String(row.handoff_boundary_msg_id) : null,
  };
}

export function resolveLiveTargetSessionId(
  db: DatabaseSync,
  targetSessionId: string | null | undefined,
): string {
  if (!targetSessionId || targetSessionId === "secretary") return "secretary";
  const row = db
    .prepare("SELECT id, session_kind, dismissed_at FROM threads WHERE id = ?")
    .get(targetSessionId);
  if (!row) return "secretary";
  if (row.session_kind === "coworker" && row.dismissed_at === null) {
    return String(row.id);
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
  return stmt(
    db,
    "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? AND position > ? ORDER BY position",
  )
    .all(threadId, minPos)
    .map(messageFromRow);
}

export function getThreadFrozenL1Memory(
  db: DatabaseSync,
  threadId: string,
): FrozenSessionL1Memory | null {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return null;
  const parsed = parseRawThreadMeta(row);
  if (!parsed.frozenL1Memory || !Array.isArray(parsed.frozenL1Memory.items)) return null;
  return parsed.frozenL1Memory;
}

export function setThreadFrozenL1Memory(
  db: DatabaseSync,
  threadId: string,
  frozen: FrozenSessionL1Memory | null,
): void {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return;
  const { frozenL1Memory: _prev, ...rest } = parseRawThreadMeta(row);
  const next: StoredThreadMetaJson = frozen ? { ...rest, frozenL1Memory: frozen } : rest;
  threadMutations.updateMetaJsonOnly(db, threadId, JSON.stringify(next), nowIso());
}
