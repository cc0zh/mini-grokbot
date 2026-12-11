import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AssistantMessage,
  type AttentionItem,
  type AttentionItemType,
  assistantMessageSchema,
  type CapabilityPackId,
  type EpochFenceToken,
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
import { decodeText, encodeText, stmt } from "./sql-primitives.js";
import { TopicStore } from "./topic-store.js";

export type FencedCommitResult<T> =
  | { committed: true; value: T }
  | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number };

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
         last_receipt_json, handoff_summary, handoff_boundary_msg_id, depth, archived_at, created_at, updated_at
       ) VALUES (?, ?, 'standalone', ?, ?, NULL, NULL, ?, NULL, 0, NULL, ?, ?)`,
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

export class SessionStore {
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
      `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, depth, created_at, updated_at)
       VALUES (?, ?, 'secretary', NULL, NULL, NULL, NULL, 0, ?, ?)`,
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
    depth?: number;
    activeSnapshotId?: string | null;
    allowedPacks?: readonly CapabilityPackId[] | null;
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
      depth: input.depth ?? 1,
      activeSnapshotId: input.activeSnapshotId ?? null,
      allowedPacks: input.allowedPacks ? [...input.allowedPacks] : null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO threads (
         id, name, session_kind, topic_id, parent_thread_id, worker_state,
         last_receipt_json, depth, active_snapshot_id, allowed_packs_json, created_at, updated_at
       ) VALUES (?, ?, 'worker', ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    ).run(
      worker.id,
      worker.name,
      worker.topicId,
      worker.parentThreadId,
      worker.workerState,
      worker.depth,
      worker.activeSnapshotId,
      worker.allowedPacks ? JSON.stringify(worker.allowedPacks) : null,
      ts,
      ts,
    );
    return worker;
  }

  updateWorkerSnapshotBinding(
    workerSessionId: string,
    patch: {
      activeSnapshotId?: string | null;
      allowedPacks?: readonly CapabilityPackId[] | null;
    },
  ): WorkerSession | null {
    const existing = this.getWorkerSession(workerSessionId);
    if (!existing) return null;
    const nextSnapshotId =
      patch.activeSnapshotId !== undefined ? patch.activeSnapshotId : existing.activeSnapshotId;
    const nextAllowedPacks =
      patch.allowedPacks !== undefined
        ? patch.allowedPacks
          ? [...patch.allowedPacks]
          : null
        : existing.allowedPacks;
    const row = stmt(
      this.db,
      `UPDATE threads
       SET active_snapshot_id = ?, allowed_packs_json = ?, updated_at = ?
       WHERE id = ? AND session_kind = 'worker' RETURNING *`,
    ).get(
      nextSnapshotId,
      nextAllowedPacks ? JSON.stringify(nextAllowedPacks) : null,
      nowIso(),
      workerSessionId,
    );
    return row ? workerFromRow(row) : null;
  }

  clearSnapshotBindings(snapshotIds: readonly string[]): number {
    if (snapshotIds.length === 0) return 0;
    const ts = nowIso();
    const clearStmt = stmt(
      this.db,
      "UPDATE threads SET active_snapshot_id = NULL, updated_at = ? WHERE active_snapshot_id = ?",
    );
    let cleared = 0;
    for (const snapshotId of snapshotIds) {
      cleared += Number(clearStmt.run(ts, snapshotId).changes);
    }
    return cleared;
  }

  getWorkerSession(workerSessionId: string): WorkerSession | null {
    const row = stmt(
      this.db,
      `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t WHERE t.id = ? AND t.session_kind = 'worker'`,
    ).get(workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  listWorkerSessions(topicId?: string): WorkerSession[] {
    const rows = topicId
      ? stmt(
          this.db,
          `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t WHERE t.session_kind = 'worker' AND t.topic_id = ? ORDER BY t.rowid`,
        ).all(topicId)
      : stmt(
          this.db,
          `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t WHERE t.session_kind = 'worker' ORDER BY t.rowid`,
        ).all();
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
      "SELECT id, role, text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position",
    )
      .all(threadId)
      .map((row) =>
        messageSchema.parse(
          row.role === "user"
            ? { author: "user", id: row.id, text: decodeText(row.text), createdAt: row.created_at }
            : {
                author: "assistant",
                id: row.id,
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

  getThreadTopicId(threadId: string): string | null {
    const row = stmt(this.db, "SELECT topic_id FROM threads WHERE id = ?").get(threadId);
    return row?.topic_id != null ? String(row.topic_id) : null;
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
    const base = {
      id: row.id,
      inputMessageId: row.input_message_id,
      ownerKind: row.owner_kind ?? "system",
      startedAt: row.started_at,
    };
    if (row.status === "running") {
      return runSchema.parse({ ...base, status: "running" });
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
    const assistantRow = stmt(
      this.db,
      "SELECT id, text, created_at, run_id FROM messages WHERE thread_id = ? AND run_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
    ).get(threadId, String(row.id));
    const assistantMessage = assistantRow
      ? assistantMessageSchema.parse({
          author: "assistant",
          id: assistantRow.id,
          runId: assistantRow.run_id,
          text: decodeText(assistantRow.text),
          createdAt: assistantRow.created_at,
        })
      : null;
    return { runId: String(row.id), status: String(row.status), inputMessage, assistantMessage };
  }

  startRun(input: {
    threadId: string;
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
        "SELECT id, role, text, created_at FROM messages WHERE thread_id = ? ORDER BY position DESC LIMIT 1",
      ).get(input.threadId);
      if (latestMsg && latestMsg.role === "user" && decodeText(latestMsg.text) === input.userText) {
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
        `INSERT INTO messages (thread_id, id, position, role, text, created_at, run_id)
         VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, NULL)`,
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
  }

  completeRun(input: { threadId: string; runId: string; replyText: string }): AssistantMessage {
    const ts = nowIso();
    const message = assistantMessageSchema.parse({
      author: "assistant",
      id: randomUUID(),
      runId: input.runId,
      text: input.replyText,
      createdAt: ts,
    });
    stmt(
      this.db,
      "UPDATE runs SET status = 'completed', active_exec_count = 0, ended_at = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
    ).run(ts, input.threadId, input.runId);
    stmt(
      this.db,
      `INSERT INTO messages (thread_id, id, position, role, text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'assistant', ?, ?, ?)`,
    ).run(input.threadId, message.id, input.threadId, encodeText(message.text), ts, message.runId);
    return message;
  }

  failRun(threadId: string, runId: string, reason: RunFailure): void {
    stmt(
      this.db,
      "UPDATE runs SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ? WHERE thread_id = ? AND id = ? AND status = 'running'",
    ).run(nowIso(), reason, threadId, runId);
  }

  failAllRunningRuns(threadId: string, reason: RunFailure): number {
    const res = stmt(
      this.db,
      "UPDATE runs SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ? WHERE thread_id = ? AND status = 'running'",
    ).run(nowIso(), reason, threadId);
    return Number(res.changes);
  }

  failOrphanControlRuns(): string[] {
    const ts = nowIso();
    const affectedRows = stmt(
      this.db,
      `SELECT DISTINCT thread_id FROM runs
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind IN ('secretary', 'standalone'))`,
    ).all();
    const affectedThreadIds = affectedRows.map((r) => String(r.thread_id));
    stmt(
      this.db,
      `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = 'interrupted'
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind IN ('secretary', 'standalone'))`,
    ).run(ts);
    stmt(this.db, "UPDATE runs SET active_exec_count = 0 WHERE active_exec_count <> 0").run();
    return affectedThreadIds;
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
      `SELECT t.*, tp.title AS topic_title,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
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
        "SELECT text FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position DESC LIMIT 1",
      ).get(worker.id);
      return {
        worker,
        topicTitle: decodeText(row.topic_title),
        activeRunIds: runRows.map((r) => String(r.id)),
        lastUserTask: lastUser ? decodeText(lastUser.text) : "",
      };
    });
  }

  appendUserMessage(threadId: string, text: string): string {
    const id = randomUUID();
    stmt(
      this.db,
      `INSERT INTO messages (thread_id, id, position, role, text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, NULL)`,
    ).run(threadId, id, threadId, encodeText(text), nowIso());
    return id;
  }

  getAttentionItem = (id: string): AttentionItem | null => this.topics.getAttentionItem(id);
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

  fencedTransaction<T>(fence: EpochFenceToken, operation: () => T): FencedCommitResult<T>;
  fencedTransaction<T>(
    threadId: string,
    expectedEpoch: number,
    operation: () => T,
  ): FencedCommitResult<T>;
  fencedTransaction<T>(
    threadOrFence: string | EpochFenceToken,
    epochOrOp: number | (() => T),
    maybeOp?: () => T,
  ): FencedCommitResult<T> {
    const threadId = typeof threadOrFence === "string" ? threadOrFence : threadOrFence.threadId;
    const expectedEpoch =
      typeof threadOrFence === "string" ? (epochOrOp as number) : threadOrFence.expectedEpoch;
    const operation = typeof epochOrOp === "function" ? epochOrOp : (maybeOp as () => T);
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
