import type { SQLOutputValue } from "node:sqlite";
import {
  type AttentionItem,
  attentionItemSchema,
  type Schedule,
  type SecretarySession,
  scheduleSchema,
  secretarySessionSchema,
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
import { decodeText } from "./storage-text.js";

export type Row = Record<string, SQLOutputValue>;
export const nowIso = () => new Date().toISOString();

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
  activeExecCount?: number;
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
    activeExecCount: Number(raw.activeExecCount ?? 0),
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
    memoryDoc: decodeText(row.memory_doc),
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
