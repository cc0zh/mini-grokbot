import type { SQLOutputValue } from "node:sqlite";
import {
  type AttentionItem,
  attentionItemSchema,
  type MemoryItem,
  memoryItemSchema,
  type Schedule,
  type SecretarySession,
  type SnapshotRecord,
  scheduleSchema,
  secretarySessionSchema,
  snapshotRecordSchema,
  type TaskLifecycleMode,
  type TaskMeta,
  type TaskRewoundMessageGroup,
  type TaskStageVisit,
  type TaskTodo,
  type Topic,
  taskMetaSchema,
  topicSchema,
  type WorkerSession,
  workerReceiptSchema,
  workerSessionSchema,
} from "../contracts/index.js";
import { decodeText, nowIso } from "./sql-primitives.js";

export type Row = Record<string, SQLOutputValue>;
export { nowIso };

interface StoredTaskMetaJson {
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
}

export function parseTaskMetaFromThreadRow(row: Row): TaskMeta | null {
  let raw: StoredTaskMetaJson = {};
  try {
    raw = JSON.parse(String(row.meta_json ?? "{}")) as StoredTaskMetaJson;
  } catch {
    return null;
  }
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
    stages: JSON.parse(String(row.stages_json ?? "[]")),
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const workerFromRow = (row: Row): WorkerSession =>
  workerSessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "worker",
    topicId: row.topic_id,
    parentThreadId: row.parent_thread_id ?? null,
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

export const secretaryFromRow = (row: Row): SecretarySession =>
  secretarySessionSchema.parse({
    id: row.id,
    name: row.name,
    sessionKind: "secretary",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    handoffSummary:
      row.handoff_summary !== null && row.handoff_summary !== undefined
        ? String(decodeText(row.handoff_summary))
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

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
    checkpointId: row.checkpoint_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    snapshotId: row.snapshot_id ?? null,
    supersedesTargetId: row.supersedes_target_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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
