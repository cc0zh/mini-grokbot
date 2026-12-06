import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  attentionItemSchema,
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
  runSchema,
  type Schedule,
  type ScheduleKind,
  type ScheduleStatus,
  type SecretarySession,
  scheduleSchema,
  secretarySessionSchema,
  type Topic,
  topicSchema,
  type UserMessage,
  userMessageSchema,
  V1_CAPABILITY_PACK_IDS,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
  workerSessionSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

function topicFromRow(row: Row): Topic {
  return topicSchema.parse({
    id: row.id,
    title: decodeText(row.title),
    capabilityPackIds: JSON.parse(String(row.capability_pack_ids ?? "[]")),
    autoDispatch: Number(row.auto_dispatch) === 1,
    memoryDoc: decodeText(row.memory_doc),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function workerFromRow(row: Row): WorkerSession {
  return workerSessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "worker",
    topicId: row.topic_id,
    parentThreadId: row.parent_thread_id ?? null,
    workerState: row.worker_state,
    lastReceipt: row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function secretaryFromRow(row: Row): SecretarySession {
  return secretarySessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "secretary",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function attentionFromRow(row: Row): AttentionItem {
  return attentionItemSchema.parse({
    id: row.id,
    type: row.type,
    status: row.status,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    pageId: row.page_id ?? null,
    payload: JSON.parse(String(row.payload_json ?? "{}")),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  });
}

function scheduleFromRow(row: Row): Schedule {
  return scheduleSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    kind: row.kind,
    cronExpr: row.cron_expr ?? null,
    runAt: row.run_at ?? null,
    taskPrompt: decodeText(row.task_prompt),
    status: row.status,
    lastDigestHash: row.last_digest_hash ?? null,
    lastRunAt: row.last_run_at ?? null,
    nextRunAt: row.next_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/**
 * Direct SQLite persistence store for Command Desk entities: topics, secretary/worker
 * sessions, attention queue items, and lightweight schedules.
 */
export class CommandDeskStore {
  private txDepth = 0;

  constructor(private readonly db: DatabaseSync) {}

  createTopic(input: {
    id?: string;
    title: string;
    capabilityPackIds?: readonly CapabilityPackId[];
    autoDispatch?: boolean;
    memoryDoc?: string;
  }): Topic {
    const ts = nowIso();
    const topic = topicSchema.parse({
      id: input.id ?? randomUUID(),
      title: input.title,
      capabilityPackIds: [...(input.capabilityPackIds ?? V1_CAPABILITY_PACK_IDS)],
      autoDispatch: input.autoDispatch ?? false,
      memoryDoc: input.memoryDoc ?? "",
      createdAt: ts,
      updatedAt: ts,
    });
    this.db
      .prepare(
        `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, memory_doc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        topic.id,
        encodeText(topic.title),
        JSON.stringify(topic.capabilityPackIds),
        topic.autoDispatch ? 1 : 0,
        encodeText(topic.memoryDoc),
        topic.createdAt,
        topic.updatedAt,
      );
    return topic;
  }

  getTopic(topicId: string): Topic | null {
    const row = this.db.prepare("SELECT * FROM topics WHERE id = ?").get(topicId);
    return row ? topicFromRow(row) : null;
  }

  listTopics(): Topic[] {
    return this.db.prepare("SELECT * FROM topics ORDER BY rowid").all().map(topicFromRow);
  }

  getTopicCapabilityPackIds(topicId: string): readonly CapabilityPackId[] {
    const topic = this.getTopic(topicId);
    return topic ? topic.capabilityPackIds : [];
  }

  readTopicMemory(
    actorTopicId: string,
    targetTopicId: string,
  ):
    | { ok: true; memoryDoc: string }
    | { ok: false; code: "cross_topic_denied" | "topic_not_found" } {
    if (actorTopicId !== targetTopicId) return { ok: false, code: "cross_topic_denied" };
    const topic = this.getTopic(targetTopicId);
    if (!topic) return { ok: false, code: "topic_not_found" };
    return { ok: true, memoryDoc: topic.memoryDoc };
  }

  writeTopicMemory(
    actorTopicId: string,
    targetTopicId: string,
    content: string,
  ): { ok: true; topic: Topic } | { ok: false; code: "cross_topic_denied" | "topic_not_found" } {
    if (actorTopicId !== targetTopicId) return { ok: false, code: "cross_topic_denied" };
    const ts = nowIso();
    const updated = this.db
      .prepare("UPDATE topics SET memory_doc = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(encodeText(content), ts, targetTopicId);
    if (!updated) return { ok: false, code: "topic_not_found" };
    return { ok: true, topic: topicFromRow(updated) };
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
    this.db
      .prepare(
        `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
         VALUES (?, ?, 'secretary', NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(session.id, session.name, ts, ts);
    return session;
  }

  getSecretarySession(): SecretarySession | null {
    const row = this.db
      .prepare("SELECT * FROM threads WHERE session_kind = 'secretary' LIMIT 1")
      .get();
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
    this.db
      .prepare(
        `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
         VALUES (?, ?, 'worker', ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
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
    const row = this.db
      .prepare("SELECT * FROM threads WHERE id = ? AND session_kind = 'worker'")
      .get(workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  listWorkerSessions(topicId?: string): WorkerSession[] {
    const rows = topicId
      ? this.db
          .prepare(
            "SELECT * FROM threads WHERE session_kind = 'worker' AND topic_id = ? ORDER BY rowid",
          )
          .all(topicId)
      : this.db.prepare("SELECT * FROM threads WHERE session_kind = 'worker' ORDER BY rowid").all();
    return rows.map(workerFromRow);
  }

  updateWorkerState(workerSessionId: string, state: WorkerState): WorkerSession | null {
    const ts = nowIso();
    const row = this.db
      .prepare(
        `UPDATE threads SET worker_state = ?, updated_at = ?
         WHERE id = ? AND session_kind = 'worker' RETURNING *`,
      )
      .get(state, ts, workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  saveWorkerReceipt(
    workerSessionId: string,
    receipt: WorkerReceipt,
    nextState: WorkerState,
  ): WorkerSession | null {
    const validated = workerReceiptSchema.parse(receipt);
    const ts = nowIso();
    const row = this.db
      .prepare(
        `UPDATE threads SET worker_state = ?, last_receipt_json = ?, updated_at = ?
         WHERE id = ? AND session_kind = 'worker' RETURNING *`,
      )
      .get(nextState, JSON.stringify(validated), ts, workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  listMessages(threadId: string): Message[] {
    return this.db
      .prepare(
        "SELECT id, text, created_at, bot_id, run_id FROM messages WHERE thread_id = ? ORDER BY position",
      )
      .all(threadId)
      .map((row) =>
        messageSchema.parse(
          row.bot_id === null
            ? {
                author: "user",
                id: row.id,
                text: decodeText(row.text),
                createdAt: row.created_at,
              }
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
    return Boolean(this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId));
  }

  getThreadKind(threadId: string): "secretary" | "worker" | null {
    const row = this.db.prepare("SELECT session_kind FROM threads WHERE id = ?").get(threadId);
    if (!row) return null;
    return row.session_kind === "secretary" ? "secretary" : "worker";
  }

  getActiveRunId(threadId: string): string | null {
    const row = this.db
      .prepare("SELECT id FROM runs WHERE thread_id = ? AND status = 'running' LIMIT 1")
      .get(threadId);
    return row ? String(row.id) : null;
  }

  getLatestRun(threadId: string): Run | null {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(threadId);
    if (!row) return null;
    const botIds = this.db
      .prepare("SELECT bot_id FROM run_bots WHERE thread_id = ? AND run_id = ? ORDER BY position")
      .all(threadId, String(row.id))
      .map((item) => String(item.bot_id));
    return runSchema.parse(
      row.status === "running"
        ? {
            id: row.id,
            inputMessageId: row.input_message_id,
            botIds,
            startedAt: row.started_at,
            status: "running",
            activeBotId: row.active_bot_id,
            handoffChainId: row.handoff_chain_id,
            hop: Number(row.hop),
          }
        : row.status === "completed"
          ? {
              id: row.id,
              inputMessageId: row.input_message_id,
              botIds,
              startedAt: row.started_at,
              endedAt: row.ended_at,
              status: "completed",
              handoffChainId: row.handoff_chain_id,
              hop: Number(row.hop),
            }
          : {
              id: row.id,
              inputMessageId: row.input_message_id,
              botIds,
              startedAt: row.started_at,
              endedAt: row.ended_at,
              reason: row.failure_code,
              status: "failed",
              handoffChainId: row.handoff_chain_id,
              hop: Number(row.hop),
            },
    );
  }

  ensureSystemBot(input: Bot): void {
    const bot = botSchema.parse(input);
    const existing = this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(bot.id);
    if (existing) return;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO bots (id, name, name_key, color, role_summary, instructions, allowed_tools, created_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        bot.id,
        bot.name,
        botNameKey(bot.name),
        bot.color,
        bot.roleSummary,
        bot.instructions,
        JSON.stringify(bot.allowedTools),
        ts,
      );
  }

  findRunBySubmission(
    threadId: string,
    submissionId: string,
  ): {
    runId: string;
    status: string;
    inputMessage: UserMessage;
    assistantMessage: BotMessage | null;
  } | null {
    const row = this.db
      .prepare(
        "SELECT id, input_message_id, status FROM runs WHERE thread_id = ? AND submission_id = ?",
      )
      .get(threadId, encodeText(submissionId));
    if (!row) return null;
    const inputRow = this.db
      .prepare("SELECT id, text, created_at FROM messages WHERE thread_id = ? AND id = ?")
      .get(threadId, String(row.input_message_id));
    if (!inputRow) return null;
    const inputMessage = userMessageSchema.parse({
      author: "user",
      id: inputRow.id,
      text: decodeText(inputRow.text),
      createdAt: inputRow.created_at,
    });
    const botRow = this.db
      .prepare(
        "SELECT id, text, created_at, bot_id, run_id FROM messages WHERE thread_id = ? AND run_id = ? AND bot_id IS NOT NULL ORDER BY position DESC LIMIT 1",
      )
      .get(threadId, String(row.id));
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
    return {
      runId: String(row.id),
      status: String(row.status),
      inputMessage,
      assistantMessage,
    };
  }

  startDeskRun(input: {
    threadId: string;
    botId: string;
    submissionId: string;
    userText: string;
    reuseLatestUserMessage?: boolean;
  }): { runId: string; inputMessage: UserMessage } {
    const ts = nowIso();
    let inputMessage: UserMessage | undefined;
    if (input.reuseLatestUserMessage) {
      const latestMsg = this.db
        .prepare(
          "SELECT id, text, created_at, bot_id FROM messages WHERE thread_id = ? ORDER BY position DESC LIMIT 1",
        )
        .get(input.threadId);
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
      this.db
        .prepare(
          `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
           VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, NULL, NULL)`,
        )
        .run(input.threadId, msgId, input.threadId, encodeText(input.userText), ts);
      inputMessage = userMessageSchema.parse({
        author: "user",
        id: msgId,
        text: input.userText,
        createdAt: ts,
      });
    }
    const runId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO runs (thread_id, id, submission_id, input_message_id, retry_run_id,
           handoff_chain_id, hop, handoff_note, active_bot_id, status, started_at)
         VALUES (?, ?, ?, ?, NULL, ?, 0, NULL, NULL, 'running', ?)`,
      )
      .run(input.threadId, runId, encodeText(input.submissionId), inputMessage.id, runId, ts);
    this.db
      .prepare("INSERT INTO run_bots (thread_id, run_id, position, bot_id) VALUES (?, ?, 0, ?)")
      .run(input.threadId, runId, input.botId);
    this.db
      .prepare("UPDATE runs SET active_bot_id = ? WHERE thread_id = ? AND id = ?")
      .run(input.botId, input.threadId, runId);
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
    this.db
      .prepare(
        `UPDATE runs SET status = 'completed', active_bot_id = NULL, ended_at = ?
         WHERE thread_id = ? AND id = ? AND status = 'running'`,
      )
      .run(ts, input.threadId, input.runId);
    this.db
      .prepare(
        `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, ?, ?)`,
      )
      .run(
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
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE runs SET status = 'failed', active_bot_id = NULL, ended_at = ?, failure_code = ?
         WHERE thread_id = ? AND id = ? AND status = 'running'`,
      )
      .run(ts, reason, threadId, runId);
  }

  failAllRunningRuns(threadId: string, reason: RunFailure): number {
    const ts = nowIso();
    const res = this.db
      .prepare(
        `UPDATE runs SET status = 'failed', active_bot_id = NULL, ended_at = ?, failure_code = ?
         WHERE thread_id = ? AND status = 'running'`,
      )
      .run(ts, reason, threadId);
    return Number(res.changes);
  }

  failOrphanSecretaryRuns(): number {
    return this.failAllRunningRuns("secretary", "interrupted");
  }

  listOrphanRunningWorkers(): Array<{
    worker: WorkerSession;
    topicTitle: string;
    activeRunIds: string[];
    lastUserTask: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT t.*, tp.title AS topic_title
         FROM threads t
         LEFT JOIN topics tp ON tp.id = t.topic_id
         WHERE t.session_kind = 'worker'
           AND (
             t.worker_state = 'running'
             OR EXISTS (SELECT 1 FROM runs r WHERE r.thread_id = t.id AND r.status = 'running')
           )
         ORDER BY t.rowid`,
      )
      .all();
    return rows.map((row) => {
      const worker = workerFromRow(row);
      const activeRunIds = this.db
        .prepare("SELECT id FROM runs WHERE thread_id = ? AND status = 'running'")
        .all(worker.id)
        .map((r) => String(r.id));
      const latestUser = this.db
        .prepare(
          "SELECT text FROM messages WHERE thread_id = ? AND bot_id IS NULL ORDER BY position DESC LIMIT 1",
        )
        .get(worker.id);
      const decodedTitle = row.topic_title != null ? decodeText(row.topic_title) : null;
      const decodedTask = latestUser?.text != null ? decodeText(latestUser.text) : null;
      return {
        worker,
        topicTitle:
          typeof decodedTitle === "string" && decodedTitle ? decodedTitle : worker.topicId,
        activeRunIds,
        lastUserTask: typeof decodedTask === "string" ? decodedTask : "",
      };
    });
  }

  getAttentionItem(id: string): AttentionItem | null {
    const row = this.db.prepare("SELECT * FROM attention_items WHERE id = ?").get(id);
    return row ? attentionFromRow(row) : null;
  }

  appendUserMessage(threadId: string, text: string): string {
    const id = randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, NULL, NULL)`,
      )
      .run(threadId, id, threadId, encodeText(text), ts);
    return id;
  }

  createAttentionItem(input: {
    type: AttentionItemType;
    topicId: string;
    workerSessionId?: string | null;
    pageId?: string | null;
    payload?: Record<string, unknown>;
  }): AttentionItem {
    const ts = nowIso();
    const item = attentionItemSchema.parse({
      id: randomUUID(),
      type: input.type,
      status: "open",
      topicId: input.topicId,
      workerSessionId: input.workerSessionId ?? null,
      pageId: input.pageId ?? null,
      payload: input.payload ?? {},
      createdAt: ts,
      updatedAt: ts,
      resolvedAt: null,
    });
    this.db
      .prepare(
        `INSERT INTO attention_items (id, type, status, topic_id, worker_session_id, page_id, payload_json, created_at, updated_at, resolved_at)
         VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        item.id,
        item.type,
        item.topicId,
        item.workerSessionId,
        item.pageId,
        JSON.stringify(item.payload),
        ts,
        ts,
      );
    return item;
  }

  listAttentionItems(filter?: { status?: AttentionItemStatus; topicId?: string }): AttentionItem[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.topicId) {
      clauses.push("topic_id = ?");
      params.push(filter.topicId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM attention_items ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...params)
      .map(attentionFromRow);
  }

  resolveAttentionItem(id: string, status: "resolved" | "dismissed"): AttentionItem | null {
    const ts = nowIso();
    const row = this.db
      .prepare(
        `UPDATE attention_items SET status = ?, updated_at = ?, resolved_at = ?
         WHERE id = ? RETURNING *`,
      )
      .get(status, ts, ts, id);
    return row ? attentionFromRow(row) : null;
  }

  findOpenAttentionForWorker(
    workerSessionId: string,
    type: AttentionItemType,
    blocker?: string,
  ): AttentionItem | null {
    const items = this.db
      .prepare(
        `SELECT * FROM attention_items
         WHERE worker_session_id = ? AND type = ? AND status = 'open'
         ORDER BY rowid DESC`,
      )
      .all(workerSessionId, type)
      .map(attentionFromRow);
    if (!blocker) return items[0] ?? null;
    return items.find((item) => item.payload.blocker === blocker) ?? null;
  }

  resolveOpenAttentionForWorker(
    workerSessionId: string,
    type: AttentionItemType,
    status: "resolved" | "dismissed",
  ): number {
    const ts = nowIso();
    const res = this.db
      .prepare(
        `UPDATE attention_items SET status = ?, updated_at = ?, resolved_at = ?
         WHERE worker_session_id = ? AND type = ? AND status = 'open'`,
      )
      .run(status, ts, ts, workerSessionId, type);
    return Number(res.changes);
  }

  createSchedule(input: {
    topicId: string;
    workerSessionId?: string | null;
    kind: ScheduleKind;
    cronExpr?: string | null;
    runAt?: string | null;
    taskPrompt: string;
    nextRunAt?: string | null;
  }): Schedule {
    const ts = nowIso();
    const schedule = scheduleSchema.parse({
      id: randomUUID(),
      topicId: input.topicId,
      workerSessionId: input.workerSessionId ?? null,
      kind: input.kind,
      cronExpr: input.cronExpr ?? null,
      runAt: input.runAt ?? null,
      taskPrompt: input.taskPrompt,
      status: "active",
      lastDigestHash: null,
      lastRunAt: null,
      nextRunAt: input.nextRunAt ?? input.runAt ?? null,
      createdAt: ts,
      updatedAt: ts,
    });
    this.db
      .prepare(
        `INSERT INTO schedules (id, topic_id, worker_session_id, kind, cron_expr, run_at, task_prompt, status, last_digest_hash, last_run_at, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        schedule.id,
        schedule.topicId,
        schedule.workerSessionId,
        schedule.kind,
        schedule.cronExpr,
        schedule.runAt,
        encodeText(schedule.taskPrompt),
        schedule.status,
        schedule.nextRunAt,
        ts,
        ts,
      );
    return schedule;
  }

  getSchedule(id: string): Schedule | null {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id);
    return row ? scheduleFromRow(row) : null;
  }

  listSchedules(topicId?: string): Schedule[] {
    const rows = topicId
      ? this.db.prepare("SELECT * FROM schedules WHERE topic_id = ? ORDER BY rowid").all(topicId)
      : this.db.prepare("SELECT * FROM schedules ORDER BY rowid").all();
    return rows.map(scheduleFromRow);
  }

  updateScheduleStatus(id: string, status: ScheduleStatus): Schedule | null {
    const ts = nowIso();
    const row = this.db
      .prepare("UPDATE schedules SET status = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(status, ts, id);
    return row ? scheduleFromRow(row) : null;
  }

  deleteSchedule(id: string): boolean {
    const res = this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    return res.changes > 0;
  }

  recordScheduleRun(
    id: string,
    input: { digestHash: string; ranAt?: string; markCompleted?: boolean },
  ): Schedule | null {
    const ts = input.ranAt ?? nowIso();
    const nextStatus = input.markCompleted ? "completed" : undefined;
    const row = nextStatus
      ? this.db
          .prepare(
            `UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, status = ?, updated_at = ?
             WHERE id = ? RETURNING *`,
          )
          .get(input.digestHash, ts, nextStatus, ts, id)
      : this.db
          .prepare(
            `UPDATE schedules SET last_digest_hash = ?, last_run_at = ?, updated_at = ?
             WHERE id = ? RETURNING *`,
          )
          .get(input.digestHash, ts, ts, id);
    return row ? scheduleFromRow(row) : null;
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
