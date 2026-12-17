import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AssistantMessage,
  assistantMessageSchema,
  type Message,
  type MessageSenderKind,
  type RawLlmUsage,
  type Run,
  type RunFailure,
  type RunOwnerKind,
  type UserMessage,
  userMessageSchema,
} from "../../shared/session-protocol.js";
import { decodeText, encodeText, nowIso, type Row, stmt } from "../infra/sql-primitives.js";
import { messageFromRow, runFromRow, workerFromRow } from "./row-mappers.js";

function sqlUsageParams(
  usage?: RawLlmUsage,
): readonly [number | null, number | null, number | null, number | null] {
  if (!usage) return [null, null, null, null];
  return [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
}

function inferDefaultAssistantSenderKind(row: Row | undefined): MessageSenderKind {
  if (!row) return "coworker";
  if (row.session_kind === "secretary") return "secretary";
  if (row.session_kind === "subagent") {
    return row.workflow_run_id ? "workflow" : "subagent";
  }
  return "coworker";
}

export function createRunStore(db: DatabaseSync) {
  function resolveDefaultUserSenderKind(
    threadId: string,
    ownerKind: RunOwnerKind,
  ): MessageSenderKind {
    if (ownerKind === "human") return "user";
    if (ownerKind === "secretary" || ownerKind === "schedule") return "secretary";
    const threadRow = stmt(
      db,
      "SELECT session_kind, workflow_run_id, parent_thread_id FROM threads WHERE id = ?",
    ).get(threadId);
    if (threadRow?.workflow_run_id != null) {
      return "workflow";
    }
    if (threadRow?.session_kind === "subagent") {
      if (threadRow.parent_thread_id != null) {
        const parentRow = stmt(db, "SELECT session_kind FROM threads WHERE id = ?").get(
          String(threadRow.parent_thread_id),
        );
        if (parentRow?.session_kind === "secretary") {
          return "secretary";
        }
      }
      return "coworker";
    }
    return "user";
  }

  function getActiveRunInfo(threadId: string): {
    id: string;
    ownerKind: RunOwnerKind;
    activeExecCount: number;
    lastHeartbeatAt: string | null;
  } | null {
    const row = stmt(
      db,
      "SELECT id, owner_kind, active_exec_count, last_heartbeat_at FROM runs WHERE thread_id = ? AND status = 'running' LIMIT 1",
    ).get(threadId);
    if (!row) return null;
    return {
      id: String(row.id),
      ownerKind: String(row.owner_kind ?? "system") as RunOwnerKind,
      activeExecCount: Number(row.active_exec_count ?? 0),
      lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
    };
  }

  return {
    listMessages(threadId: string): Message[] {
      return stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position",
      )
        .all(threadId)
        .map(messageFromRow);
    },

    listRuns(threadId: string, limit = 100): Run[] {
      return stmt(
        db,
        "SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at ASC, rowid ASC LIMIT ?",
      )
        .all(threadId, Math.min(500, Math.max(1, limit)))
        .map(runFromRow);
    },

    getActiveRunId(threadId: string): string | null {
      const row = stmt(
        db,
        "SELECT id FROM runs WHERE thread_id = ? AND status = 'running' LIMIT 1",
      ).get(threadId);
      return row ? String(row.id) : null;
    },

    getLatestRun(threadId: string): Run | null {
      const row = stmt(
        db,
        "SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
      ).get(threadId);
      return row ? runFromRow(row) : null;
    },

    findRunBySubmission(threadId: string, submissionId: string) {
      const row = stmt(
        db,
        "SELECT id, input_message_id, status FROM runs WHERE thread_id = ? AND submission_id = ?",
      ).get(threadId, encodeText(submissionId));
      if (!row) return null;
      const inputRow = stmt(
        db,
        "SELECT id, sender_kind, text, created_at FROM messages WHERE thread_id = ? AND id = ?",
      ).get(threadId, String(row.input_message_id));
      if (!inputRow) return null;
      const inputMessage = userMessageSchema.parse({
        author: "user",
        id: inputRow.id,
        senderKind: inputRow.sender_kind ?? "user",
        text: decodeText(inputRow.text),
        createdAt: inputRow.created_at,
      });
      const assistantRow = stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? AND run_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
      ).get(threadId, String(row.id));
      const assistantMessage = assistantRow
        ? assistantMessageSchema.parse(messageFromRow(assistantRow))
        : null;
      return { runId: String(row.id), status: String(row.status), inputMessage, assistantMessage };
    },

    startRun(input: {
      threadId: string;
      submissionId: string;
      userText: string;
      ownerKind?: RunOwnerKind;
      senderKind?: MessageSenderKind;
      reuseLatestUserMessage?: boolean;
    }): { runId: string; inputMessage: UserMessage } {
      const ts = nowIso();
      const ownerKind: RunOwnerKind = input.ownerKind ?? "system";
      const resolvedSenderKind =
        input.senderKind ?? resolveDefaultUserSenderKind(input.threadId, ownerKind);
      let inputMessage: UserMessage | undefined;
      if (input.reuseLatestUserMessage) {
        const latestMsg = stmt(
          db,
          `SELECT m.id, m.role, m.sender_kind, m.text, m.created_at,
                EXISTS (SELECT 1 FROM runs r WHERE r.thread_id = m.thread_id AND r.input_message_id = m.id) AS claimed
         FROM messages m WHERE m.thread_id = ? ORDER BY m.position DESC LIMIT 1`,
        ).get(input.threadId);
        if (
          latestMsg &&
          latestMsg.role === "user" &&
          Number(latestMsg.claimed) === 0 &&
          decodeText(latestMsg.text) === input.userText
        ) {
          inputMessage = userMessageSchema.parse({
            author: "user",
            id: latestMsg.id,
            senderKind: latestMsg.sender_kind ?? resolvedSenderKind,
            text: input.userText,
            createdAt: latestMsg.created_at,
          });
        }
      }
      if (!inputMessage) {
        const msgId = randomUUID();
        stmt(
          db,
          `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, ?, NULL)`,
        ).run(
          input.threadId,
          msgId,
          input.threadId,
          resolvedSenderKind,
          encodeText(input.userText),
          ts,
        );
        inputMessage = userMessageSchema.parse({
          author: "user",
          id: msgId,
          senderKind: resolvedSenderKind,
          text: input.userText,
          createdAt: ts,
        });
      }
      const runId = randomUUID();
      stmt(
        db,
        `INSERT INTO runs (
         thread_id, id, submission_id, input_message_id,
         owner_kind, active_exec_count, last_heartbeat_at, status, started_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 'running', ?)`,
      ).run(
        input.threadId,
        runId,
        encodeText(input.submissionId),
        inputMessage.id,
        ownerKind,
        ts,
        ts,
      );
      return { runId, inputMessage };
    },

    completeRun(input: {
      threadId: string;
      runId: string;
      replyText: string;
      senderKind?: MessageSenderKind;
      thinkingText?: string | null;
      usage?: RawLlmUsage | undefined;
    }): AssistantMessage {
      const ts = nowIso();
      const threadRow = stmt(
        db,
        "SELECT session_kind, workflow_run_id FROM threads WHERE id = ?",
      ).get(input.threadId);
      const senderKind = input.senderKind ?? inferDefaultAssistantSenderKind(threadRow);
      const cleanedThinking = input.thinkingText?.trim() ? input.thinkingText.trim() : null;
      const message = assistantMessageSchema.parse({
        author: "assistant",
        id: randomUUID(),
        runId: input.runId,
        senderKind,
        text: input.replyText,
        thinkingText: cleanedThinking,
        createdAt: ts,
      });
      stmt(
        db,
        `UPDATE runs
       SET status = 'completed', active_exec_count = 0, ended_at = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
       WHERE thread_id = ? AND id = ? AND status = 'running'`,
      ).run(ts, ...sqlUsageParams(input.usage), input.threadId, input.runId);
      stmt(
        db,
        `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, thinking_text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'assistant', ?, ?, ?, ?, ?)`,
      ).run(
        input.threadId,
        message.id,
        input.threadId,
        message.senderKind,
        encodeText(message.text),
        encodeText(cleanedThinking ?? ""),
        ts,
        message.runId,
      );
      return message;
    },

    failRun(
      threadId: string,
      runId: string,
      reason: RunFailure,
      usage?: RawLlmUsage,
      failureDetail?: string | null,
    ): void {
      const cleanedDetail = failureDetail?.trim() ?? "";
      if (cleanedDetail.length > 0) {
        stmt(
          db,
          `UPDATE runs
         SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ?,
             failure_detail = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
         WHERE thread_id = ? AND id = ? AND status = 'running'`,
        ).run(
          nowIso(),
          reason,
          encodeText(cleanedDetail),
          ...sqlUsageParams(usage),
          threadId,
          runId,
        );
        return;
      }
      stmt(
        db,
        `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
       WHERE thread_id = ? AND id = ? AND status = 'running'`,
      ).run(nowIso(), reason, ...sqlUsageParams(usage), threadId, runId);
    },

    failAllRunningRuns(threadId: string, reason: RunFailure): number {
      const res = stmt(
        db,
        "UPDATE runs SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ? WHERE thread_id = ? AND status = 'running'",
      ).run(nowIso(), reason, threadId);
      return Number(res.changes);
    },

    failOrphanControlRuns(): string[] {
      const ts = nowIso();
      const affectedRows = stmt(
        db,
        `SELECT DISTINCT thread_id FROM runs
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind = 'secretary')`,
      ).all();
      const affectedThreadIds = affectedRows.map((r) => String(r.thread_id));
      stmt(
        db,
        `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = 'interrupted'
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind = 'secretary')`,
      ).run(ts);
      stmt(db, "UPDATE runs SET active_exec_count = 0 WHERE active_exec_count <> 0").run();
      return affectedThreadIds;
    },

    getActiveRunInfo,

    isHumanRunning(threadId: string): boolean {
      return getActiveRunInfo(threadId)?.ownerKind === "human";
    },

    listActiveHumanWorkerIds(): Set<string> {
      const rows = stmt(
        db,
        `SELECT r.thread_id FROM runs r
       JOIN threads t ON t.id = r.thread_id
       WHERE r.status = 'running' AND r.owner_kind = 'human' AND t.session_kind IN ('coworker', 'subagent')`,
      ).all();
      return new Set(rows.map((r) => String(r.thread_id)));
    },

    listActiveRunThreadIds(): Set<string> {
      const rows = stmt(db, "SELECT thread_id FROM runs WHERE status = 'running'").all();
      return new Set(rows.map((r) => String(r.thread_id)));
    },

    touchRunHeartbeat(threadId: string, runId?: string): void {
      const ts = nowIso();
      if (runId) {
        stmt(
          db,
          "UPDATE runs SET last_heartbeat_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
        ).run(ts, threadId, runId);
      } else {
        stmt(
          db,
          "UPDATE runs SET last_heartbeat_at = ? WHERE thread_id = ? AND status = 'running'",
        ).run(ts, threadId);
      }
    },

    adjustRunActiveExecCount(threadId: string, runId: string, delta: number): number {
      const row = stmt(
        db,
        "SELECT active_exec_count FROM runs WHERE thread_id = ? AND id = ? AND status = 'running'",
      ).get(threadId, runId);
      if (!row) return 0;
      const next = Math.max(0, Number(row.active_exec_count ?? 0) + delta);
      stmt(
        db,
        "UPDATE runs SET active_exec_count = ?, last_heartbeat_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
      ).run(next, nowIso(), threadId, runId);
      return next;
    },

    listOrphanRunningWorkers() {
      const rows = stmt(
        db,
        `SELECT t.*, tp.title AS topic_title,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       JOIN topics tp ON tp.id = t.topic_id
       WHERE t.session_kind IN ('coworker', 'subagent')
         AND (t.worker_state = 'running' OR EXISTS (
           SELECT 1 FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'
         ))`,
      ).all();
      return rows.map((row) => {
        const worker = workerFromRow(row);
        const runRows = stmt(
          db,
          "SELECT id FROM runs WHERE thread_id = ? AND status = 'running'",
        ).all(worker.id);
        const lastUser = stmt(
          db,
          "SELECT text FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position DESC LIMIT 1",
        ).get(worker.id);
        return {
          worker,
          topicTitle: decodeText(row.topic_title),
          activeRunIds: runRows.map((r) => String(r.id)),
          lastUserTask: lastUser ? decodeText(lastUser.text) : "",
        };
      });
    },

    cloneThreadHistorySlice(
      sourceThreadId: string,
      targetThreadId: string,
      keptMessageIds: ReadonlySet<string>,
    ): { clonedMessageCount: number; runIdMap: Map<string, string> } {
      const runIdMap = new Map<string, string>();
      if (keptMessageIds.size === 0) return { clonedMessageCount: 0, runIdMap };
      const keptRows = stmt(
        db,
        "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position ASC",
      )
        .all(sourceThreadId)
        .filter((r) => keptMessageIds.has(String(r.id)));
      const msgIdMap = new Map(keptRows.map((r) => [String(r.id), randomUUID()]));
      const getRun = stmt(db, "SELECT * FROM runs WHERE thread_id = ? AND id = ?");
      const insRun = stmt(
        db,
        "INSERT INTO runs (thread_id, id, submission_id, input_message_id, owner_kind, active_exec_count, last_heartbeat_at, status, started_at, ended_at, failure_code) VALUES (?, ?, ?, ?, ?, 0, ?, 'completed', ?, ?, NULL)",
      );
      for (const row of keptRows) {
        if (row.role !== "assistant" || row.run_id == null || runIdMap.has(String(row.run_id)))
          continue;
        const oldRunId = String(row.run_id);
        const newRunId = randomUUID();
        const src = getRun.get(sourceThreadId, oldRunId);
        const started = String(src?.started_at ?? row.created_at);
        const ended = String(src?.ended_at ?? row.created_at);
        const inMsg = src?.input_message_id
          ? (msgIdMap.get(String(src.input_message_id)) ?? String(src.input_message_id))
          : newRunId;
        insRun.run(
          targetThreadId,
          newRunId,
          encodeText(`fork-seed:${newRunId}`),
          inMsg,
          String(src?.owner_kind ?? "human"),
          ended,
          started,
          ended,
        );
        runIdMap.set(oldRunId, newRunId);
      }
      const insUserMsg = stmt(
        db,
        "INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id) VALUES (?, ?, ?, 'user', ?, ?, ?, NULL)",
      );
      const insAsstMsg = stmt(
        db,
        "INSERT INTO messages (thread_id, id, position, role, sender_kind, text, thinking_text, created_at, run_id) VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?)",
      );
      let pos = 1;
      for (const row of keptRows) {
        const msgId = msgIdMap.get(String(row.id)) ?? randomUUID();
        if (row.role === "assistant") {
          const newRunId = row.run_id != null ? (runIdMap.get(String(row.run_id)) ?? null) : null;
          if (!newRunId) continue;
          const rawThinking = row.thinking_text != null ? decodeText(row.thinking_text) : "";
          insAsstMsg.run(
            targetThreadId,
            msgId,
            pos++,
            String(row.sender_kind ?? "coworker"),
            encodeText(decodeText(row.text)),
            encodeText(rawThinking),
            String(row.created_at),
            newRunId,
          );
        } else {
          insUserMsg.run(
            targetThreadId,
            msgId,
            pos++,
            String(row.sender_kind ?? "user"),
            encodeText(decodeText(row.text)),
            String(row.created_at),
          );
        }
      }
      return { clonedMessageCount: pos - 1, runIdMap };
    },

    appendUserMessage(threadId: string, text: string, senderKind?: MessageSenderKind): string {
      const id = randomUUID();
      const resolvedSender = senderKind ?? "user";
      stmt(
        db,
        `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, ?, NULL)`,
      ).run(threadId, id, threadId, resolvedSender, encodeText(text), nowIso());
      return id;
    },
  };
}
