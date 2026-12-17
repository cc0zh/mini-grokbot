import type { DatabaseSync } from "node:sqlite";
import type { AgentType } from "../contracts/agent-primitives.js";
import type { Message, WorkerReceipt } from "../contracts/domain.js";
import type { FrozenSessionL1Memory } from "../contracts/memory-schemas.js";
import type { InheritedFileReadBaseline } from "../contracts/receipt-schemas.js";
import type { SessionKind, WorkerState } from "../contracts/session-state.js";
import type { TraceSeedThread } from "../contracts/trace-schemas.js";
import {
  messageFromRow,
  parseRawThreadMeta,
  type Row,
  type StoredThreadMetaJson,
} from "./row-mappers.js";
import { decodeText, stmt } from "./sql-primitives.js";
import { getTaskMeta } from "./task-meta.js";
import { threadMutations } from "./thread-store.js";

const nowIso = () => new Date().toISOString();

export interface ThreadExecutionConfig {
  readonly verifyCommand: string | null;
  readonly writeScope: readonly string[] | null;
  readonly subagentMode: "scout" | "subworker" | null;
  readonly scoutHandoffConsumedRunId: string | null;
  readonly seededScoutRunIds: readonly string[];
}

export function getThreadExecutionConfig(
  db: DatabaseSync,
  threadId: string,
): ThreadExecutionConfig {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) {
    return {
      verifyCommand: null,
      writeScope: null,
      subagentMode: null,
      scoutHandoffConsumedRunId: null,
      seededScoutRunIds: [],
    };
  }
  const parsed = parseRawThreadMeta(row);
  const verifyCommand =
    typeof parsed.verifyCommand === "string" && parsed.verifyCommand.trim().length > 0
      ? parsed.verifyCommand.trim()
      : null;
  const writeScope = Array.isArray(parsed.writeScope)
    ? parsed.writeScope.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : null;
  const subagentMode =
    parsed.subagentMode === "scout" || parsed.subagentMode === "subworker"
      ? parsed.subagentMode
      : null;
  const scoutHandoffConsumedRunId =
    typeof parsed.scoutHandoffConsumedRunId === "string" &&
    parsed.scoutHandoffConsumedRunId.trim().length > 0
      ? parsed.scoutHandoffConsumedRunId.trim()
      : null;
  const seededScoutRunIds = Array.isArray(parsed.seededScoutRunIds)
    ? parsed.seededScoutRunIds.filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];
  return {
    verifyCommand,
    writeScope: writeScope && writeScope.length > 0 ? writeScope : null,
    subagentMode,
    scoutHandoffConsumedRunId,
    seededScoutRunIds,
  };
}

export function setThreadExecutionConfig(
  db: DatabaseSync,
  threadId: string,
  patch: {
    verifyCommand?: string | null;
    writeScope?: readonly string[] | null;
    subagentMode?: "scout" | "subworker" | null;
    scoutHandoffConsumedRunId?: string | null;
    seededScoutRunIds?: readonly string[] | null;
  },
): void {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return;
  const current: StoredThreadMetaJson = parseRawThreadMeta(row);
  if (patch.verifyCommand !== undefined) {
    current.verifyCommand = patch.verifyCommand?.trim() || null;
  }
  if (patch.writeScope !== undefined) {
    current.writeScope = patch.writeScope ? [...patch.writeScope] : [];
  }
  if (patch.subagentMode !== undefined) {
    if (patch.subagentMode) current.subagentMode = patch.subagentMode;
    else delete current.subagentMode;
  }
  if (patch.scoutHandoffConsumedRunId !== undefined) {
    if (patch.scoutHandoffConsumedRunId) {
      current.scoutHandoffConsumedRunId = patch.scoutHandoffConsumedRunId;
    } else {
      delete current.scoutHandoffConsumedRunId;
    }
  }
  if (patch.seededScoutRunIds !== undefined) {
    if (patch.seededScoutRunIds && patch.seededScoutRunIds.length > 0) {
      current.seededScoutRunIds = [...new Set(patch.seededScoutRunIds)];
    } else {
      delete current.seededScoutRunIds;
    }
  }
  threadMutations.updateMetaJsonOnly(db, threadId, JSON.stringify(current), nowIso());
}

export function getThreadInheritedFileReads(
  db: DatabaseSync,
  threadId: string,
): Record<string, InheritedFileReadBaseline> {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return {};
  const parsed = parseRawThreadMeta(row);
  if (!parsed.inheritedFileReads || typeof parsed.inheritedFileReads !== "object") return {};
  const out: Record<string, InheritedFileReadBaseline> = {};
  for (const [relPath, entry] of Object.entries(parsed.inheritedFileReads)) {
    if (
      entry &&
      typeof entry.path === "string" &&
      typeof entry.sha256 === "string" &&
      typeof entry.receiptId === "string"
    ) {
      out[relPath] = entry;
    }
  }
  return out;
}

export function mergeThreadInheritedFileReads(
  db: DatabaseSync,
  threadId: string,
  incoming: Readonly<Record<string, InheritedFileReadBaseline>>,
): number {
  const entries = Object.entries(incoming);
  if (entries.length === 0) return 0;
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return 0;
  const current: StoredThreadMetaJson = parseRawThreadMeta(row);
  const merged: Record<string, InheritedFileReadBaseline> = {
    ...(current.inheritedFileReads ?? {}),
  };
  for (const [relPath, item] of entries) {
    merged[relPath] = item;
  }
  current.inheritedFileReads = merged;
  threadMutations.updateMetaJsonOnly(db, threadId, JSON.stringify(current), nowIso());
  return entries.length;
}

export function setThreadHandoffBoundary(
  db: DatabaseSync,
  threadId: string,
  handoffSummary: string,
  boundaryMsgId: string | null,
): void {
  threadMutations.setHandoffBoundary(db, threadId, handoffSummary, boundaryMsgId, nowIso());
}

export function clearThreadHandoffBoundary(db: DatabaseSync, threadId: string): void {
  setThreadHandoffBoundary(db, threadId, "", null);
}

export function getThreadHandoffContext(
  db: DatabaseSync,
  threadId: string,
): { handoffSummary: string | null; boundaryMsgId: string | null } {
  const row = db
    .prepare("SELECT handoff_summary, handoff_boundary_msg_id FROM threads WHERE id = ?")
    .get(threadId);
  if (!row) return { handoffSummary: null, boundaryMsgId: null };
  const raw =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return {
    handoffSummary: raw.length > 0 ? raw : null,
    boundaryMsgId: row.handoff_boundary_msg_id ? String(row.handoff_boundary_msg_id) : null,
  };
}

export function resolveLiveTargetSessionId(
  db: DatabaseSync,
  targetSessionId: string | null | undefined,
): string {
  if (!targetSessionId || targetSessionId === "secretary") return "secretary";
  const row = db
    .prepare("SELECT id, session_kind, dismissed_at FROM threads WHERE id = ?")
    .get(targetSessionId);
  if (!row) return "secretary";
  if (row.session_kind === "coworker" && row.dismissed_at === null) {
    return String(row.id);
  }
  return "secretary";
}

export function listMessagesSinceHandoffBoundary(db: DatabaseSync, threadId: string): Message[] {
  const { boundaryMsgId } = getThreadHandoffContext(db, threadId);
  let minPos = 0;
  if (boundaryMsgId) {
    const posRow = db
      .prepare("SELECT position FROM messages WHERE thread_id = ? AND id = ?")
      .get(threadId, boundaryMsgId);
    if (posRow) {
      minPos = Number(posRow.position ?? 0);
    }
  }
  return stmt(
    db,
    "SELECT id, role, sender_kind, text, thinking_text, created_at, run_id FROM messages WHERE thread_id = ? AND position > ? ORDER BY position",
  )
    .all(threadId, minPos)
    .map(messageFromRow);
}

export function getThreadFrozenL1Memory(
  db: DatabaseSync,
  threadId: string,
): FrozenSessionL1Memory | null {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return null;
  const parsed = parseRawThreadMeta(row);
  if (!parsed.frozenL1Memory || !Array.isArray(parsed.frozenL1Memory.items)) return null;
  return parsed.frozenL1Memory;
}

export function setThreadFrozenL1Memory(
  db: DatabaseSync,
  threadId: string,
  frozen: FrozenSessionL1Memory | null,
): void {
  const row = stmt(db, "SELECT meta_json FROM threads WHERE id = ?").get(threadId) as
    | Row
    | undefined;
  if (!row) return;
  const { frozenL1Memory: _prev, ...rest } = parseRawThreadMeta(row);
  const next: StoredThreadMetaJson = frozen ? { ...rest, frozenL1Memory: frozen } : rest;
  threadMutations.updateMetaJsonOnly(db, threadId, JSON.stringify(next), nowIso());
}

export function getTraceSeedThread(db: DatabaseSync, threadId: string): TraceSeedThread | null {
  const row = stmt(
    db,
    `SELECT id, name, session_kind, agent_type, topic_id, parent_thread_id,
            workflow_run_id, workflow_node_id, dismissed_at, worker_state,
            last_receipt_json, handoff_summary, handoff_boundary_msg_id, meta_json,
            auto_retry_count, run_epoch, created_at, updated_at
     FROM threads WHERE id = ?`,
  ).get(threadId);
  if (!row) return null;
  let lastReceipt: WorkerReceipt | null = null;
  if (row.last_receipt_json) {
    try {
      lastReceipt = JSON.parse(String(row.last_receipt_json)) as WorkerReceipt;
    } catch {
      lastReceipt = null;
    }
  }
  return {
    id: String(row.id),
    name: String(row.name),
    sessionKind: row.session_kind as SessionKind,
    agentType: row.agent_type as AgentType,
    topicId: row.topic_id ? String(row.topic_id) : null,
    parentThreadId: row.parent_thread_id ? String(row.parent_thread_id) : null,
    workflowRunId: row.workflow_run_id ? String(row.workflow_run_id) : null,
    workflowNodeId: row.workflow_node_id ? String(row.workflow_node_id) : null,
    dismissedAt: row.dismissed_at != null ? Number(row.dismissed_at) : null,
    workerState: (row.worker_state as WorkerState | null) ?? null,
    lastReceipt,
    handoffSummary: row.handoff_summary ? decodeText(row.handoff_summary) : null,
    handoffBoundaryMsgId: row.handoff_boundary_msg_id ? String(row.handoff_boundary_msg_id) : null,
    metaJson: String(row.meta_json ?? "{}"),
    taskMeta: getTaskMeta(db, String(row.id)),
    autoRetryCount: Number(row.auto_retry_count ?? 0),
    runEpoch: Number(row.run_epoch ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
