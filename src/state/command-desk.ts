import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AttentionItem,
  type AttentionItemType,
  type Bot,
  type BotMessage,
  botMessageSchema,
  botNameKey,
  botSchema,
  type CapabilityPackId,
  type Message,
  messageSchema,
  type Run,
  type RunFailure,
  type RunOwnerKind,
  runSchema,
  type Schedule,
  type ScheduleStatus,
  type SecretarySession,
  type SessionKind,
  secretarySessionSchema,
  sessionKindSchema,
  type Topic,
  type UserMessage,
  userMessageSchema,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
  workerSessionSchema,
} from "../contracts/index.js";
import { nowIso, secretaryFromRow, workerFromRow } from "./row-mappers.js";
export type FencedCommitResult<T> =
  | { committed: true; value: T }
  | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number };

import { decodeText, encodeText, stmt } from "./storage-text.js";
import { TopicStore } from "./topic-store.js";

/** Sole SQL write mutations for the threads table (Write Fan-in = 1). */
export const threadMutations = Object.freeze({
  saveTaskMeta(
    db: DatabaseSync,
    taskId: string,
    metaJson: string,
    lastHeartbeatAt: string | null,
    undeliveredCompletion: boolean,
    updatedAt: string,
  ): void {
    stmt(
      db,
      `UPDATE threads
       SET meta_json = ?, last_heartbeat_at = ?, undelivered_completion = ?, updated_at = ?
       WHERE id = ?`,
    ).run(metaJson, lastHeartbeatAt, undeliveredCompletion ? 1 : 0, updatedAt, taskId);
  },

  touchTaskHeartbeat(db: DatabaseSync, taskId: string, ts: string): void {
    stmt(db, "UPDATE threads SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(
      ts,
      ts,
      taskId,
    );
  },

  setTaskUndeliveredCompletion(
    db: DatabaseSync,
    taskId: string,
    undelivered: boolean,
    ts: string,
  ): void {
    stmt(db, "UPDATE threads SET undelivered_completion = ?, updated_at = ? WHERE id = ?").run(
      undelivered ? 1 : 0,
      ts,
      taskId,
    );
  },

  insertStandaloneSession(
    db: DatabaseSync,
    session: {
      id: string;
      name: string;
      topicId: string | null;
      parentThreadId: string | null;
      handoffSummary: string | null;
      createdAt: string;
      updatedAt: string;
    },
  ): void {
    stmt(
      db,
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
      session.createdAt,
      session.updatedAt,
    );
  },

  setHandoffBoundary(
    db: DatabaseSync,
    threadId: string,
    handoffSummary: string,
    boundaryMsgId: string | null,
    ts: string,
  ): void {
    stmt(
      db,
      `UPDATE threads
       SET handoff_summary = ?, handoff_boundary_msg_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(encodeText(handoffSummary), boundaryMsgId, ts, threadId);
  },

  archiveStandaloneSession(db: DatabaseSync, threadId: string, ts: string): void {
    stmt(db, "UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?").run(
      ts,
      ts,
      threadId,
    );
  },

  setAutoRetryCount(db: DatabaseSync, workerSessionId: string, count: number, ts: string): void {
    stmt(db, "UPDATE threads SET auto_retry_count = ?, updated_at = ? WHERE id = ?").run(
      count,
      ts,
      workerSessionId,
    );
  },

  resetAllAutoRetryCounts(db: DatabaseSync, ts: string): void {
    stmt(db, "UPDATE threads SET auto_retry_count = 0, updated_at = ?").run(ts);
  },

  bumpThreadEpoch(db: DatabaseSync, threadId: string, ts: string): number {
    const row = stmt(
      db,
      "UPDATE threads SET run_epoch = run_epoch + 1, updated_at = ? WHERE id = ? RETURNING run_epoch",
    ).get(ts, threadId);
    return row ? Number(row.run_epoch ?? 0) : 0;
  },
});

export class CommandDeskStore {
  private txDepth = 0;
  private readonly topics: TopicStore;

  constructor(private readonly db: DatabaseSync) {
    this.topics = new TopicStore(db);
  }

  createTopic = (input: Parameters<TopicStore["createTopic"]>[0]): Topic =>
    this.topics.createTopic(input);
  getTopic = (topicId: string): Topic | null => this.topics.getTopic(topicId);
  listTopics = (): Topic[] => this.topics.listTopics();
  updateTopic = (topicId: string, patch: Parameters<TopicStore["updateTopic"]>[1]): Topic | null =>
    this.topics.updateTopic(topicId, patch);
  getTopicFocusLease = (topicId: string): number | null => this.topics.getTopicFocusLease(topicId);
  setTopicFocusLease = (topicId: string, expiresAtMs: number): void =>
    this.topics.setTopicFocusLease(topicId, expiresAtMs);
  deleteTopicFocusLease = (topicId: string): void => this.topics.deleteTopicFocusLease(topicId);
  getTopicCapabilityPackIds(topicId: string): readonly CapabilityPackId[] {
    return this.topics.getTopic(topicId)?.capabilityPackIds ?? [];
  }

  ensureSecretarySession(name = "秘书控制台"): SecretarySession {
    const existing = this.getSecretarySession();
    if (existing) return existing;
    const ts = nowIso();
    const session = secretarySessionSchema.parse({
      id: "secretary",
      name,
      sessionKind: "secretary",
      topicId: null,
      parentThreadId: null,
      workerState: null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
       VALUES (?, ?, 'secretary', NULL, NULL, NULL, NULL, ?, ?)`,
    ).run(session.id, session.name, ts, ts);
    return session;
  }

  getSecretarySession(): SecretarySession | null {
    const row = stmt(
      this.db,
      "SELECT * FROM threads WHERE session_kind = 'secretary' LIMIT 1",
    ).get();
    return row ? secretaryFromRow(row) : null;
  }

  createWorkerSession(input: {
    id?: string;
    topicId: string;
    name: string;
    parentThreadId?: string | null;
    workerState?: WorkerState;
  }): WorkerSession {
    const ts = nowIso();
    const worker = workerSessionSchema.parse({
      id: input.id ?? randomUUID(),
      name: input.name,
      sessionKind: "worker",
      topicId: input.topicId,
      parentThreadId: input.parentThreadId ?? null,
      workerState: input.workerState ?? "idle",
      lastReceipt: null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
       VALUES (?, ?, 'worker', ?, ?, ?, NULL, ?, ?)`,
    ).run(
      worker.id,
      worker.name,
      worker.topicId,
      worker.parentThreadId,
      worker.workerState,
      ts,
      ts,
    );
    return worker;
  }

  getWorkerSession(workerSessionId: string): WorkerSession | null {
    const row = stmt(this.db, "SELECT * FROM threads WHERE id = ? AND session_kind = 'worker'").get(
      workerSessionId,
    );
    return row ? workerFromRow(row) : null;
  }

  listWorkerSessions(topicId?: string): WorkerSession[] {
    const rows = topicId
      ? stmt(
          this.db,
          "SELECT * FROM threads WHERE session_kind = 'worker' AND topic_id = ? ORDER BY rowid",
        ).all(topicId)
      : stmt(this.db, "SELECT * FROM threads WHERE session_kind = 'worker' ORDER BY rowid").all();
    return rows.map(workerFromRow);
  }

  updateWorkerState(workerSessionId: string, state: WorkerState): WorkerSession | null {
    const row = stmt(
      this.db,
      "UPDATE threads SET worker_state = ?, updated_at = ? WHERE id = ? AND session_kind = 'worker' RETURNING *",
    ).get(state, nowIso(), workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  saveWorkerReceipt(
    workerSessionId: string,
    receipt: WorkerReceipt,
    nextState: WorkerState,
  ): WorkerSession | null {
    const validated = workerReceiptSchema.parse(receipt);
    const row = stmt(
      this.db,
      "UPDATE threads SET worker_state = ?, last_receipt_json = ?, updated_at = ? WHERE id = ? AND session_kind = 'worker' RETURNING *",
    ).get(nextState, JSON.stringify(validated), nowIso(), workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  listMessages(threadId: string): Message[] {
    return stmt(
      this.db,
      "SELECT id, text, created_at, bot_id, run_id FROM messages WHERE thread_id = ? ORDER BY position",
    )
      .all(threadId)
      .map((row) =>
        messageSchema.parse(
          row.bot_id === null
            ? { author: "user", id: row.id, text: decodeText(row.text), createdAt: row.created_at }
            : {
                author: "bot",
                id: row.id,
                botId: row.bot_id,
                runId: row.run_id,
                text: decodeText(row.text),
                createdAt: row.created_at,
              },
        ),
      );
  }

  hasThread(threadId: string): boolean {
    return Boolean(stmt(this.db, "SELECT 1 FROM threads WHERE id = ?").get(threadId));
  }

  getThreadKind(threadId: string): SessionKind | null {
    const row = stmt(this.db, "SELECT session_kind FROM threads WHERE id = ?").get(threadId);
    return row ? sessionKindSchema.parse(row.session_kind) : null;
  }

  getActiveRunId(threadId: string): string | null {
    const row = stmt(
      this.db,
      "SELECT id FROM runs WHERE thread_id = ? AND status = 'running' LIMIT 1",
    ).get(threadId);
    return row ? String(row.id) : null;
  }

  getLatestRun(threadId: string): Run | null {
    const row = stmt(
      this.db,
      "SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC, id DESC LIMIT 1",
    ).get(threadId);
    if (!row) return null;
    const botIds = JSON.parse(String(row.bot_ids_json ?? "[]")) as string[];
    const base = {
      id: row.id,
      inputMessageId: row.input_message_id,
      botIds: botIds.length > 0 ? botIds : ["desk-secretary"],
      startedAt: row.started_at,
      handoffChainId: row.handoff_chain_id,
      hop: Number(row.hop),
    };
    if (row.status === "running") {
      return runSchema.parse({
        ...base,
        status: "running",
        activeBotId: row.active_bot_id ?? null,
      });
    }
    if (row.status === "completed") {
      return runSchema.parse({ ...base, status: "completed", endedAt: row.ended_at });
    }
    return runSchema.parse({
      ...base,
      status: "failed",
      endedAt: row.ended_at,
      reason: row.failure_code,
    });
  }

  ensureSystemBot(input: Bot): void {
    const bot = botSchema.parse(input);
    if (stmt(this.db, "SELECT 1 FROM bots WHERE id = ?").get(bot.id)) return;
    stmt(
      this.db,
      `INSERT INTO bots (id, name, name_key, color, role_summary, instructions, allowed_tools, created_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(id) DO NOTHING`,
    ).run(
      bot.id,
      bot.name,
      botNameKey(bot.name),
      bot.color,
      bot.roleSummary,
      bot.instructions,
      JSON.stringify(bot.allowedTools),
      nowIso(),
    );
  }

  findRunBySubmission(threadId: string, submissionId: string) {
    const row = stmt(
      this.db,
      "SELECT id, input_message_id, status FROM runs WHERE thread_id = ? AND submission_id = ?",
    ).get(threadId, encodeText(submissionId));
    if (!row) return null;
    const inputRow = stmt(
      this.db,
      "SELECT id, text, created_at FROM messages WHERE thread_id = ? AND id = ?",
    ).get(threadId, String(row.input_message_id));
    if (!inputRow) return null;
    const inputMessage = userMessageSchema.parse({
      author: "user",
      id: inputRow.id,
      text: decodeText(inputRow.text),
      createdAt: inputRow.created_at,
    });
    const botRow = stmt(
      this.db,
      "SELECT id, text, created_at, bot_id, run_id FROM messages WHERE thread_id = ? AND run_id = ? AND bot_id IS NOT NULL ORDER BY position DESC LIMIT 1",
    ).get(threadId, String(row.id));
    const assistantMessage = botRow
      ? botMessageSchema.parse({
          author: "bot",
          id: botRow.id,
          botId: botRow.bot_id,
          runId: botRow.run_id,
          text: decodeText(botRow.text),
          createdAt: botRow.created_at,
        })
      : null;
    return { runId: String(row.id), status: String(row.status), inputMessage, assistantMessage };
  }

  startDeskRun(input: {
    threadId: string;
    botId: string;
    submissionId: string;
    userText: string;
    ownerKind?: RunOwnerKind;
    reuseLatestUserMessage?: boolean;
  }): { runId: string; inputMessage: UserMessage } {
    const ts = nowIso();
    let inputMessage: UserMessage | undefined;
    if (input.reuseLatestUserMessage) {
      const latestMsg = stmt(
        this.db,
        "SELECT id, text, created_at, bot_id FROM messages WHERE thread_id = ? ORDER BY position DESC LIMIT 1",
      ).get(input.threadId);
      if (latestMsg && latestMsg.bot_id === null && decodeText(latestMsg.text) === input.userText) {
        inputMessage = userMessageSchema.parse({
          author: "user",
          id: latestMsg.id,
          text: input.userText,
          createdAt: latestMsg.created_at,
        });
      }
    }
    if (!inputMessage) {
      const msgId = randomUUID();
      stmt(
        this.db,
        `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, NULL, NULL)`,
      ).run(input.threadId, msgId, input.threadId, encodeText(input.userText), ts);
      inputMessage = userMessageSchema.parse({
        author: "user",
        id: msgId,
        text: input.userText,
        createdAt: ts,
      });
    }
    const runId = randomUUID();
    const ownerKind: RunOwnerKind = input.ownerKind ?? "system";
    stmt(
      this.db,
      `INSERT INTO runs (thread_id, id, submission_id, input_message_id, retry_run_id,
         handoff_chain_id, hop, handoff_note, bot_ids_json, active_bot_id,
         owner_kind, active_exec_count, last_heartbeat_at, status, started_at)
       VALUES (?, ?, ?, ?, NULL, ?, 0, NULL, ?, ?, ?, 0, ?, 'running', ?)`,
    ).run(
      input.threadId,
      runId,
      encodeText(input.submissionId),
      inputMessage.id,
      runId,
      JSON.stringify([input.botId]),
      input.botId,
      ownerKind,
      ts,
      ts,
    );
    return { runId, inputMessage };
  }

  completeDeskRun(input: {
    threadId: string;
    runId: string;
    botId: string;
    replyText: string;
  }): BotMessage {
    const ts = nowIso();
    const message = botMessageSchema.parse({
      author: "bot",
      id: randomUUID(),
      botId: input.botId,
      runId: input.runId,
      text: input.replyText,
      createdAt: ts,
    });
    stmt(
      this.db,
      "UPDATE runs SET status = 'completed', active_bot_id = NULL, active_exec_count = 0, ended_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
    ).run(ts, input.threadId, input.runId);
    stmt(
      this.db,
      `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, ?, ?)`,
    ).run(
      input.threadId,
      message.id,
      input.threadId,
      encodeText(message.text),
      ts,
      message.botId,
      message.runId,
    );
    return message;
  }

  failDeskRun(threadId: string, runId: string, reason: RunFailure): void {
    stmt(
      this.db,
      "UPDATE runs SET status = 'failed', active_bot_id = NULL, active_exec_count = 0, ended_at = ?, failure_code = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
    ).run(nowIso(), reason, threadId, runId);
  }

  failAllRunningRuns(threadId: string, reason: RunFailure): number {
    const res = stmt(
      this.db,
      "UPDATE runs SET status = 'failed', active_bot_id = NULL, active_exec_count = 0, ended_at = ?, failure_code = ? WHERE thread_id = ? AND status = 'running'",
    ).run(nowIso(), reason, threadId);
    return Number(res.changes);
  }

  failOrphanSecretaryRuns(): number {
    const ts = nowIso();
    const res = stmt(
      this.db,
      `UPDATE runs
       SET status = 'failed', active_bot_id = NULL, active_exec_count = 0, ended_at = ?, failure_code = 'interrupted'
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind IN ('secretary', 'standalone'))`,
    ).run(ts);
    stmt(this.db, "UPDATE runs SET active_exec_count = 0 WHERE active_exec_count <> 0").run();
    return Number(res.changes);
  }

  getActiveRunInfo(threadId: string): {
    id: string;
    ownerKind: RunOwnerKind;
    activeExecCount: number;
    lastHeartbeatAt: string | null;
  } | null {
    const row = stmt(
      this.db,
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

  isHumanRunning(threadId: string): boolean {
    return this.getActiveRunInfo(threadId)?.ownerKind === "human";
  }

  listActiveHumanWorkerIds(): Set<string> {
    const rows = stmt(
      this.db,
      `SELECT r.thread_id FROM runs r
       JOIN threads t ON t.id = r.thread_id
       WHERE r.status = 'running' AND r.owner_kind = 'human' AND t.session_kind = 'worker'`,
    ).all();
    return new Set(rows.map((r) => String(r.thread_id)));
  }

  listActiveRunThreadIds(): Set<string> {
    const rows = stmt(this.db, "SELECT thread_id FROM runs WHERE status = 'running'").all();
    return new Set(rows.map((r) => String(r.thread_id)));
  }

  touchRunHeartbeat(threadId: string, runId?: string): void {
    const ts = nowIso();
    if (runId) {
      stmt(
        this.db,
        "UPDATE runs SET last_heartbeat_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
      ).run(ts, threadId, runId);
    } else {
      stmt(
        this.db,
        "UPDATE runs SET last_heartbeat_at = ? WHERE thread_id = ? AND status = 'running'",
      ).run(ts, threadId);
    }
  }

  adjustRunActiveExecCount(threadId: string, runId: string, delta: number): number {
    const row = stmt(
      this.db,
      "SELECT active_exec_count FROM runs WHERE thread_id = ? AND id = ? AND status = 'running'",
    ).get(threadId, runId);
    if (!row) return 0;
    const next = Math.max(0, Number(row.active_exec_count ?? 0) + delta);
    stmt(
      this.db,
      "UPDATE runs SET active_exec_count = ?, last_heartbeat_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
    ).run(next, nowIso(), threadId, runId);
    return next;
  }

  hasRunningWorkerOrExecOnTopic(topicId: string): boolean {
    const row = stmt(
      this.db,
      `SELECT 1 AS hit FROM threads t
       LEFT JOIN runs r ON r.thread_id = t.id AND r.status = 'running'
       WHERE t.topic_id = ? AND t.session_kind = 'worker'
         AND (t.worker_state = 'running' OR r.id IS NOT NULL OR COALESCE(r.active_exec_count, 0) > 0)
       LIMIT 1`,
    ).get(topicId);
    return Boolean(row);
  }

  listOrphanRunningWorkers() {
    const rows = stmt(
      this.db,
      `SELECT t.*, tp.title AS topic_title
       FROM threads t
       JOIN topics tp ON tp.id = t.topic_id
       WHERE t.session_kind = 'worker'
         AND (t.worker_state = 'running' OR EXISTS (
           SELECT 1 FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'
         ))`,
    ).all();
    return rows.map((row) => {
      const worker = workerFromRow(row);
      const runRows = stmt(
        this.db,
        "SELECT id FROM runs WHERE thread_id = ? AND status = 'running'",
      ).all(worker.id);
      const lastUser = stmt(
        this.db,
        "SELECT text FROM messages WHERE thread_id = ? AND bot_id IS NULL ORDER BY position DESC LIMIT 1",
      ).get(worker.id);
      return {
        worker,
        topicTitle: decodeText(row.topic_title),
        activeRunIds: runRows.map((r) => String(r.id)),
        lastUserTask: lastUser ? decodeText(lastUser.text) : "",
      };
    });
  }

  getAttentionItem = (id: string): AttentionItem | null => this.topics.getAttentionItem(id);

  appendUserMessage(threadId: string, text: string): string {
    const id = randomUUID();
    stmt(
      this.db,
      `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, NULL, NULL)`,
    ).run(threadId, id, threadId, encodeText(text), nowIso());
    return id;
  }

  createAttentionItem = (input: Parameters<TopicStore["createAttentionItem"]>[0]) =>
    this.topics.createAttentionItem(input);
  listAttentionItems = (filter?: Parameters<TopicStore["listAttentionItems"]>[0]) =>
    this.topics.listAttentionItems(filter);
  resolveAttentionItem = (id: string, status: "resolved" | "dismissed") =>
    this.topics.resolveAttentionItem(id, status);
  findOpenAttentionForWorker = (
    workerSessionId: string,
    type: AttentionItemType,
    blocker?: string,
  ): AttentionItem | null => this.topics.findOpenAttentionForWorker(workerSessionId, type, blocker);
  resolveOpenAttentionForWorker = (
    workerSessionId: string,
    type: AttentionItemType,
    status: "resolved" | "dismissed",
  ): number => this.topics.resolveOpenAttentionForWorker(workerSessionId, type, status);

  createSchedule = (input: Parameters<TopicStore["createSchedule"]>[0]) =>
    this.topics.createSchedule(input);
  getSchedule = (id: string): Schedule | null => this.topics.getSchedule(id);
  listSchedules = (topicId?: string): Schedule[] => this.topics.listSchedules(topicId);
  listDueSchedules = (nowIsoStr: string): Schedule[] => this.topics.listDueSchedules(nowIsoStr);
  updateScheduleStatus = (id: string, status: ScheduleStatus, nextRunAt?: string | null) =>
    this.topics.updateScheduleStatus(id, status, nextRunAt);
  deleteSchedule = (id: string): boolean => this.topics.deleteSchedule(id);
  recordScheduleRun = (id: string, input: Parameters<TopicStore["recordScheduleRun"]>[1]) =>
    this.topics.recordScheduleRun(id, input);

  fencedTransaction<T>(
    threadId: string,
    expectedEpoch: number,
    operation: () => T,
  ): FencedCommitResult<T> {
    return this.transaction(() => {
      const row = stmt(this.db, "SELECT run_epoch FROM threads WHERE id = ?").get(threadId);
      const actualEpoch = row ? Number(row.run_epoch ?? 0) : -1;
      if (actualEpoch !== expectedEpoch) {
        return { committed: false, code: "stale_epoch", expectedEpoch, actualEpoch } as const;
      }
      return { committed: true, value: operation() } as const;
    });
  }

  transaction<T>(operation: () => T, begin = "BEGIN IMMEDIATE"): T {
    if (this.txDepth > 0) {
      const sp = `sp_desk_${this.txDepth++}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        const value = operation();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return value;
      } catch (error) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        throw error;
      } finally {
        this.txDepth--;
      }
    }
    this.txDepth++;
    this.db.exec(begin);
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.txDepth--;
    }
  }
}
