import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DeskSendMessageResponse } from "../../shared/http.js";
import type { UserMessage } from "../../shared/session-protocol.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { decodeText, encodeText, nowIso, stmt } from "../infra/sql-primitives.js";
import type { WorkerAskRelayStatus } from "./session-types.js";
import { threadMutations } from "./thread-store.js";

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

export interface StoredWorkerAskRelayItem {
  readonly id: number;
  readonly targetThreadId: string;
  readonly askId: string;
  readonly workerSessionId: string;
  readonly topicId: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly receiptIds: readonly string[];
  readonly recommendedIndex: number | null;
  readonly workerEpoch: number;
  readonly status: WorkerAskRelayStatus;
  readonly answer?: string;
  readonly attentionItemId?: string;
  readonly createdAt: string;
}

/** Sole SQL writer for session_mailbox (Write Fan-in = 1). */
export function createMailboxStore(db: DatabaseSync) {
  function readEpoch(threadId: string) {
    const row = stmt(db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
    return row ? Number(row.run_epoch ?? 0) : null;
  }
  function bumpThreadEpoch(threadId: string) {
    return threadMutations.bumpThreadEpoch(db, threadId, nowIso());
  }
  function isThreadEpochCurrent(threadId: string, expectedEpoch: number) {
    return readEpoch(threadId) === expectedEpoch;
  }
  function cancelPendingWorkerAskRelays(workerSessionId: string, epoch?: number): number {
    const res = stmt(
      db,
      "UPDATE worker_ask_relays SET status = 'canceled', updated_at = ? WHERE worker_session_id = ? AND status IN ('pending_secretary', 'escalated_human') AND (? IS NULL OR worker_epoch = ?)",
    ).run(nowIso(), workerSessionId, epoch ?? null, epoch ?? null);
    return Number(res.changes ?? 0);
  }
  return Object.freeze({
    enqueueHumanTurn(input: {
      threadId: string;
      submissionId: string;
      text: string;
      topicId?: string;
      message: UserMessage;
    }): void {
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
      cancelPendingWorkerAskRelays(input.threadId);
    },

    shiftHumanTurn(threadId: string): QueuedHumanTurnItem | null {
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

    clearHumanTurns(threadId?: string): void {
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

    upsertParentNotice(input: {
      targetThreadId: string;
      dedupKey: string;
      fingerprint: string;
      wake: boolean;
      update: DeskQueuedUpdate;
    }): void {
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

    hasWakeParentNotices(targetThreadId?: string): boolean {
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

    listParentNotices(targetThreadId?: string): StoredParentNoticeItem[] {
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

    deleteParentNotice(targetThreadId: string, dedupKey: string): void {
      stmt(
        db,
        "DELETE FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = ? AND dedup_key = ?",
      ).run(targetThreadId, dedupKey);
    },

    markParentNoticeClaimed(id: number): void {
      stmt(
        db,
        "UPDATE session_mailbox SET wake = 0, updated_at = ? WHERE id = ? AND signal_kind = 'parent_notice'",
      ).run(nowIso(), id);
    },

    deleteParentNoticeIfFingerprint(id: number, fingerprint: string): void {
      stmt(
        db,
        "DELETE FROM session_mailbox WHERE id = ? AND signal_kind = 'parent_notice' AND fingerprint = ?",
      ).run(id, fingerprint);
    },

    clearParentNoticesForTarget(targetThreadId: string): void {
      stmt(
        db,
        "DELETE FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = ?",
      ).run(targetThreadId);
    },

    claimSilentParentNotices(targetThreadId: string): DeskQueuedUpdate[] {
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

    upsertWorkerAskRelay(input: {
      targetThreadId: string;
      askId: string;
      workerSessionId: string;
      topicId: string;
      question: string;
      options: readonly string[];
      receiptIds: readonly string[];
      recommendedIndex?: number | null;
      workerEpoch: number;
      status: WorkerAskRelayStatus;
      answer?: string;
      attentionItemId?: string;
    }): void {
      const ts = nowIso();
      stmt(
        db,
        `INSERT INTO worker_ask_relays (
         ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch, status,
         question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ask_id) DO UPDATE SET
         target_thread_id = excluded.target_thread_id,
         worker_epoch = excluded.worker_epoch,
         status = excluded.status,
         question = excluded.question,
         options_json = excluded.options_json,
         receipt_ids_json = excluded.receipt_ids_json,
         recommended_index = excluded.recommended_index,
         answer = excluded.answer,
         attention_item_id = excluded.attention_item_id,
         updated_at = excluded.updated_at`,
      ).run(
        input.askId,
        input.targetThreadId,
        input.workerSessionId,
        input.topicId,
        input.workerEpoch,
        input.status,
        encodeText(input.question),
        JSON.stringify(input.options),
        JSON.stringify(input.receiptIds),
        input.recommendedIndex ?? null,
        encodeText(input.answer ?? ""),
        input.attentionItemId ?? null,
        ts,
        ts,
      );
    },

    stampWorkerAskRelayEpoch(workerSessionId: string, askId: string, workerEpoch: number): void {
      stmt(
        db,
        "UPDATE worker_ask_relays SET worker_epoch = ?, updated_at = ? WHERE worker_session_id = ? AND ask_id = ?",
      ).run(workerEpoch, nowIso(), workerSessionId, askId);
    },

    cancelPendingWorkerAskRelays,

    settleWorkerAskRelayByAttentionItem(input: {
      attentionItemId: string;
      workerSessionId?: string | null;
      status: "answered" | "canceled";
      answer?: string;
    }): number {
      const ts = nowIso();
      const byItem = stmt(
        db,
        `UPDATE worker_ask_relays
       SET status = ?, answer = ?, updated_at = ?
       WHERE attention_item_id = ? AND worker_session_id = ? AND status = 'escalated_human'`,
      ).run(
        input.status,
        encodeText(input.answer ?? ""),
        ts,
        input.attentionItemId,
        input.workerSessionId ?? null,
      );
      return Number(byItem.changes);
    },

    listWorkerAskRelays(workerSessionId?: string, onlyOpen = true): StoredWorkerAskRelayItem[] {
      const rows = workerSessionId
        ? onlyOpen
          ? stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             WHERE worker_session_id = ? AND status IN ('pending_secretary', 'escalated_human')
             ORDER BY rowid ASC`,
            ).all(workerSessionId)
          : stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             WHERE worker_session_id = ?
             ORDER BY rowid ASC`,
            ).all(workerSessionId)
        : onlyOpen
          ? stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             WHERE status IN ('pending_secretary', 'escalated_human')
             ORDER BY rowid ASC`,
            ).all()
          : stmt(
              db,
              `SELECT rowid AS id, ask_id, target_thread_id, worker_session_id, topic_id, worker_epoch,
                    status, question, options_json, receipt_ids_json, recommended_index, answer, attention_item_id, created_at
             FROM worker_ask_relays
             ORDER BY rowid ASC`,
            ).all();
      return rows.map((row) => {
        const decodedAnswer = decodeText(row.answer);
        const rawRecommendedIndex = row.recommended_index;
        return {
          id: Number(row.id),
          targetThreadId: String(row.target_thread_id),
          askId: String(row.ask_id),
          workerSessionId: String(row.worker_session_id),
          topicId: String(row.topic_id),
          question: decodeText(row.question),
          options: JSON.parse(String(row.options_json ?? "[]")) as readonly string[],
          receiptIds: JSON.parse(String(row.receipt_ids_json ?? "[]")) as readonly string[],
          recommendedIndex:
            rawRecommendedIndex === null || rawRecommendedIndex === undefined
              ? null
              : Number(rawRecommendedIndex),
          workerEpoch: Number(row.worker_epoch ?? 0),
          status: String(row.status) as WorkerAskRelayStatus,
          ...(decodedAnswer ? { answer: decodedAnswer } : {}),
          ...(row.attention_item_id ? { attentionItemId: String(row.attention_item_id) } : {}),
          createdAt: String(row.created_at),
        };
      });
    },
    readEpoch,
    getThreadEpoch: (threadId: string) => readEpoch(threadId) ?? 0,
    bumpThreadEpoch,
    isThreadEpochCurrent,
    bumpAndMintFence: (threadId: string) =>
      mintEpochFenceToken(threadId, bumpThreadEpoch(threadId)),
    isFenceCurrent: (fence: EpochFenceToken) =>
      isThreadEpochCurrent(fence.threadId, fence.expectedEpoch),
    getAutoRetryCount(workerSessionId: string): number {
      const row = stmt(db, "SELECT auto_retry_count FROM threads WHERE id = ?").get(
        workerSessionId,
      );
      return row ? Number(row.auto_retry_count ?? 0) : 0;
    },

    setAutoRetryCount(workerSessionId: string, count: number): void {
      threadMutations.setAutoRetryCount(db, workerSessionId, Math.max(0, count), nowIso());
    },

    resetAllAutoRetryCounts(): void {
      threadMutations.resetAllAutoRetryCounts(db, nowIso());
    },
  });
}

export function listWorkerThreadIdsByTopic(db: DatabaseSync, topicId: string): string[] {
  return stmt(
    db,
    "SELECT id FROM threads WHERE session_kind IN ('coworker', 'subagent') AND topic_id = ? ORDER BY rowid ASC",
  )
    .all(topicId)
    .map((r) => String(r.id));
}
