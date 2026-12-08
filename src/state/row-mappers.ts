import type { SQLOutputValue } from "node:sqlite";
import {
  type AttentionItem,
  attentionItemSchema,
  type Schedule,
  type SecretarySession,
  scheduleSchema,
  secretarySessionSchema,
  type Topic,
  topicSchema,
  type WorkerSession,
  workerReceiptSchema,
  workerSessionSchema,
} from "../contracts/index.js";
import { decodeText } from "./storage-text.js";
import { parseTaskMetaFromThreadRow } from "./task-meta.js";

export type Row = Record<string, SQLOutputValue>;
export const nowIso = () => new Date().toISOString();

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
