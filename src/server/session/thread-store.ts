import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";
import {
  type SecretarySession,
  type SessionKind,
  secretarySessionSchema,
  sessionKindSchema,
  type WorkerReceipt,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
  workerSessionSchema,
} from "../../shared/session-protocol.js";
import { encodeText, nowIso, stmt } from "../infra/sql-primitives.js";
import { secretaryFromRow, workerFromRow } from "./row-mappers.js";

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
    stmt(
      db,
      "UPDATE threads SET auto_retry_count = 0, updated_at = ? WHERE auto_retry_count <> 0",
    ).run(ts);
  },

  bumpThreadEpoch(db: DatabaseSync, threadId: string, ts: string): number {
    const row = stmt(
      db,
      "UPDATE threads SET run_epoch = run_epoch + 1, updated_at = ? WHERE id = ? RETURNING run_epoch",
    ).get(ts, threadId);
    return row ? Number(row.run_epoch ?? 0) : 0;
  },
});

export function createThreadStore(db: DatabaseSync) {
  function getSecretarySession(): SecretarySession | null {
    const row = stmt(db, "SELECT * FROM threads WHERE session_kind = 'secretary' LIMIT 1").get();
    return row ? secretaryFromRow(row) : null;
  }

  function getWorkerSession(workerSessionId: string): WorkerSession | null {
    const row = stmt(
      db,
      `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t WHERE t.id = ? AND t.session_kind IN ('coworker', 'subagent')`,
    ).get(workerSessionId);
    return row ? workerFromRow(row) : null;
  }

  return {
    ensureSecretarySession(name = "秘书控制台"): SecretarySession {
      const existing = getSecretarySession();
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
        db,
        `INSERT INTO threads (
         id, name, session_kind, agent_type, topic_id, parent_thread_id,
         workflow_run_id, workflow_node_id, dismissed_at, worker_state, last_receipt_json, depth, created_at, updated_at
       ) VALUES (?, ?, 'secretary', 'general', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?)`,
      ).run(session.id, session.name, ts, ts);
      return session;
    },

    getSecretarySession,

    countActiveCoworkers(topicId: string): number {
      const row = stmt(
        db,
        "SELECT COUNT(*) AS cnt FROM threads WHERE topic_id = ? AND session_kind = 'coworker' AND dismissed_at IS NULL",
      ).get(topicId);
      return Number(row?.cnt ?? 0);
    },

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
      const resolvedDepth = input.depth ?? 1;
      const resolvedSessionKind: "coworker" | "subagent" =
        input.sessionKind ??
        (isManagedWorkflowNode || resolvedDepth >= 2 ? "subagent" : "coworker");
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
        db,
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
    },

    dismissCoworker(workerSessionId: string, dismissedAtMs = Date.now()): WorkerSession | null {
      const ts = nowIso();
      const row = stmt(
        db,
        `UPDATE threads
       SET dismissed_at = COALESCE(dismissed_at, ?),
           worker_state = CASE WHEN worker_state = 'running' THEN 'paused' ELSE worker_state END,
           archived_at = COALESCE(archived_at, ?),
           updated_at = ?
       WHERE id = ? AND session_kind = 'coworker'
       RETURNING *`,
      ).get(Math.max(0, Math.trunc(dismissedAtMs)), ts, ts, workerSessionId);
      return row ? workerFromRow(row) : null;
    },

    updateWorkerSnapshotBinding(
      workerSessionId: string,
      patch: {
        activeSnapshotId?: string | null;
        allowedPacks?: readonly CapabilityPackId[] | null;
        agentType?: AgentType;
        workflowNodeId?: string | null;
      },
    ): WorkerSession | null {
      const existing = getWorkerSession(workerSessionId);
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
        db,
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
    },

    clearSnapshotBindings(snapshotIds: readonly string[]): number {
      if (snapshotIds.length === 0) return 0;
      const ts = nowIso();
      const clearStmt = stmt(
        db,
        "UPDATE threads SET active_snapshot_id = NULL, updated_at = ? WHERE active_snapshot_id = ?",
      );
      let cleared = 0;
      for (const snapshotId of snapshotIds) {
        cleared += Number(clearStmt.run(ts, snapshotId).changes);
      }
      return cleared;
    },

    getWorkerSession,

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
            db,
            `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t
           WHERE ${kindClause}${dismissedClause} AND t.topic_id = ?
           ORDER BY t.rowid`,
          ).all(topicId)
        : stmt(
            db,
            `SELECT t.*,
                  COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
           FROM threads t
           WHERE ${kindClause}${dismissedClause}
           ORDER BY t.rowid`,
          ).all();
      return rows.map(workerFromRow);
    },

    listSubagentSessionsByParent(parentThreadId: string): WorkerSession[] {
      return stmt(
        db,
        `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       WHERE t.session_kind = 'subagent' AND t.workflow_run_id IS NULL AND t.parent_thread_id = ?
       ORDER BY t.rowid ASC`,
      )
        .all(parentThreadId)
        .map(workerFromRow);
    },

    listWorkflowNodeSessions(workflowRunId: string): WorkerSession[] {
      return stmt(
        db,
        `SELECT t.*,
              COALESCE((SELECT MAX(r.active_exec_count) FROM runs r WHERE r.thread_id = t.id AND r.status = 'running'), 0) AS active_exec_count
       FROM threads t
       WHERE t.session_kind = 'subagent' AND t.workflow_run_id = ?
       ORDER BY t.rowid ASC`,
      )
        .all(workflowRunId)
        .map(workerFromRow);
    },

    updateWorkerState(workerSessionId: string, state: WorkerState): WorkerSession | null {
      const row = stmt(
        db,
        "UPDATE threads SET worker_state = ?, updated_at = ? WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *",
      ).get(state, nowIso(), workerSessionId);
      return row ? workerFromRow(row) : null;
    },

    saveWorkerReceipt(
      workerSessionId: string,
      receipt: WorkerReceipt,
      nextState: WorkerState,
    ): WorkerSession | null {
      const validated = workerReceiptSchema.parse(receipt);
      const row = stmt(
        db,
        "UPDATE threads SET worker_state = ?, last_receipt_json = ?, updated_at = ? WHERE id = ? AND session_kind IN ('coworker', 'subagent') RETURNING *",
      ).get(nextState, JSON.stringify(validated), nowIso(), workerSessionId);
      return row ? workerFromRow(row) : null;
    },

    hasThread(threadId: string): boolean {
      return Boolean(stmt(db, "SELECT 1 FROM threads WHERE id = ?").get(threadId));
    },

    getThreadKind(threadId: string): SessionKind | null {
      const row = stmt(db, "SELECT session_kind FROM threads WHERE id = ?").get(threadId);
      return row ? sessionKindSchema.parse(row.session_kind) : null;
    },

    getThreadTopicId(threadId: string): string | null {
      const row = stmt(db, "SELECT topic_id FROM threads WHERE id = ?").get(threadId);
      return row?.topic_id != null ? String(row.topic_id) : null;
    },

    hasRunningWorkerOrExecOnTopic(topicId: string): boolean {
      const row = stmt(
        db,
        `SELECT 1 AS hit FROM threads t
       LEFT JOIN runs r ON r.thread_id = t.id AND r.status = 'running'
       WHERE t.topic_id = ? AND t.session_kind IN ('coworker', 'subagent')
         AND (t.worker_state = 'running' OR r.id IS NOT NULL OR COALESCE(r.active_exec_count, 0) > 0)
       LIMIT 1`,
      ).get(topicId);
      return Boolean(row);
    },
  };
}
