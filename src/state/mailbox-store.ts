import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DeskQueuedUpdate, DeskSendMessageResponse, UserMessage } from "../contracts/index.js";
import { threadMutations } from "./session-store.js";
import { decodeText, encodeText, nowIso, stmt } from "./sql-primitives.js";

export interface QueuedHumanTurnItem {
  readonly id: number;
  readonly threadId: string;
  readonly submissionId: string;
  readonly text: string;
  readonly topicId?: string;
  readonly message: UserMessage;
}

export interface StoredParentNoticeItem {
  readonly id: number;
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly fingerprint: string;
  readonly wake: boolean;
  readonly update: DeskQueuedUpdate;
}

/** Sole SQL writer for session_mailbox (Write Fan-in = 1). */
export const MailboxStore = Object.freeze({
  enqueueHumanTurn(
    db: DatabaseSync,
    input: {
      threadId: string;
      submissionId: string;
      text: string;
      topicId?: string;
      message: UserMessage;
    },
  ): void {
    const ts = nowIso();
    stmt(
      db,
      `INSERT INTO session_mailbox (
         target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at
       ) VALUES (?, 'human_turn', ?, '', 1, 100, ?, ?, ?, ?)`,
    ).run(
      input.threadId,
      `${input.submissionId}:${randomUUID().slice(0, 8)}`,
      encodeText(input.text),
      JSON.stringify({
        submissionId: input.submissionId,
        ...(input.topicId ? { topicId: input.topicId } : {}),
        message: input.message,
      }),
      ts,
      ts,
    );
  },

  shiftHumanTurn(db: DatabaseSync, threadId: string): QueuedHumanTurnItem | null {
    const row = stmt(
      db,
      `SELECT id, target_thread_id, text, payload_json
       FROM session_mailbox
       WHERE target_thread_id = ? AND signal_kind = 'human_turn'
       ORDER BY priority DESC, id ASC LIMIT 1`,
    ).get(threadId);
    if (!row) return null;
    stmt(db, "DELETE FROM session_mailbox WHERE id = ?").run(Number(row.id));
    const payload = JSON.parse(String(row.payload_json)) as {
      submissionId: string;
      topicId?: string;
      message: UserMessage;
    };
    return {
      id: Number(row.id),
      threadId: String(row.target_thread_id),
      submissionId: payload.submissionId,
      text: decodeText(row.text),
      ...(payload.topicId ? { topicId: payload.topicId } : {}),
      message: payload.message,
    };
  },

  clearHumanTurns(db: DatabaseSync, threadId?: string): void {
    if (threadId) {
      stmt(
        db,
        "DELETE FROM session_mailbox WHERE signal_kind = 'human_turn' AND target_thread_id = ?",
      ).run(threadId);
    } else {
      stmt(db, "DELETE FROM session_mailbox WHERE signal_kind = 'human_turn'").run();
    }
  },

  getSteeredReceipt(
    db: DatabaseSync,
    threadId: string,
    submissionId: string,
  ): { text: string; response: DeskSendMessageResponse } | null {
    const row = stmt(
      db,
      `SELECT text, payload_json FROM session_mailbox
       WHERE target_thread_id = ? AND signal_kind = 'steered_receipt' AND dedup_key = ?`,
    ).get(threadId, submissionId);
    if (!row) return null;
    return {
      text: decodeText(row.text),
      response: JSON.parse(String(row.payload_json)) as DeskSendMessageResponse,
    };
  },

  saveSteeredReceipt(
    db: DatabaseSync,
    threadId: string,
    submissionId: string,
    text: string,
    response: DeskSendMessageResponse,
  ): void {
    const ts = nowIso();
    stmt(
      db,
      `INSERT INTO session_mailbox (
         target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at
       ) VALUES (?, 'steered_receipt', ?, '', 0, 0, ?, ?, ?, ?)
       ON CONFLICT(target_thread_id, signal_kind, dedup_key) DO UPDATE SET
         text = excluded.text,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    ).run(threadId, submissionId, encodeText(text), JSON.stringify(response), ts, ts);
  },

  getParentNoticeMeta(
    db: DatabaseSync,
    targetThreadId: string,
    dedupKey: string,
  ): { fingerprint: string; wake: boolean } | null {
    const row = stmt(
      db,
      `SELECT fingerprint, wake FROM session_mailbox
       WHERE target_thread_id = ? AND signal_kind = 'parent_notice' AND dedup_key = ?`,
    ).get(targetThreadId, dedupKey);
    if (!row) return null;
    return {
      fingerprint: String(row.fingerprint ?? ""),
      wake: Number(row.wake ?? 0) === 1,
    };
  },

  upsertParentNotice(
    db: DatabaseSync,
    input: {
      targetThreadId: string;
      dedupKey: string;
      fingerprint: string;
      wake: boolean;
      update: DeskQueuedUpdate;
    },
  ): void {
    const ts = nowIso();
    stmt(
      db,
      `INSERT INTO session_mailbox (
         target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at
       ) VALUES (?, 'parent_notice', ?, ?, ?, 20, ?, ?, ?, ?)
       ON CONFLICT(target_thread_id, signal_kind, dedup_key) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         wake = excluded.wake,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    ).run(
      input.targetThreadId,
      input.dedupKey,
      input.fingerprint,
      input.wake ? 1 : 0,
      encodeText(""),
      JSON.stringify(input.update),
      ts,
      ts,
    );
  },

  hasWakeParentNotices(db: DatabaseSync, targetThreadId?: string): boolean {
    const row = targetThreadId
      ? stmt(
          db,
          "SELECT 1 FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = ? AND wake = 1 LIMIT 1",
        ).get(targetThreadId)
      : stmt(
          db,
          "SELECT 1 FROM session_mailbox WHERE signal_kind = 'parent_notice' AND wake = 1 LIMIT 1",
        ).get();
    return Boolean(row);
  },

  listParentNotices(db: DatabaseSync, targetThreadId?: string): StoredParentNoticeItem[] {
    const rows = targetThreadId
      ? stmt(
          db,
          `SELECT id, target_thread_id, dedup_key, fingerprint, wake, payload_json
           FROM session_mailbox
           WHERE signal_kind = 'parent_notice' AND target_thread_id = ?
           ORDER BY id ASC`,
        ).all(targetThreadId)
      : stmt(
          db,
          `SELECT id, target_thread_id, dedup_key, fingerprint, wake, payload_json
           FROM session_mailbox
           WHERE signal_kind = 'parent_notice'
           ORDER BY id ASC`,
        ).all();
    return rows.map((row) => ({
      id: Number(row.id),
      targetThreadId: String(row.target_thread_id),
      dedupKey: String(row.dedup_key),
      fingerprint: String(row.fingerprint ?? ""),
      wake: Number(row.wake ?? 0) === 1,
      update: JSON.parse(String(row.payload_json)) as DeskQueuedUpdate,
    }));
  },

  deleteParentNotice(db: DatabaseSync, targetThreadId: string, dedupKey: string): void {
    stmt(
      db,
      "DELETE FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = ? AND dedup_key = ?",
    ).run(targetThreadId, dedupKey);
  },

  markParentNoticeClaimed(db: DatabaseSync, id: number): void {
    stmt(
      db,
      "UPDATE session_mailbox SET wake = 0, updated_at = ? WHERE id = ? AND signal_kind = 'parent_notice'",
    ).run(nowIso(), id);
  },

  deleteParentNoticeIfFingerprint(db: DatabaseSync, id: number, fingerprint: string): void {
    stmt(
      db,
      "DELETE FROM session_mailbox WHERE id = ? AND signal_kind = 'parent_notice' AND fingerprint = ?",
    ).run(id, fingerprint);
  },

  clearParentNoticesForTarget(db: DatabaseSync, targetThreadId: string): void {
    stmt(
      db,
      "DELETE FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = ?",
    ).run(targetThreadId);
  },

  claimSilentParentNotices(db: DatabaseSync, targetThreadId: string): DeskQueuedUpdate[] {
    const rows = stmt(
      db,
      `SELECT id, payload_json FROM session_mailbox
       WHERE signal_kind = 'parent_notice' AND target_thread_id = ? AND wake = 0
       ORDER BY id ASC`,
    ).all(targetThreadId);
    const out: DeskQueuedUpdate[] = [];
    for (const row of rows) {
      stmt(db, "DELETE FROM session_mailbox WHERE id = ?").run(Number(row.id));
      out.push(JSON.parse(String(row.payload_json)) as DeskQueuedUpdate);
    }
    return out;
  },
});

export function getThreadEpoch(db: DatabaseSync, threadId: string): number {
  const row = stmt(db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
  return row ? Number(row.run_epoch ?? 0) : 0;
}

export function bumpThreadEpoch(db: DatabaseSync, threadId: string): number {
  return threadMutations.bumpThreadEpoch(db, threadId, nowIso());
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

export function getAutoRetryCount(db: DatabaseSync, workerSessionId: string): number {
  const row = stmt(db, "SELECT auto_retry_count FROM threads WHERE id = ?").get(workerSessionId);
  return row ? Number(row.auto_retry_count ?? 0) : 0;
}

export function setAutoRetryCount(db: DatabaseSync, workerSessionId: string, count: number): void {
  threadMutations.setAutoRetryCount(db, workerSessionId, Math.max(0, count), nowIso());
}

export function resetAllAutoRetryCounts(db: DatabaseSync): void {
  threadMutations.resetAllAutoRetryCounts(db, nowIso());
}

export function listWorkerThreadIdsByTopic(db: DatabaseSync, topicId: string): string[] {
  return stmt(
    db,
    "SELECT id FROM threads WHERE session_kind = 'worker' AND topic_id = ? ORDER BY rowid ASC",
  )
    .all(topicId)
    .map((r) => String(r.id));
}
