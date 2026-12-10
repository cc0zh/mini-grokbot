import {
  type Checkpoint,
  type CheckpointKind,
  type DeskBlockedToolAttempt,
  type DeskQueuedUpdateKind,
  type Topic,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import {
  commitPreparedCheckpoint,
  diffManifests,
  prepareCheckpointDiffAssets,
} from "../state/checkpoints.js";
import { bindMemoriesToCheckpoint } from "../state/memory.js";
import {
  bumpThreadEpoch,
  getAutoRetryCount,
  isThreadEpochCurrent,
} from "../state/runtime-state.js";
import { getTaskMeta, isMessageExcludedByRewind, updateTaskMeta } from "../state/task-meta.js";
import {
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../state/workspace-fs.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import { type DeskRuntimeContext, MAX_CALLBACK_AUTO_RETRIES } from "./desk-types.js";
import { syncMirrorsForScope } from "./memory-operations.js";

export function sanitizeReceiptField(text: string): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replaceAll("\0", "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length <= 300) return cleaned;
  return `${chars.slice(0, 299).join("")}…`;
}

export function mergeEnrichedReceipt(
  receipt: WorkerReceipt,
  diffPaths: readonly string[],
): WorkerReceipt {
  const mergedFiles = [...new Set([...(receipt.changedFiles ?? []), ...diffPaths])]
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p.length <= 260 && !p.includes("\0"))
    .slice(0, 32);
  const unverified =
    receipt.verification || receipt.unverified
      ? receipt.unverified
      : mergedFiles.length > 0
        ? "未运行项目脚本验证"
        : undefined;
  return workerReceiptSchema.parse({
    status: receipt.status,
    summary: receipt.summary,
    ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
    ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
    ...(mergedFiles.length > 0 ? { changedFiles: mergedFiles } : {}),
    ...(receipt.verification ? { verification: receipt.verification } : {}),
    ...(unverified ? { unverified } : {}),
  });
}

export interface PreparedTaskCompletion {
  readonly guardedRunning: boolean;
  readonly staleEpoch?: boolean;
  readonly preparedCheckpoint: Checkpoint | null;
  readonly enrichedReceipt: WorkerReceipt;
  readonly markDone: boolean;
}

/**
 * Transaction Boundary Rule 1 (Phase 1 — outside SQLite tx):
 * Diff changed workspace files, copy CAS blobs, and write checkpoint manifest/transcript JSON.
 */
function scopeManifestForSiblingWorkers(params: {
  baselineManifest: Record<string, WorkspaceManifestEntry>;
  currentManifest: Record<string, WorkspaceManifestEntry>;
  trackedFiles: readonly string[];
  siblingActiveCount: number;
  ranProjectScript: boolean;
}): { effectiveCurrentManifest: Record<string, WorkspaceManifestEntry>; concurrencyNote: string } {
  if (params.siblingActiveCount <= 0) {
    return { effectiveCurrentManifest: params.currentManifest, concurrencyNote: "" };
  }
  const trackedPaths = new Set(params.trackedFiles);
  if (trackedPaths.size > 0 && !params.ranProjectScript) {
    const scoped: Record<string, WorkspaceManifestEntry> = { ...params.baselineManifest };
    for (const relPath of trackedPaths) {
      const nextEntry = params.currentManifest[relPath];
      if (nextEntry) scoped[relPath] = nextEntry;
      else delete scoped[relPath];
    }
    return { effectiveCurrentManifest: scoped, concurrencyNote: "" };
  }
  const hasDiff = diffManifests(params.baselineManifest, params.currentManifest).length > 0;
  return {
    effectiveCurrentManifest: params.currentManifest,
    concurrencyNote: hasDiff
      ? `\n[并发写入提示：同主题有 ${params.siblingActiveCount} 个并行 Worker 正在运行，工作区差异可能包含并发修改]`
      : "",
  };
}

export function prepareTaskCompletionCheckpoint(
  ctx: DeskRuntimeContext,
  input: {
    worker: WorkerSession;
    topic: Topic;
    baselineManifest: Record<string, WorkspaceManifestEntry>;
    receipt: WorkerReceipt;
    task: string;
    replyText: string;
    kind?: CheckpointKind;
    memoryIds?: readonly string[];
    expectedEpoch?: number;
    markDone?: boolean;
    ranProjectScript?: boolean;
  },
): PreparedTaskCompletion {
  if (input.expectedEpoch !== undefined) {
    const epochValid = ctx.store.transaction(
      () => isThreadEpochCurrent(ctx.db, input.worker.id, input.expectedEpoch as number),
      "BEGIN",
    );
    if (!epochValid) {
      return {
        guardedRunning: false,
        staleEpoch: true,
        preparedCheckpoint: null,
        enrichedReceipt: input.receipt,
        markDone: false,
      };
    }
  }

  const meta = ctx.store.transaction(() => getTaskMeta(ctx.db, input.worker.id), "BEGIN");
  const activeRun = ctx.store.transaction(
    () => ctx.store.getActiveRunInfo(input.worker.id),
    "BEGIN",
  );
  if ((meta?.activeExecCount ?? 0) > 0 || (activeRun?.activeExecCount ?? 0) > 0) {
    return {
      guardedRunning: true,
      preparedCheckpoint: null,
      enrichedReceipt: input.receipt,
      markDone: false,
    };
  }

  const effectiveKind = input.kind ?? "task_complete";
  const currentManifest = isBoundWorkspaceDir(input.topic.workspacePath)
    ? scanWorkspaceManifest(input.topic.workspacePath)
    : {};
  const siblingActiveCount = ctx.store.transaction(
    () =>
      ctx.store
        .listWorkerSessions(input.topic.id)
        .filter(
          (w) =>
            w.id !== input.worker.id &&
            (w.workerState === "running" || Boolean(ctx.store.getActiveRunId(w.id))),
        ).length,
    "BEGIN",
  );
  const { effectiveCurrentManifest, concurrencyNote } = scopeManifestForSiblingWorkers({
    baselineManifest: input.baselineManifest,
    currentManifest,
    trackedFiles: input.receipt.changedFiles ?? [],
    siblingActiveCount,
    ranProjectScript: Boolean(input.ranProjectScript),
  });
  const changedFiles = diffManifests(input.baselineManifest, effectiveCurrentManifest);
  const enrichedReceipt = mergeEnrichedReceipt(
    input.receipt,
    changedFiles.map((f) => f.path),
  );
  const markDone = input.markDone ?? input.receipt.status === "done";

  if (
    effectiveKind === "task_complete" &&
    changedFiles.length === 0 &&
    (input.memoryIds?.length ?? 0) === 0
  ) {
    return {
      guardedRunning: false,
      preparedCheckpoint: null,
      enrichedReceipt,
      markDone,
    };
  }

  const messages = ctx.store.transaction(
    () =>
      ctx.store
        .listMessages(input.worker.id)
        .filter((m) => !isMessageExcludedByRewind(m.id, meta?.rewoundMessageGroups)),
    "BEGIN",
  );

  const preparedCheckpoint = prepareCheckpointDiffAssets({
    topicId: input.topic.id,
    workspacePath: input.topic.workspacePath,
    baselineManifest: input.baselineManifest,
    currentManifest: effectiveCurrentManifest,
    taskId: input.worker.id,
    parentSessionId: meta?.originSessionId ?? input.worker.parentThreadId,
    originMessageId: meta?.originMessageId ?? null,
    stage: meta?.stage ?? input.topic.stages[0] ?? null,
    kind: effectiveKind,
    intentSummary: enrichedReceipt.summary,
    decisionNotes: `${input.replyText.slice(0, 600)}${concurrencyNote}`,
    transcript: {
      task: input.task,
      replyText: input.replyText,
      messages,
    },
  });

  return {
    guardedRunning: false,
    preparedCheckpoint,
    enrichedReceipt,
    markDone,
  };
}

/**
 * Transaction Boundary Rule 1 (Phase 2 — MUST be called inside the caller's single sync tx).
 */
export function commitPreparedTaskCompletionInTx(
  ctx: DeskRuntimeContext,
  input: {
    workerId: string;
    topic: Topic;
    prepared: PreparedTaskCompletion;
    memoryIds?: readonly string[];
    expectedEpoch?: number;
  },
): { checkpoint: Checkpoint | null; needsMirrorSync: boolean } {
  const { prepared } = input;
  if (!prepared.preparedCheckpoint) {
    if (prepared.markDone) {
      updateTaskMeta(ctx.db, input.topic.stages, input.workerId, {
        markDone: true,
        note: prepared.enrichedReceipt.summary,
      });
    }
    return { checkpoint: null, needsMirrorSync: false };
  }

  const cp = commitPreparedCheckpoint(ctx.db, prepared.preparedCheckpoint);
  let needsMirrorSync = false;
  if (input.memoryIds && input.memoryIds.length > 0) {
    if (
      input.expectedEpoch === undefined ||
      isThreadEpochCurrent(ctx.db, input.workerId, input.expectedEpoch)
    ) {
      bindMemoriesToCheckpoint(ctx.db, input.memoryIds, cp.id);
      needsMirrorSync = true;
    }
  }
  updateTaskMeta(ctx.db, input.topic.stages, input.workerId, {
    checkpointId: cp.id,
    ...(prepared.markDone ? { markDone: true } : {}),
    note: prepared.enrichedReceipt.summary,
  });
  return { checkpoint: cp, needsMirrorSync };
}

export function emitPostCompletionUpdates(
  ctx: DeskRuntimeContext,
  input: {
    topicId: string;
    workerId: string;
    checkpoint: Checkpoint | null;
    needsMirrorSync: boolean;
  },
): void {
  if (input.needsMirrorSync) {
    syncMirrorsForScope(ctx, "topic", input.topicId);
    ctx.emitUpdate("memory_updated", {
      topicId: input.topicId,
      threadId: input.workerId,
      workerSessionId: input.workerId,
    });
  }
  if (input.checkpoint) {
    ctx.emitUpdate("checkpoint_updated", {
      topicId: input.topicId,
      threadId: input.workerId,
      workerSessionId: input.workerId,
    });
  }
}

export function enqueueWorkerCompletionUpdate(
  ctx: DeskRuntimeContext,
  input: {
    worker: WorkerSession;
    topic: Topic;
    receipt: WorkerReceipt;
    task: string;
    completedCheckpointId?: string | null;
    decisionOptions?: readonly string[];
  },
): void {
  const { worker, topic, receipt, task, completedCheckpointId, decisionOptions } = input;
  const updateKind: DeskQueuedUpdateKind =
    receipt.status === "waiting_user"
      ? "worker_waiting_user"
      : receipt.status === "stalled"
        ? "worker_stalled"
        : receipt.status === "interrupted"
          ? "worker_interrupted"
          : receipt.status === "error"
            ? "worker_error"
            : "worker_done";
  const taskMeta = ctx.store.transaction(() => getTaskMeta(ctx.db, worker.id), "BEGIN");
  const usedRetries = ctx.store.transaction(() => getAutoRetryCount(ctx.db, worker.id), "BEGIN");
  const isRetryable =
    receipt.blocker === "model_output_truncated" ||
    Boolean(receipt.blocker && /TRANSIENT_/i.test(receipt.blocker));
  const retryBudget =
    updateKind === "worker_error" && usedRetries < MAX_CALLBACK_AUTO_RETRIES && isRetryable ? 1 : 0;
  const summaryLines = [receipt.summary];
  if (receipt.changedFiles?.length) {
    summaryLines.push(`变更文件：${receipt.changedFiles.join(", ")}`);
  }
  if (receipt.verification) summaryLines.push(`验证结果：${receipt.verification}`);
  if (receipt.unverified) summaryLines.push(`未验证项：${receipt.unverified}`);
  ctx.enqueueDeskUpdate(`worker:${worker.id}`, {
    kind: updateKind,
    wakeSecretary: true,
    targetSessionId: taskMeta?.originSessionId ?? "secretary",
    topicId: topic.id,
    topicTitle: topic.title,
    workerSessionId: worker.id,
    workerName: worker.name,
    summary: summaryLines.join("\n"),
    blocker: receipt.blocker ?? null,
    needsUserInput: receipt.needs_user_input ?? null,
    ...(decisionOptions ? { decisionOptions } : {}),
    retryBudget,
    ...(completedCheckpointId ? { checkpointId: completedCheckpointId } : {}),
    originalTask: task,
    timestamp: new Date().toISOString(),
  });
}

export function formatLivenessAbortSummary(reason: string): string {
  if (reason === "llm_turn_budget_exceeded") {
    return "任务超过最大对话轮次上限，已安全中止，可收窄范围重试。";
  }
  if (reason === "tool_call_budget_exceeded") {
    return "任务超过最大工具调用次数上限，已安全中止，可收窄范围重试。";
  }
  return `任务因活性保护（${reason}）自动中止，建议重新派发或直接接管。`;
}

export function finalizeWorkerFailure(
  ctx: DeskRuntimeContext,
  params: {
    worker: WorkerSession;
    topic: Topic;
    runId: string;
    epoch: number;
    task: string;
    isHumanTurn: boolean;
    enqueuesWorkerCallback: boolean;
    failReason: "timeout" | "internal_error";
    summary: string;
    blocker: string;
    retryBudget: number;
    blockedToolAttempts: DeskBlockedToolAttempt[];
  },
): void {
  const { worker, topic, runId, epoch, task, isHumanTurn, enqueuesWorkerCallback } = params;
  const workerId = worker.id;
  const fenced = ctx.store.fencedTransaction(workerId, epoch, () => {
    bumpThreadEpoch(ctx.db, workerId);
    ctx.store.failDeskRun(workerId, runId, params.failReason);
    const latest = ctx.store.getWorkerSession(workerId);
    if (!latest) return null;
    ctx.store.resolveOpenAttentionForWorker(workerId, "READY_FOR_REVIEW", "dismissed");
    return recordWorkerReceipt(
      ctx.store,
      workerId,
      { status: "error", summary: params.summary, blocker: params.blocker },
      { emitAttention: !isHumanTurn, extraPayload: { originalTask: task } },
    );
  });
  if (!fenced.committed) return;
  if (enqueuesWorkerCallback) {
    ctx.enqueueDeskUpdate(`worker:${workerId}`, {
      kind: "worker_error",
      wakeSecretary: true,
      topicId: topic.id,
      topicTitle: topic.title,
      workerSessionId: workerId,
      workerName: worker.name,
      summary: params.summary,
      blocker: params.blocker,
      retryBudget: params.retryBudget,
      originalTask: task,
      timestamp: new Date().toISOString(),
    });
  }
  ctx.emitStreamEvent("desk.run_finished", {
    threadId: workerId,
    runId,
    role: "worker",
    topicId: topic.id,
    status: "error",
    blockedToolAttempts: params.blockedToolAttempts,
  });
  ctx.emitUpdate(isHumanTurn ? "worker_updated" : "attention_updated", {
    topicId: topic.id,
    threadId: workerId,
    workerSessionId: workerId,
    attentionItemId: fenced.value?.attentionItem?.id ?? null,
  });
}
