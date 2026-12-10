import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DeskSendMessageResponse, UserMessage } from "../contracts/index.js";
import type { DeskQueuedUpdate } from "../orchestration/desk-types.js";
import { decodeText, encodeText, stmt } from "./storage-text.js";

export interface QueuedUserMessageItem {
  id: number;
  threadId: string;
  submissionId: string;
  text: string;
  topicId?: string;
  message: UserMessage;
}

const nowIso = () => new Date().toISOString();

export function enqueuePendingUserMessage(
  db: DatabaseSync,
  input: {
    threadId: string;
    submissionId: string;
    text: string;
    topicId?: string;
    message: UserMessage;
  },
): void {
  stmt(
    db,
    `INSERT INTO runtime_queue (queue_kind, scope_key, item_key, flag, text, payload_json, created_at)
     VALUES ('user_queue', ?, ?, 0, ?, ?, ?)`,
  ).run(
    input.threadId,
    `${input.submissionId}:${randomUUID().slice(0, 8)}`,
    encodeText(input.text),
    JSON.stringify({
      submissionId: input.submissionId,
      ...(input.topicId ? { topicId: input.topicId } : {}),
      message: input.message,
    }),
    nowIso(),
  );
}

export function shiftPendingUserMessage(
  db: DatabaseSync,
  threadId: string,
): QueuedUserMessageItem | null {
  const row = stmt(
    db,
    `SELECT id, scope_key, text, payload_json
     FROM runtime_queue
     WHERE queue_kind = 'user_queue' AND scope_key = ?
     ORDER BY id ASC LIMIT 1`,
  ).get(threadId);
  if (!row) return null;
  stmt(db, "DELETE FROM runtime_queue WHERE id = ?").run(Number(row.id));
  const payload = JSON.parse(String(row.payload_json)) as {
    submissionId: string;
    topicId?: string;
    message: UserMessage;
  };
  return {
    id: Number(row.id),
    threadId: String(row.scope_key),
    submissionId: payload.submissionId,
    text: String(decodeText(row.text)),
    ...(payload.topicId ? { topicId: payload.topicId } : {}),
    message: payload.message,
  };
}

export function clearPendingUserQueue(db: DatabaseSync, threadId?: string): void {
  if (threadId) {
    stmt(db, "DELETE FROM runtime_queue WHERE queue_kind = 'user_queue' AND scope_key = ?").run(
      threadId,
    );
  } else {
    stmt(db, "DELETE FROM runtime_queue WHERE queue_kind = 'user_queue'").run();
  }
}

export function getSteeredReceipt(
  db: DatabaseSync,
  threadId: string,
  submissionId: string,
): { text: string; response: DeskSendMessageResponse } | null {
  const row = stmt(
    db,
    `SELECT text, payload_json FROM runtime_queue
     WHERE queue_kind = 'steered_receipt' AND scope_key = ? AND item_key = ?`,
  ).get(threadId, submissionId);
  if (!row) return null;
  return {
    text: String(decodeText(row.text)),
    response: JSON.parse(String(row.payload_json)) as DeskSendMessageResponse,
  };
}

export function saveSteeredReceipt(
  db: DatabaseSync,
  threadId: string,
  submissionId: string,
  text: string,
  response: DeskSendMessageResponse,
): void {
  stmt(
    db,
    `INSERT INTO runtime_queue (queue_kind, scope_key, item_key, flag, text, payload_json, created_at)
     VALUES ('steered_receipt', ?, ?, 0, ?, ?, ?)
     ON CONFLICT(queue_kind, scope_key, item_key) DO UPDATE SET
       text = excluded.text, payload_json = excluded.payload_json, created_at = excluded.created_at`,
  ).run(threadId, submissionId, encodeText(text), JSON.stringify(response), nowIso());
}

export function upsertPendingUpdate(
  db: DatabaseSync,
  dedupKey: string,
  update: DeskQueuedUpdate,
): void {
  stmt(
    db,
    `INSERT INTO runtime_queue (queue_kind, scope_key, item_key, flag, text, payload_json, created_at)
     VALUES ('pending_update', 'desk', ?, ?, ?, ?, ?)
     ON CONFLICT(queue_kind, scope_key, item_key) DO UPDATE SET
       flag = excluded.flag, payload_json = excluded.payload_json, created_at = excluded.created_at`,
  ).run(dedupKey, update.wakeSecretary ? 1 : 0, encodeText(""), JSON.stringify(update), nowIso());
}

export function hasPendingUpdate(db: DatabaseSync, dedupKey: string): boolean {
  return Boolean(
    stmt(
      db,
      "SELECT 1 FROM runtime_queue WHERE queue_kind = 'pending_update' AND scope_key = 'desk' AND item_key = ?",
    ).get(dedupKey),
  );
}

export function listPendingUpdates(
  db: DatabaseSync,
): Array<{ dedupKey: string; update: DeskQueuedUpdate }> {
  return stmt(
    db,
    "SELECT item_key, payload_json FROM runtime_queue WHERE queue_kind = 'pending_update' ORDER BY id ASC",
  )
    .all()
    .map((row) => ({
      dedupKey: String(row.item_key),
      update: JSON.parse(String(row.payload_json)) as DeskQueuedUpdate,
    }));
}

export function hasWakePendingUpdates(db: DatabaseSync): boolean {
  return Boolean(
    stmt(
      db,
      "SELECT 1 FROM runtime_queue WHERE queue_kind = 'pending_update' AND flag = 1 LIMIT 1",
    ).get(),
  );
}

export function deletePendingUpdate(db: DatabaseSync, dedupKey: string): void {
  stmt(
    db,
    "DELETE FROM runtime_queue WHERE queue_kind = 'pending_update' AND scope_key = 'desk' AND item_key = ?",
  ).run(dedupKey);
}

export function clearPendingUpdates(db: DatabaseSync): void {
  stmt(db, "DELETE FROM runtime_queue WHERE queue_kind = 'pending_update'").run();
}

export function getTakeoverBaseline(db: DatabaseSync, workerSessionId: string): string | null {
  const row = stmt(db, "SELECT takeover_baseline_msg_id FROM threads WHERE id = ?").get(
    workerSessionId,
  );
  return row && row.takeover_baseline_msg_id != null ? String(row.takeover_baseline_msg_id) : null;
}

export function setTakeoverBaseline(
  db: DatabaseSync,
  workerSessionId: string,
  messageId: string | null,
): void {
  stmt(db, "UPDATE threads SET takeover_baseline_msg_id = ?, updated_at = ? WHERE id = ?").run(
    messageId,
    nowIso(),
    workerSessionId,
  );
}

export function clearTakeoverBaseline(db: DatabaseSync, workerSessionId: string): void {
  setTakeoverBaseline(db, workerSessionId, null);
}

export function getAutoRetryCount(db: DatabaseSync, workerSessionId: string): number {
  const row = stmt(db, "SELECT auto_retry_count FROM threads WHERE id = ?").get(workerSessionId);
  return row ? Number(row.auto_retry_count ?? 0) : 0;
}

export function setAutoRetryCount(db: DatabaseSync, workerSessionId: string, count: number): void {
  stmt(db, "UPDATE threads SET auto_retry_count = ?, updated_at = ? WHERE id = ?").run(
    count,
    nowIso(),
    workerSessionId,
  );
}

export function resetAllAutoRetryCounts(db: DatabaseSync): void {
  stmt(db, "UPDATE threads SET auto_retry_count = 0, updated_at = ?").run(nowIso());
}

export function getTopicFocusLease(db: DatabaseSync, topicId: string): number | null {
  const row = stmt(db, "SELECT focus_expires_at_ms FROM topics WHERE id = ?").get(topicId);
  return row && row.focus_expires_at_ms != null ? Number(row.focus_expires_at_ms) : null;
}

export function setTopicFocusLease(db: DatabaseSync, topicId: string, expiresAtMs: number): void {
  stmt(db, "UPDATE topics SET focus_expires_at_ms = ? WHERE id = ?").run(
    Math.trunc(expiresAtMs),
    topicId,
  );
}

export function deleteTopicFocusLease(db: DatabaseSync, topicId: string): void {
  stmt(db, "UPDATE topics SET focus_expires_at_ms = NULL WHERE id = ?").run(topicId);
}

export function listWorkerThreadIdsByTopic(db: DatabaseSync, topicId: string): string[] {
  return stmt(
    db,
    "SELECT id FROM threads WHERE session_kind = 'worker' AND topic_id = ? ORDER BY rowid ASC",
  )
    .all(topicId)
    .map((row) => String(row.id));
}

export function getThreadEpoch(db: DatabaseSync, threadId: string): number {
  const row = stmt(db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
  return row ? Number(row.run_epoch ?? 0) : 0;
}

export function bumpThreadEpoch(db: DatabaseSync, threadId: string): number {
  const row = stmt(
    db,
    "UPDATE threads SET run_epoch = run_epoch + 1, updated_at = ? WHERE id = ? RETURNING run_epoch",
  ).get(nowIso(), threadId);
  return row ? Number(row.run_epoch ?? 0) : 0;
}

export function isThreadEpochCurrent(
  db: DatabaseSync,
  threadId: string,
  expectedEpoch: number,
): boolean {
  const row = stmt(db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
  if (!row) return false;
  return Number(row.run_epoch ?? 0) === expectedEpoch;
}

export type FencedCommitResult<T> =
  | { committed: true; value: T }
  | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number };

export function runFencedCommit<T>(
  db: DatabaseSync,
  threadId: string,
  expectedEpoch: number,
  operation: () => T,
): FencedCommitResult<T> {
  const row = stmt(db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
  const actualEpoch = row ? Number(row.run_epoch ?? 0) : -1;
  if (actualEpoch !== expectedEpoch) {
    return { committed: false, code: "stale_epoch", expectedEpoch, actualEpoch };
  }
  return { committed: true, value: operation() };
}
