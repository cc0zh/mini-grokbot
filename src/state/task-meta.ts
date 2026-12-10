import type { DatabaseSync } from "node:sqlite";
import {
  type TaskLifecycleMode,
  type TaskMeta,
  type TaskRewoundMessageGroup,
  type TaskStageVisit,
  type TaskTodo,
  taskMetaSchema,
  workerReceiptSchema,
} from "../contracts/index.js";
import { threadMutations } from "./command-desk.js";
import { parseTaskMetaFromThreadRow } from "./row-mappers.js";
import { stmt } from "./storage-text.js";

const nowIso = () => new Date().toISOString();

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

export function isMessageExcludedByRewind(
  messageId: string,
  groups: readonly TaskRewoundMessageGroup[] | undefined,
): boolean {
  if (!groups || groups.length === 0) return false;
  return groups.some((g) => g.excludedMessageIds.includes(messageId));
}

function writeTaskMeta(db: DatabaseSync, meta: TaskMeta): void {
  const payload: StoredTaskMetaJson = {
    initialized: true,
    lifecycleMode: meta.lifecycleMode,
    stage: meta.stage,
    stageHistory: meta.stageHistory,
    bounceCount: meta.bounceCount,
    todos: meta.todos,
    originSessionId: meta.originSessionId,
    originMessageId: meta.originMessageId,
    originText: meta.originText,
    activeExecCount: meta.activeExecCount,
    rewoundMessageGroups: meta.rewoundMessageGroups,
  };
  threadMutations.saveTaskMeta(
    db,
    meta.taskId,
    JSON.stringify(payload),
    meta.lastHeartbeatAt,
    meta.undeliveredCompletion,
    meta.updatedAt,
  );
}

export function getTaskMeta(db: DatabaseSync, taskId: string): TaskMeta | null {
  const row = stmt(
    db,
    "SELECT id, meta_json, last_heartbeat_at, undelivered_completion, updated_at FROM threads WHERE id = ?",
  ).get(taskId);
  return row ? parseTaskMetaFromThreadRow(row) : null;
}

export function ensureTaskMeta(
  db: DatabaseSync,
  input: {
    taskId: string;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string | null;
    originSessionId?: string | null;
    originMessageId?: string | null;
    originText?: string;
  },
): TaskMeta {
  const existing = getTaskMeta(db, input.taskId);
  const ts = nowIso();
  if (!existing) {
    const stageHistory: TaskStageVisit[] = input.stage
      ? [{ stage: input.stage, enteredAt: ts, status: "active", checkpointId: null }]
      : [];
    const meta = taskMetaSchema.parse({
      taskId: input.taskId,
      lifecycleMode: input.lifecycleMode ?? "ephemeral",
      stage: input.stage ?? null,
      stageHistory,
      bounceCount: 0,
      todos: [],
      originSessionId: input.originSessionId ?? null,
      originMessageId: input.originMessageId ?? null,
      originText: input.originText ?? "",
      activeExecCount: 0,
      lastHeartbeatAt: ts,
      undeliveredCompletion: false,
      updatedAt: ts,
    });
    writeTaskMeta(db, meta);
    return meta;
  }
  const updated = taskMetaSchema.parse({
    ...existing,
    lifecycleMode: input.lifecycleMode ?? existing.lifecycleMode,
    originSessionId: input.originSessionId ?? existing.originSessionId,
    originMessageId: input.originMessageId ?? existing.originMessageId,
    originText: input.originText ? input.originText : existing.originText,
    lastHeartbeatAt: ts,
    updatedAt: ts,
  });
  writeTaskMeta(db, updated);
  return updated;
}

export function validateTaskStage(
  topicStages: readonly string[],
  stage: string | null | undefined,
):
  | { ok: true; stage: string | null | undefined }
  | { ok: false; code: "invalid_stage"; allowedStages: readonly string[] } {
  if (stage === undefined || stage === null) return { ok: true, stage };
  const trimmed = stage.trim();
  if (!trimmed) return { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  if (topicStages.length > 0) {
    return topicStages.includes(trimmed)
      ? { ok: true, stage: trimmed }
      : { ok: false, code: "invalid_stage", allowedStages: [...topicStages] };
  }
  if ([...trimmed].length > 16 || /[\s，,。；;：:（）()[\]|]/.test(trimmed)) {
    return { ok: false, code: "invalid_stage", allowedStages: [] };
  }
  return { ok: true, stage: trimmed };
}

function applyStageTransition(input: {
  existing: TaskMeta;
  topicStages: readonly string[];
  safePatchStage: string | null;
  nextHistory: TaskStageVisit[];
  ts: string;
  cleanNote: string | undefined;
  bounce?: boolean | undefined;
  markDone?: boolean | undefined;
  checkpointId?: string | null | undefined;
}): { nextStage: string | null; bounceDelta: number } {
  const { existing, topicStages, safePatchStage, nextHistory, ts, cleanNote } = input;
  const prevIdx = existing.stage ? topicStages.indexOf(existing.stage) : -1;
  const nextIdx = safePatchStage ? topicStages.indexOf(safePatchStage) : -1;
  const revisited =
    safePatchStage !== null && existing.stageHistory.some((e) => e.stage === safePatchStage);
  const isBounce =
    input.bounce === true || (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx) || revisited;
  const lastIdx = nextHistory.length - 1;
  const prevVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
  if (prevVisit && prevVisit.status === "active") {
    nextHistory[lastIdx] = { ...prevVisit, status: isBounce ? "bounced" : "passed" };
  }
  if (safePatchStage !== null) {
    nextHistory.push({
      stage: safePatchStage,
      enteredAt: ts,
      status: input.markDone ? "done" : "active",
      checkpointId: input.checkpointId ?? null,
      ...(cleanNote ? { note: cleanNote } : {}),
    });
  }
  return { nextStage: safePatchStage, bounceDelta: isBounce ? 1 : 0 };
}

function updateOrAppendTailVisit(
  nextHistory: TaskStageVisit[],
  targetStage: string | null,
  ts: string,
  cleanNote: string | undefined,
  markDone: boolean | undefined,
  checkpointId: string | null | undefined,
): void {
  const lastIdx = nextHistory.length - 1;
  const lastVisit = lastIdx >= 0 ? nextHistory[lastIdx] : undefined;
  const canAmend =
    lastVisit !== undefined &&
    lastVisit.status !== "bounced" &&
    (!cleanNote || !lastVisit.note || lastVisit.note === cleanNote);
  if (canAmend) {
    nextHistory[lastIdx] = {
      ...lastVisit,
      ...(markDone ? { status: "done" as const } : {}),
      ...(checkpointId !== undefined ? { checkpointId } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
    };
  } else if (targetStage && (markDone || cleanNote)) {
    nextHistory.push({
      stage: targetStage,
      enteredAt: ts,
      status: markDone ? "done" : "active",
      checkpointId: checkpointId ?? null,
      ...(cleanNote ? { note: cleanNote } : {}),
    });
  }
}

function applySameStageUpdate(input: {
  nextStage: string | null;
  topicStages: readonly string[];
  nextHistory: TaskStageVisit[];
  ts: string;
  cleanNote: string | undefined;
  bounce?: boolean | undefined;
  markDone?: boolean | undefined;
  checkpointId?: string | null | undefined;
}): { nextStage: string | null; bounceDelta: number } {
  const { nextStage, topicStages, nextHistory, ts, cleanNote } = input;
  const targetStage = nextStage ?? topicStages[0] ?? null;
  if (input.bounce === true) {
    if (targetStage) {
      nextHistory.push({
        stage: targetStage,
        enteredAt: ts,
        status: "bounced",
        checkpointId: input.checkpointId ?? null,
        ...(cleanNote ? { note: cleanNote } : {}),
      });
    }
    return { nextStage, bounceDelta: 1 };
  }
  if (cleanNote && targetStage && !input.markDone && input.checkpointId === undefined) {
    nextHistory.push({
      stage: targetStage,
      enteredAt: ts,
      status: "active",
      checkpointId: null,
      note: cleanNote,
    });
    return { nextStage, bounceDelta: 0 };
  }
  updateOrAppendTailVisit(
    nextHistory,
    targetStage,
    ts,
    cleanNote,
    input.markDone,
    input.checkpointId,
  );
  return { nextStage, bounceDelta: 0 };
}

export function updateTaskMeta(
  db: DatabaseSync,
  topicStages: readonly string[],
  taskId: string,
  patch: {
    stage?: string | null;
    bounce?: boolean;
    note?: string;
    todos?: TaskTodo[];
    lifecycleMode?: TaskLifecycleMode;
    checkpointId?: string | null;
    markDone?: boolean;
    addRewoundGroup?: TaskRewoundMessageGroup;
    restoreMessageIds?: readonly string[];
  },
): TaskMeta | null {
  const existing = getTaskMeta(db, taskId);
  if (!existing) return null;
  const ts = nowIso();
  const cleanNote = patch.note?.trim().slice(0, 300) || undefined;
  const nextHistory = existing.stageHistory.map((item) => ({ ...item }));
  let nextStage = existing.stage;
  let nextBounce = existing.bounceCount;
  const stageCheck = validateTaskStage(topicStages, patch.stage);
  const safePatchStage = stageCheck.ok ? stageCheck.stage : undefined;

  const stageResult =
    safePatchStage !== undefined && safePatchStage !== existing.stage
      ? applyStageTransition({
          existing,
          topicStages,
          safePatchStage,
          nextHistory,
          ts,
          cleanNote,
          bounce: patch.bounce,
          markDone: patch.markDone,
          checkpointId: patch.checkpointId,
        })
      : applySameStageUpdate({
          nextStage,
          topicStages,
          nextHistory,
          ts,
          cleanNote,
          bounce: patch.bounce,
          markDone: patch.markDone,
          checkpointId: patch.checkpointId,
        });
  nextStage = stageResult.nextStage;
  nextBounce += stageResult.bounceDelta;

  const restoreSet =
    patch.restoreMessageIds && patch.restoreMessageIds.length > 0
      ? new Set(patch.restoreMessageIds)
      : null;
  const baseRewoundGroups = restoreSet
    ? existing.rewoundMessageGroups
        .map((g) => ({
          ...g,
          excludedMessageIds: g.excludedMessageIds.filter((id) => !restoreSet.has(id)),
        }))
        .filter((g) => g.excludedMessageIds.length > 0)
    : existing.rewoundMessageGroups;
  const nextRewoundGroups = patch.addRewoundGroup
    ? [...baseRewoundGroups, patch.addRewoundGroup]
    : baseRewoundGroups;

  const updated = taskMetaSchema.parse({
    ...existing,
    lifecycleMode: patch.lifecycleMode ?? existing.lifecycleMode,
    stage: nextStage,
    stageHistory: nextHistory,
    bounceCount: nextBounce,
    todos: patch.todos ?? existing.todos,
    rewoundMessageGroups: nextRewoundGroups,
    lastHeartbeatAt: ts,
    updatedAt: ts,
  });
  writeTaskMeta(db, updated);
  return updated;
}

export function touchTaskHeartbeat(db: DatabaseSync, taskId: string): void {
  threadMutations.touchTaskHeartbeat(db, taskId, nowIso());
}

export function adjustTaskActiveExecCount(db: DatabaseSync, taskId: string, delta: number): number {
  const existing = getTaskMeta(db, taskId);
  if (!existing) return 0;
  const next = Math.max(0, existing.activeExecCount + delta);
  const ts = nowIso();
  writeTaskMeta(db, { ...existing, activeExecCount: next, lastHeartbeatAt: ts, updatedAt: ts });
  return next;
}

export function setTaskUndeliveredCompletion(
  db: DatabaseSync,
  taskId: string,
  undelivered: boolean,
): void {
  threadMutations.setTaskUndeliveredCompletion(db, taskId, undelivered, nowIso());
}

export function listStalledTaskCandidates(db: DatabaseSync, staleBeforeIso: string) {
  const rows = stmt(
    db,
    `SELECT id, topic_id, name, meta_json, last_heartbeat_at, undelivered_completion, updated_at
     FROM threads
     WHERE session_kind = 'worker' AND worker_state = 'running' AND last_heartbeat_at IS NOT NULL AND last_heartbeat_at < ?`,
  ).all(staleBeforeIso);
  return rows.map((row) => {
    const meta = parseTaskMetaFromThreadRow(row);
    return {
      taskId: String(row.id),
      topicId: String(row.topic_id),
      taskName: String(row.name),
      originSessionId: meta?.originSessionId ?? null,
      lastHeartbeatAt: String(row.last_heartbeat_at),
      activeExecCount: meta?.activeExecCount ?? 0,
    };
  });
}

export function listUndeliveredCompletedTasks(db: DatabaseSync) {
  const rows = stmt(
    db,
    `SELECT id, topic_id, name, last_receipt_json, meta_json, last_heartbeat_at, undelivered_completion, updated_at
     FROM threads
     WHERE session_kind = 'worker' AND worker_state = 'done' AND undelivered_completion = 1`,
  ).all();
  return rows.map((row) => {
    const meta = parseTaskMetaFromThreadRow(row);
    const receipt = row.last_receipt_json
      ? workerReceiptSchema.parse(JSON.parse(String(row.last_receipt_json)))
      : null;
    return {
      taskId: String(row.id),
      topicId: String(row.topic_id),
      taskName: String(row.name),
      originSessionId: meta?.originSessionId ?? null,
      summary: receipt?.summary ?? "后台任务已完成（巡检补投递）。",
    };
  });
}
