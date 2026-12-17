import type { SQLOutputValue } from "node:sqlite";
import {
  type AttentionItem,
  attentionItemSchema,
  type Message,
  messageSchema,
  type RawLlmUsage,
  type Run,
  runSchema,
  type Schedule,
  type SecretarySession,
  scheduleSchema,
  secretarySessionSchema,
  type Topic,
  topicSchema,
  type WorkerSession,
  workerReceiptSchema,
  workerSessionSchema,
} from "../contracts/domain.js";
import {
  type FrozenSessionL1Memory,
  type MemoryDirtyReason,
  type MemoryItem,
  memoryItemSchema,
  type StoredMemoryRecord,
} from "../contracts/memory-schemas.js";
import type { InheritedFileReadBaseline } from "../contracts/receipt-schemas.js";
import {
  type SnapshotRecord,
  snapshotRecordSchema,
  type TaskLifecycleMode,
  type TaskMeta,
  type TaskRewoundMessageGroup,
  type TaskStageVisit,
  type TaskTodo,
  taskMetaSchema,
} from "../contracts/workspace-schemas.js";
import { decodeText, nowIso } from "./sql-primitives.js";

export type Row = Record<string, SQLOutputValue>;
export { nowIso };

export interface StoredThreadMetaJson {
  initialized?: boolean;
  lifecycleMode?: TaskLifecycleMode;
  stage?: string | null;
  stageHistory?: TaskStageVisit[];
  bounceCount?: number;
  todos?: TaskTodo[];
  originSessionId?: string | null;
  originMessageId?: string | null;
  originText?: string;
  rewoundMessageGroups?: TaskRewoundMessageGroup[];
  verifyCommand?: string | null;
  writeScope?: string[];
  subagentMode?: "scout" | "subworker";
  frozenL1Memory?: FrozenSessionL1Memory;
  inheritedFileReads?: Record<string, InheritedFileReadBaseline>;
  scoutHandoffConsumedRunId?: string | null;
  seededScoutRunIds?: string[];
}

export function parseRawThreadMeta(row: Row): StoredThreadMetaJson {
  try {
    return JSON.parse(String(row.meta_json ?? "{}")) as StoredThreadMetaJson;
  } catch {
    return {};
  }
}

export function parseTaskMetaFromThreadRow(row: Row): TaskMeta | null {
  const raw = parseRawThreadMeta(row);
  if (!raw.initialized) return null;
  const ts = String(row.updated_at ?? nowIso());
  return taskMetaSchema.parse({
    taskId: String(row.id),
    lifecycleMode: raw.lifecycleMode ?? "ephemeral",
    stage: raw.stage ?? null,
    stageHistory: Array.isArray(raw.stageHistory) ? raw.stageHistory : [],
    bounceCount: Number(raw.bounceCount ?? 0),
    todos: Array.isArray(raw.todos) ? raw.todos : [],
    originSessionId: raw.originSessionId ?? null,
    originMessageId: raw.originMessageId ?? null,
    originText: typeof raw.originText === "string" ? raw.originText : "",
    activeExecCount: Math.max(0, Number(row.active_exec_count ?? 0)),
    lastHeartbeatAt: String(row.last_heartbeat_at ?? ts),
    undeliveredCompletion: Number(row.undelivered_completion ?? 0) === 1,
    rewoundMessageGroups: Array.isArray(raw.rewoundMessageGroups) ? raw.rewoundMessageGroups : [],
    updatedAt: ts,
  });
}

export const topicFromRow = (row: Row): Topic =>
  topicSchema.parse({
    id: row.id,
    title: decodeText(row.title),
    capabilityPackIds: JSON.parse(String(row.capability_pack_ids ?? "[]")),
    autoDispatch: Number(row.auto_dispatch) === 1,
    memoryDoc: "",
    workspacePath: row.workspace_path ?? null,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const workerFromRow = (row: Row): WorkerSession => {
  const decodedSummary =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return workerSessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: row.session_kind === "subagent" ? "subagent" : "coworker",
    agentType: row.agent_type ?? "general",
    topicId: row.topic_id,
    parentThreadId: row.parent_thread_id ?? null,
    workflowRunId: row.workflow_run_id ?? null,
    workflowNodeId: row.workflow_node_id ?? null,
    dismissedAt:
      row.dismissed_at !== null && row.dismissed_at !== undefined ? Number(row.dismissed_at) : null,
    handoffSummary: decodedSummary.length > 0 ? decodedSummary : null,
    workerState: row.worker_state,
    lastReceipt: row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null,
    taskMeta: parseTaskMetaFromThreadRow(row),
    depth: row.depth !== null && row.depth !== undefined ? Number(row.depth) : 1,
    activeSnapshotId: row.active_snapshot_id ?? null,
    allowedPacks: row.allowed_packs_json ? JSON.parse(String(row.allowed_packs_json)) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
};

export const secretaryFromRow = (row: Row): SecretarySession => {
  const decodedSummary =
    row.handoff_summary !== null && row.handoff_summary !== undefined
      ? String(decodeText(row.handoff_summary))
      : "";
  return secretarySessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "secretary",
    agentType: "general",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    handoffSummary: decodedSummary.length > 0 ? decodedSummary : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
};

export const messageFromRow = (row: Row): Message => {
  const rawThinking =
    row.thinking_text !== null && row.thinking_text !== undefined
      ? decodeText(row.thinking_text)
      : "";
  const thinkingText = rawThinking.length > 0 ? rawThinking : null;
  if (row.role === "user") {
    return messageSchema.parse({
      author: "user",
      id: row.id,
      senderKind: row.sender_kind ?? "user",
      text: decodeText(row.text),
      createdAt: row.created_at,
    });
  }
  return messageSchema.parse({
    author: "assistant",
    id: row.id,
    runId: row.run_id,
    senderKind: row.sender_kind ?? "coworker",
    text: decodeText(row.text),
    thinkingText,
    createdAt: row.created_at,
  });
};

export const attentionFromRow = (row: Row): AttentionItem =>
  attentionItemSchema.parse({
    id: row.id,
    type: row.type,
    status: row.status,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    payload: JSON.parse(String(row.payload_json ?? "{}")),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  });

export const scheduleFromRow = (row: Row): Schedule =>
  scheduleSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    workerSessionId: row.worker_session_id ?? null,
    kind: row.kind,
    cronExpr: row.cron_expr ?? null,
    runAt: row.run_at ?? null,
    taskPrompt: decodeText(row.task_prompt),
    workflowPresetId: row.workflow_preset_id ?? null,
    workflowArgs: row.workflow_args_json ? JSON.parse(String(row.workflow_args_json)) : null,
    status: row.status,
    lastDigestHash: row.last_digest_hash ?? null,
    lastRunAt: row.last_run_at ?? null,
    nextRunAt: row.next_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const memoryItemFromRow = (row: Row): MemoryItem =>
  memoryItemSchema.parse({
    id: row.id,
    scope: row.scope,
    topicId: row.topic_id ?? null,
    kind: row.kind,
    summary: decodeText(row.summary),
    detail: decodeText(row.detail),
    source: row.source,
    checkpointId: null,
    originMessageId: row.origin_message_id ?? null,
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    snapshotId: null,
    supersedesTargetId: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const storedMemoryRecordFromRow = (row: Row): StoredMemoryRecord => ({
  item: memoryItemFromRow(row),
  keywords: row.keywords ? decodeText(row.keywords) : "",
  relPath: row.rel_path ? String(row.rel_path) : null,
  fileSha256: row.file_sha256 ? String(row.file_sha256) : null,
  dirtyReason:
    row.dirty_reason === "file_missing" || row.dirty_reason === "file_modified"
      ? (row.dirty_reason as MemoryDirtyReason)
      : null,
  appearances: Math.max(0, Number(row.appearances ?? 0)),
  hitCount: Math.max(0, Number(row.hit_count ?? 0)),
});

export const snapshotFromRow = (row: Row): SnapshotRecord =>
  snapshotRecordSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    parentSnapshotId: row.parent_snapshot_id ?? null,
    ownerThreadId: row.owner_thread_id ?? null,
    workflowRunId: row.workflow_run_id ?? null,
    branchKey: row.branch_key ?? "main",
    sandboxMode: row.sandbox_mode,
    status: row.status,
    sandboxRelDir: row.sandbox_rel_dir ?? null,
    baseManifest: JSON.parse(String(row.base_manifest_json ?? "{}")),
    headManifest: JSON.parse(String(row.head_manifest_json ?? "{}")),
    readSet: JSON.parse(String(row.read_set_json ?? "{}")),
    writeSet: JSON.parse(String(row.write_set_json ?? "[]")),
    verifyReceiptId: row.verify_receipt_id ?? null,
    verifySummary: decodeText(row.verify_summary),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

function extractRunUsage(row: Row): RawLlmUsage | undefined {
  const hasUsage =
    row.input_tokens != null ||
    row.output_tokens != null ||
    row.cache_read_tokens != null ||
    row.cache_write_tokens != null;
  if (!hasUsage) return undefined;
  return {
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cacheReadTokens: Number(row.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
  };
}

export const runFromRow = (row: Row): Run => {
  const usage = extractRunUsage(row);
  const base = {
    id: row.id,
    inputMessageId: row.input_message_id,
    ownerKind: row.owner_kind ?? "system",
    startedAt: row.started_at,
    ...(usage ? { usage } : {}),
  };
  if (row.status === "running") {
    return runSchema.parse({ ...base, status: "running" });
  }
  if (row.status === "completed") {
    return runSchema.parse({ ...base, status: "completed", endedAt: row.ended_at });
  }
  const rawDetail = row.failure_detail != null ? decodeText(row.failure_detail).trim() : "";
  return runSchema.parse({
    ...base,
    status: "failed",
    endedAt: row.ended_at,
    reason: row.failure_code,
    ...(rawDetail.length > 0 ? { detail: rawDetail } : {}),
  });
};
