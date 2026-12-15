import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AgentType,
  type AssistantMessage,
  type AttentionItem,
  type AttentionItemType,
  assistantMessageSchema,
  type CapabilityPackId,
  type EpochFenceToken,
  type Message,
  type MessageSenderKind,
  type RawLlmUsage,
  type Run,
  type RunFailure,
  type RunOwnerKind,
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
import {
  messageFromRow,
  nowIso,
  type Row,
  runFromRow,
  secretaryFromRow,
  workerFromRow,
} from "./row-mappers.js";
import { decodeText, encodeText, stmt } from "./sql-primitives.js";
import { TopicStore } from "./topic-store.js";

export type FencedCommitResult<T> =
  | { committed: true; value: T }
  | { committed: false; code: "stale_epoch"; expectedEpoch: number; actualEpoch: number };

const OWNER_SENDER_MAP: Partial<Record<RunOwnerKind, MessageSenderKind>> = {
  human: "user",
  secretary: "secretary",
  schedule: "secretary",
};

function sqlUsageParams(
  usage?: RawLlmUsage,
): readonly [number | null, number | null, number | null, number | null] {
  if (!usage) return [null, null, null, null];
  return [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
}

function inferDefaultUserSenderKind(
  ownerKind: RunOwnerKind | undefined,
  userText: string,
): MessageSenderKind {
  const trimmed = userText.trim();
  if (trimmed.startsWith("<desk-updates")) {
    return /kind="workflow_/.test(trimmed) ? "workflow" : "coworker";
  }
  return (ownerKind ? OWNER_SENDER_MAP[ownerKind] : undefined) ?? "user";
}

function inferDefaultAssistantSenderKind(row: Row | undefined): MessageSenderKind {
  if (!row) return "coworker";
  if (row.session_kind === "secretary") return "secretary";
  if (row.session_kind === "subagent") {
    return row.workflow_run_id ? "workflow" : "subagent";
  }
  return "coworker";
}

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

  updateMetaJsonOnly(db: DatabaseSync, threadId: string, metaJson: string, ts: string): void {
    stmt(db, "UPDATE threads SET meta_json = ?, updated_at = ? WHERE id = ?").run(
      metaJson,
      ts,
      threadId,
    );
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
      agentType: "general",
      topicId: null,
      parentThreadId: null,
      workerState: null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO threads (
         id, name, session_kind, agent_type, topic_id, parent_thread_id,
         workflow_run_id, workflow_node_id, dismissed_at, worker_state, last_receipt_json, depth, created_at, updated_at
       ) VALUES (?, ?, 'secretary', 'general', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?)`,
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

  countActiveCoworkers(topicId: string): number {
    const row = stmt(
      this.db,
      "SELECT COUNT(*) AS cnt FROM threads WHERE topic_id = ? AND session_kind = 'coworker' AND dismissed_at IS NULL",
    ).get(topicId);
    return Number(row?.cnt ?? 0);
  }

  createWorkerSession(input: {
    id?: string;
    topicId: string;
    name: string;
    sessionKind?: "coworker" | "subagent";
    agentType?: AgentType;
    parentThreadId?: string | null;
    workflowRunId?: string | null;
    workflowNodeId?: string | null;
    workerState?: WorkerState;
    depth?: number;
    activeSnapshotId?: string | null;
    allowedPacks?: readonly CapabilityPackId[] | null;
  }): WorkerSession {
    const ts = nowIso();
    const isManagedWorkflowNode = Boolean(input.workflowRunId && input.workflowNodeId);
    const resolvedDepth = input.depth ?? (isManagedWorkflowNode ? 1 : 1);
    const resolvedSessionKind: "coworker" | "subagent" =
      input.sessionKind ?? (isManagedWorkflowNode || resolvedDepth >= 2 ? "subagent" : "coworker");
    const resolvedAgentType: AgentType =
      input.agentType ?? (resolvedSessionKind === "subagent" ? "worker" : "general");
    const worker = workerSessionSchema.parse({
      id: input.id ?? randomUUID(),
      name: input.name,
      sessionKind: resolvedSessionKind,
      agentType: resolvedAgentType,
      topicId: input.topicId,
      parentThreadId: input.parentThreadId ?? null,
      workflowRunId: isManagedWorkflowNode ? (input.workflowRunId ?? null) : null,
      workflowNodeId: isManagedWorkflowNode ? (input.workflowNodeId ?? null) : null,
      dismissedAt: null,
      handoffSummary: null,
      workerState: input.workerState ?? "idle",
      lastReceipt: null,
      depth: resolvedDepth,
      activeSnapshotId: input.activeSnapshotId ?? null,
      allowedPacks: input.allowedPacks ? [...input.allowedPacks] : null,
      createdAt: ts,
      updatedAt: ts,
    });
    stmt(
      this.db,
      `INSERT INTO threads (
         id, name, session_kind, agent_type, topic_id, parent_thread_id,
         workflow_run_id, workflow_node_id, dismissed_at, worker_state,
         last_receipt_json, depth, active_snapshot_id, allowed_packs_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
    ).run(
      worker.id,
      worker.name,
      worker.sessionKind,
      worker.agentType,
      worker.topicId,
      worker.parentThreadId,
      worker.workflowRunId,
      worker.workflowNodeId,
      worker.workerState,
      worker.depth,
      worker.activeSnapshotId,
      worker.allowedPacks ? JSON.stringify(worker.allowedPacks) : null,
      ts,
      ts,
    );
    return worker;
  }

  dismissCoworker(workerSessionId: string, dismissedAtMs = Date.now()): WorkerSession | null {
    const ts = nowIso();
    const row = stmt(
      this.db,
      `UPDATE threads
       SET dismissed_at = COALESCE(dismissed_at, ?),
           worker_state = CASE WHEN worker_state = 'running' THEN 'paused' ELSE worker_state END,
           archived_at = COALESCE(archived_at, ?),
           updated_at = ?
       WHERE id = ? AND session_kind = 'coworker'
       RETURNING *`,
    ).get(Math.max(0, Math.trunc(dismissedAtMs)), ts, ts, workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  updateWorkerSnapshotBinding(
    workerSessionId: string,
    patch: {
      activeSnapshotId?: string | null;
      allowedPacks?: readonly CapabilityPackId[] | null;
      agentType?: AgentType;
      workflowNodeId?: string | null;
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
    const nextAgentType = patch.agentType ?? existing.agentType;
    const nextNodeId =
      patch.workflowNodeId !== undefined ? patch.workflowNodeId : existing.workflowNodeId;
    const row = stmt(
      this.db,
      `UPDATE threads
       SET active_snapshot_id = ?, allowed_packs_json = ?, agent_type = ?, workflow_node_id = ?, updated_at = ?
       WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *`,
    ).get(
      nextSnapshotId,
      nextAllowedPacks ? JSON.stringify(nextAllowedPacks) : null,
      nextAgentType,
      nextNodeId,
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
       FROM threads t WHERE t.id = ? AND t.session_kind IN ('coworker', 'subagent')`,
    ).get(workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  listWorkerSessions(
    topicId?: string,
    options?: { includeSubagents?: boolean; includeDismissed?: boolean },
  ): WorkerSession[] {
    const includeSubagents = Boolean(options?.includeSubagents);
    const includeDismissed = Boolean(options?.includeDismissed);
    const kindClause = includeSubagents
      ? "t.session_kind IN ('coworker', 'subagent')"
      : "t.session_kind = 'coworker'";
    const dismissedClause = includeDismissed ? "" : " AND t.dismissed_at IS NULL";
    const rows = topicId
      ? stmt(
          this.db,
          `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t
           WHERE ${kindClause}${dismissedClause} AND t.topic_id = ?
           ORDER BY t.rowid`,
        ).all(topicId)
      : stmt(
          this.db,
          `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t
           WHERE ${kindClause}${dismissedClause}
           ORDER BY t.rowid`,
        ).all();
    return rows.map(workerFromRow);
  }

  listSubagentSessionsByParent(parentThreadId: string): WorkerSession[] {
    return stmt(
      this.db,
      `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       WHERE t.session_kind = 'subagent' AND t.workflow_run_id IS NULL AND t.parent_thread_id = ?
       ORDER BY t.rowid ASC`,
    )
      .all(parentThreadId)
      .map(workerFromRow);
  }

  listWorkflowNodeSessions(workflowRunId: string): WorkerSession[] {
    return stmt(
      this.db,
      `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       WHERE t.session_kind = 'subagent' AND t.workflow_run_id = ?
       ORDER BY t.rowid ASC`,
    )
      .all(workflowRunId)
      .map(workerFromRow);
  }

  updateWorkerState(workerSessionId: string, state: WorkerState): WorkerSession | null {
    const row = stmt(
      this.db,
      "UPDATE threads SET worker_state = ?, updated_at = ? WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *",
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
      "UPDATE threads SET worker_state = ?, last_receipt_json = ?, updated_at = ? WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *",
    ).get(nextState, JSON.stringify(validated), nowIso(), workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  listMessages(threadId: string): Message[] {
    return stmt(
      this.db,
      "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position",
    )
      .all(threadId)
      .map(messageFromRow);
  }

  listRuns(threadId: string, limit = 100): Run[] {
    return stmt(
      this.db,
      "SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at ASC, rowid ASC LIMIT ?",
    )
      .all(threadId, Math.min(500, Math.max(1, limit)))
      .map(runFromRow);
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
    return row ? runFromRow(row) : null;
  }

  findRunBySubmission(threadId: string, submissionId: string) {
    const row = stmt(
      this.db,
      "SELECT id, input_message_id, status FROM runs WHERE thread_id = ? AND submission_id = ?",
    ).get(threadId, encodeText(submissionId));
    if (!row) return null;
    const inputRow = stmt(
      this.db,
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
      this.db,
      "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? AND run_id = ? AND role = 'assistant' ORDER BY position DESC LIMIT 1",
    ).get(threadId, String(row.id));
    const assistantMessage = assistantRow
      ? assistantMessageSchema.parse(messageFromRow(assistantRow))
      : null;
    return { runId: String(row.id), status: String(row.status), inputMessage, assistantMessage };
  }

  private resolveDefaultUserSenderKind(
    threadId: string,
    ownerKind: RunOwnerKind,
    userText: string,
  ): MessageSenderKind {
    const trimmed = userText.trim();
    if (trimmed.startsWith("<desk-updates")) {
      return inferDefaultUserSenderKind(ownerKind, userText);
    }
    if (ownerKind === "human") return "user";
    if (ownerKind === "secretary" || ownerKind === "schedule") return "secretary";
    const threadRow = stmt(
      this.db,
      "SELECT session_kind, workflow_run_id, parent_thread_id FROM threads WHERE id = ?",
    ).get(threadId);
    if (threadRow?.workflow_run_id != null) {
      return "workflow";
    }
    if (threadRow?.session_kind === "subagent") {
      if (threadRow.parent_thread_id != null) {
        const parentRow = stmt(this.db, "SELECT session_kind FROM threads WHERE id = ?").get(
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
      input.senderKind ??
      this.resolveDefaultUserSenderKind(input.threadId, ownerKind, input.userText);
    let inputMessage: UserMessage | undefined;
    if (input.reuseLatestUserMessage) {
      const latestMsg = stmt(
        this.db,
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
        this.db,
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
      this.db,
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
      this.db,
      `UPDATE runs
       SET status = 'completed', active_exec_count = 0, ended_at = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
       WHERE thread_id = ? AND id = ? AND status = 'running'`,
    ).run(ts, ...sqlUsageParams(input.usage), input.threadId, input.runId);
    stmt(
      this.db,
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
  }

  failRun(threadId: string, runId: string, reason: RunFailure, usage?: RawLlmUsage): void {
    stmt(
      this.db,
      `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = ?,
           input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?
       WHERE thread_id = ? AND id = ? AND status = 'running'`,
    ).run(nowIso(), reason, ...sqlUsageParams(usage), threadId, runId);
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
         AND thread_id IN (SELECT id FROM threads WHERE session_kind = 'secretary')`,
    ).all();
    const affectedThreadIds = affectedRows.map((r) => String(r.thread_id));
    stmt(
      this.db,
      `UPDATE runs
       SET status = 'failed', active_exec_count = 0, ended_at = ?, failure_code = 'interrupted'
       WHERE status = 'running'
         AND thread_id IN (SELECT id FROM threads WHERE session_kind = 'secretary')`,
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
       WHERE r.status = 'running' AND r.owner_kind = 'human' AND t.session_kind IN ('coworker', 'subagent')`,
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
       WHERE t.topic_id = ? AND t.session_kind IN ('coworker', 'subagent')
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
       WHERE t.session_kind IN ('coworker', 'subagent')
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

  cloneThreadHistorySlice(
    sourceThreadId: string,
    targetThreadId: string,
    keptMessageIds: ReadonlySet<string>,
  ): { clonedMessageCount: number; runIdMap: Map<string, string> } {
    const runIdMap = new Map<string, string>();
    if (keptMessageIds.size === 0) return { clonedMessageCount: 0, runIdMap };
    const keptRows = stmt(
      this.db,
      "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? ORDER BY position ASC",
    )
      .all(sourceThreadId)
      .filter((r) => keptMessageIds.has(String(r.id)));
    const msgIdMap = new Map(keptRows.map((r) => [String(r.id), randomUUID()]));
    const getRun = stmt(this.db, "SELECT * FROM runs WHERE thread_id = ? AND id = ?");
    const insRun = stmt(
      this.db,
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
      this.db,
      "INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id) VALUES (?, ?, ?, 'user', ?, ?, ?, NULL)",
    );
    const insAsstMsg = stmt(
      this.db,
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
  }

  appendUserMessage(threadId: string, text: string, senderKind?: MessageSenderKind): string {
    const id = randomUUID();
    const resolvedSender = senderKind ?? inferDefaultUserSenderKind(undefined, text);
    stmt(
      this.db,
      `INSERT INTO messages (thread_id, id, position, role, sender_kind, text, created_at, run_id)
       VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), 'user', ?, ?, ?, NULL)`,
    ).run(threadId, id, threadId, resolvedSender, encodeText(text), nowIso());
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
  bindScheduleWorkerSession = (id: string, workerSessionId: string): Schedule | null =>
    this.topics.bindScheduleWorkerSession(id, workerSessionId);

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
