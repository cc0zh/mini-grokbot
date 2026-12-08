import type { DatabaseSync } from "node:sqlite";
import type { DeskSendMessageResponse, UserMessage } from "../contracts/index.js";
import type { DeskQueuedUpdate } from "../orchestration/desk-types.js";
import { decodeText, encodeText } from "./storage-text.js";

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
  db.prepare(
    `INSERT INTO pending_user_queue (thread_id, submission_id, text, topic_id, message_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    input.threadId,
    input.submissionId,
    encodeText(input.text),
    input.topicId ?? null,
    JSON.stringify(input.message),
    nowIso(),
  );
}

export function shiftPendingUserMessage(
  db: DatabaseSync,
  threadId: string,
): QueuedUserMessageItem | null {
  const row = db
    .prepare(
      `SELECT id, thread_id, submission_id, text, topic_id, message_json
       FROM pending_user_queue
       WHERE thread_id = ?
       ORDER BY id ASC
       LIMIT 1`,
    )
    .get(threadId);
  if (!row) return null;
  db.prepare("DELETE FROM pending_user_queue WHERE id = ?").run(Number(row.id));
  const topicId = row.topic_id ? String(row.topic_id) : undefined;
  return {
    id: Number(row.id),
    threadId: String(row.thread_id),
    submissionId: String(row.submission_id),
    text: String(decodeText(row.text)),
    ...(topicId ? { topicId } : {}),
    message: JSON.parse(String(row.message_json)) as UserMessage,
  };
}

export function clearPendingUserQueue(db: DatabaseSync, threadId?: string): void {
  if (threadId) {
    db.prepare("DELETE FROM pending_user_queue WHERE thread_id = ?").run(threadId);
  } else {
    db.prepare("DELETE FROM pending_user_queue").run();
  }
}

export function getSteeredReceipt(
  db: DatabaseSync,
  threadId: string,
  submissionId: string,
): { text: string; response: DeskSendMessageResponse } | null {
  const row = db
    .prepare(
      `SELECT text, response_json FROM steered_receipts
       WHERE thread_id = ? AND submission_id = ?`,
    )
    .get(threadId, submissionId);
  if (!row) return null;
  return {
    text: String(decodeText(row.text)),
    response: JSON.parse(String(row.response_json)) as DeskSendMessageResponse,
  };
}

export function saveSteeredReceipt(
  db: DatabaseSync,
  threadId: string,
  submissionId: string,
  text: string,
  response: DeskSendMessageResponse,
): void {
  db.prepare(
    `INSERT INTO steered_receipts (thread_id, submission_id, text, response_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(thread_id, submission_id) DO UPDATE SET
       text = excluded.text,
       response_json = excluded.response_json,
       created_at = excluded.created_at`,
  ).run(threadId, submissionId, encodeText(text), JSON.stringify(response), nowIso());
}

export function upsertPendingUpdate(
  db: DatabaseSync,
  dedupKey: string,
  update: DeskQueuedUpdate,
): void {
  db.prepare(
    `INSERT INTO pending_updates (dedup_key, wake_secretary, payload_json, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(dedup_key) DO UPDATE SET
       wake_secretary = excluded.wake_secretary,
       payload_json = excluded.payload_json,
       created_at = excluded.created_at`,
  ).run(dedupKey, update.wakeSecretary ? 1 : 0, JSON.stringify(update), nowIso());
}

export function hasPendingUpdate(db: DatabaseSync, dedupKey: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM pending_updates WHERE dedup_key = ?").get(dedupKey));
}

export function listPendingUpdates(
  db: DatabaseSync,
): Array<{ dedupKey: string; update: DeskQueuedUpdate }> {
  return db
    .prepare("SELECT dedup_key, payload_json FROM pending_updates ORDER BY rowid ASC")
    .all()
    .map((row) => ({
      dedupKey: String(row.dedup_key),
      update: JSON.parse(String(row.payload_json)) as DeskQueuedUpdate,
    }));
}

export function hasWakePendingUpdates(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM pending_updates WHERE wake_secretary = 1 LIMIT 1").get(),
  );
}

export function deletePendingUpdate(db: DatabaseSync, dedupKey: string): void {
  db.prepare("DELETE FROM pending_updates WHERE dedup_key = ?").run(dedupKey);
}

export function clearPendingUpdates(db: DatabaseSync): void {
  db.prepare("DELETE FROM pending_updates").run();
}

export function getTakeoverBaseline(db: DatabaseSync, workerSessionId: string): string | null {
  const row = db
    .prepare("SELECT takeover_baseline_msg_id FROM worker_runtime_meta WHERE worker_session_id = ?")
    .get(workerSessionId);
  return row && row.takeover_baseline_msg_id != null ? String(row.takeover_baseline_msg_id) : null;
}

export function setTakeoverBaseline(
  db: DatabaseSync,
  workerSessionId: string,
  messageId: string | null,
): void {
  db.prepare(
    `INSERT INTO worker_runtime_meta (worker_session_id, takeover_baseline_msg_id, auto_retry_count, updated_at)
     VALUES (?, ?, 0, ?)
     ON CONFLICT(worker_session_id) DO UPDATE SET
       takeover_baseline_msg_id = excluded.takeover_baseline_msg_id,
       updated_at = excluded.updated_at`,
  ).run(workerSessionId, messageId, nowIso());
}

export function clearTakeoverBaseline(db: DatabaseSync, workerSessionId: string): void {
  db.prepare(
    `UPDATE worker_runtime_meta SET takeover_baseline_msg_id = NULL, updated_at = ?
     WHERE worker_session_id = ?`,
  ).run(nowIso(), workerSessionId);
}

export function getAutoRetryCount(db: DatabaseSync, workerSessionId: string): number {
  const row = db
    .prepare("SELECT auto_retry_count FROM worker_runtime_meta WHERE worker_session_id = ?")
    .get(workerSessionId);
  return row ? Number(row.auto_retry_count) : 0;
}

export function setAutoRetryCount(db: DatabaseSync, workerSessionId: string, count: number): void {
  db.prepare(
    `INSERT INTO worker_runtime_meta (worker_session_id, takeover_baseline_msg_id, auto_retry_count, updated_at)
     VALUES (?, NULL, ?, ?)
     ON CONFLICT(worker_session_id) DO UPDATE SET
       auto_retry_count = excluded.auto_retry_count,
       updated_at = excluded.updated_at`,
  ).run(workerSessionId, count, nowIso());
}

export function resetAllAutoRetryCounts(db: DatabaseSync): void {
  db.prepare("UPDATE worker_runtime_meta SET auto_retry_count = 0, updated_at = ?").run(nowIso());
}

export function getTopicFocusLease(db: DatabaseSync, topicId: string): number | null {
  const row = db
    .prepare("SELECT expires_at_ms FROM topic_focus_leases WHERE topic_id = ?")
    .get(topicId);
  return row ? Number(row.expires_at_ms) : null;
}

export function setTopicFocusLease(db: DatabaseSync, topicId: string, expiresAtMs: number): void {
  db.prepare(
    `INSERT INTO topic_focus_leases (topic_id, expires_at_ms)
     VALUES (?, ?)
     ON CONFLICT(topic_id) DO UPDATE SET expires_at_ms = excluded.expires_at_ms`,
  ).run(topicId, Math.trunc(expiresAtMs));
}

export function deleteTopicFocusLease(db: DatabaseSync, topicId: string): void {
  db.prepare("DELETE FROM topic_focus_leases WHERE topic_id = ?").run(topicId);
}
