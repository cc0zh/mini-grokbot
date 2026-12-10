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
import {
  createAttentionRow,
  createScheduleRow,
  listAttentionRows,
  recordScheduleRunRow,
  resolveAttentionRow,
  updateScheduleRow,
} from "./desk-aux.js";
import { migrateTopicMemoryDocIfNeeded } from "./memory.js";
import {
  attentionFromRow,
  nowIso,
  scheduleFromRow,
  secretaryFromRow,
  topicFromRow,
  workerFromRow,
} from "./row-mappers.js";
import { type FencedCommitResult, runFencedCommit } from "./runtime-state.js";
import { decodeText, encodeText, stmt } from "./storage-text.js";

export class CommandDeskStore {
  private txDepth = 0;

  constructor(private readonly db: DatabaseSync) {}

  createTopic(input: {
    id?: string;
    title: string;
    capabilityPackIds?: readonly CapabilityPackId[];
    autoDispatch?: boolean;
    memoryDoc?: string;
    workspacePath?: string | null;
    stages?: readonly string[];
  }): Topic {
    const ts = nowIso();
    const topic = topicSchema.parse({
      id: input.id ?? randomUUID(),
      title: input.title,
      capabilityPackIds: [...(input.capabilityPackIds ?? V1_CAPABILITY_PACK_IDS)],
      autoDispatch: input.autoDispatch ?? false,
      memoryDoc: "",
      workspacePath: input.workspacePath ?? null,
      stages: [...(input.stages ?? [])],
      archivedAt: null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, memory_doc, workspace_path, stages_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      topic.id,
      encodeText(topic.title),
      JSON.stringify(topic.capabilityPackIds),
      topic.autoDispatch ? 1 : 0,
      encodeText(topic.memoryDoc),
      topic.workspacePath,
      JSON.stringify(topic.stages),
      topic.createdAt,
      topic.updatedAt,
    );
    if (input.memoryDoc?.trim()) {
      migrateTopicMemoryDocIfNeeded(this.db, {
        topicId: topic.id,
        memoryDoc: input.memoryDoc,
        createdAt: topic.createdAt,
      });
    }
    return topic;
  }

  getTopic(topicId: string): Topic | null {
    const row = stmt(this.db, "SELECT * FROM topics WHERE id = ?").get(topicId);
    return row ? topicFromRow(row) : null;
  }

  listTopics(): Topic[] {
    return stmt(this.db, "SELECT * FROM topics ORDER BY rowid").all().map(topicFromRow);
  }

  updateTopic(
    topicId: string,
    patch: {
      title?: string;
      autoDispatch?: boolean;
      capabilityPackIds?: readonly CapabilityPackId[];
      memoryDoc?: string;
      workspacePath?: string | null;
      stages?: string[];
      archived?: boolean;
    },
  ): Topic | null {
    const existing = this.getTopic(topicId);
    if (!existing) return null;
    const ts = nowIso();
    const nextArchivedAt =
      patch.archived === true
        ? (existing.archivedAt ?? ts)
        : patch.archived === false
          ? null
          : existing.archivedAt;
    const nextAutoDispatch = patch.autoDispatch ?? existing.autoDispatch;
    const nextCapabilityPackIds = patch.capabilityPackIds
      ? [...patch.capabilityPackIds]
      : existing.capabilityPackIds;
    const row = stmt(
      this.db,
      `UPDATE topics
       SET title = ?, auto_dispatch = ?, capability_pack_ids = ?, memory_doc = ?, workspace_path = ?, stages_json = ?, archived_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      encodeText(patch.title ?? existing.title),
      nextAutoDispatch ? 1 : 0,
      JSON.stringify(nextCapabilityPackIds),
      encodeText(patch.memoryDoc ?? existing.memoryDoc),
      patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath,
      JSON.stringify(patch.stages ?? existing.stages),
      nextArchivedAt,
      ts,
      topicId,
    );
    return row ? topicFromRow(row) : null;
  }

  getTopicCapabilityPackIds(topicId: string): readonly CapabilityPackId[] {
    return this.getTopic(topicId)?.capabilityPackIds ?? [];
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

  getAttentionItem(id: string): AttentionItem | null {
    const row = stmt(this.db, "SELECT * FROM attention_items WHERE id = ?").get(id);
    return row ? attentionFromRow(row) : null;
  }

  appendUserMessage(threadId: string, text: string): string {
    const id = randomUUID();
    stmt(
      this.db,
      `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, NULL, NULL)`,
    ).run(threadId, id, threadId, encodeText(text), nowIso());
    return id;
  }

  createAttentionItem = (input: Parameters<typeof createAttentionRow>[1]) =>
    createAttentionRow(this.db, input);
  listAttentionItems = (filter?: Parameters<typeof listAttentionRows>[1]) =>
    listAttentionRows(this.db, filter);
  resolveAttentionItem = (id: string, status: "resolved" | "dismissed") =>
    resolveAttentionRow(this.db, id, status);

  findOpenAttentionForWorker(
    workerSessionId: string,
    type: AttentionItemType,
    blocker?: string,
  ): AttentionItem | null {
    const rows = stmt(
      this.db,
      "SELECT * FROM attention_items WHERE worker_session_id = ? AND type = ? AND status = 'open' ORDER BY created_at DESC",
    )
      .all(workerSessionId, type)
      .map(attentionFromRow);
    if (!blocker) return rows[0] ?? null;
    return rows.find((item) => item.payload.blocker === blocker) ?? null;
  }

  resolveOpenAttentionForWorker(
    workerSessionId: string,
    type: AttentionItemType,
    status: "resolved" | "dismissed",
  ): number {
    const ts = nowIso();
    const res = stmt(
      this.db,
      "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE worker_session_id = ? AND type = ? AND status = 'open'",
    ).run(status, ts, ts, workerSessionId, type);
    return Number(res.changes);
  }

  createSchedule = (input: Parameters<typeof createScheduleRow>[1]) =>
    createScheduleRow(this.db, input);
  getSchedule(id: string): Schedule | null {
    const row = stmt(this.db, "SELECT * FROM schedules WHERE id = ?").get(id);
    return row ? scheduleFromRow(row) : null;
  }
  listSchedules(topicId?: string): Schedule[] {
    const rows = topicId
      ? stmt(this.db, "SELECT * FROM schedules WHERE topic_id = ? ORDER BY rowid").all(topicId)
      : stmt(this.db, "SELECT * FROM schedules ORDER BY rowid").all();
    return rows.map(scheduleFromRow);
  }
  listDueSchedules(nowIsoStr: string): Schedule[] {
    return stmt(
      this.db,
      "SELECT * FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
    )
      .all(nowIsoStr)
      .map(scheduleFromRow);
  }
  updateScheduleStatus = (id: string, status: ScheduleStatus, nextRunAt?: string | null) =>
    updateScheduleRow(this.db, id, status, nextRunAt);
  deleteSchedule(id: string): boolean {
    return Number(stmt(this.db, "DELETE FROM schedules WHERE id = ?").run(id).changes) > 0;
  }

  recordScheduleRun = (id: string, input: Parameters<typeof recordScheduleRunRow>[2]) =>
    recordScheduleRunRow(this.db, id, input);

  fencedTransaction<T>(
    threadId: string,
    expectedEpoch: number,
    operation: () => T,
  ): FencedCommitResult<T> {
    return this.transaction(() => runFencedCommit(this.db, threadId, expectedEpoch, operation));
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
