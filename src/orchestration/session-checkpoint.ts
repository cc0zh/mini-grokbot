import {
  type Checkpoint,
  type CheckpointKind,
  type DeskBlockedToolAttempt,
  type Topic,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import { createCheckpointFromDiff, diffManifests } from "../state/checkpoints.js";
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
import {
  type DeskQueuedUpdateKind,
  type DeskRuntimeContext,
  MAX_CALLBACK_AUTO_RETRIES,
} from "./desk-types.js";
import { syncMirrorsForScope } from "./memory-operations.js";
import type { MemoryStrategySlot } from "./session-slots.js";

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

export function recordTaskCompletionCheckpoint(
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
    memorySlot?: MemoryStrategySlot;
  },
): {
  guardedRunning: boolean;
  staleEpoch?: boolean;
  checkpoint: Checkpoint | null;
  enrichedReceipt: WorkerReceipt;
  needsMirrorSync?: boolean;
} {
  if (input.expectedEpoch !== undefined) {
    const epochValid = ctx.store.transaction(
      () => isThreadEpochCurrent(ctx.db, input.worker.id, input.expectedEpoch as number),
      "BEGIN",
    );
    if (!epochValid) {
      return {
        guardedRunning: false,
        staleEpoch: true,
        checkpoint: null,
        enrichedReceipt: input.receipt,
      };
    }
  }

  const meta = ctx.store.transaction(() => getTaskMeta(ctx.db, input.worker.id), "BEGIN");
  if ((meta?.activeExecCount ?? 0) > 0) {
    return { guardedRunning: true, checkpoint: null, enrichedReceipt: input.receipt };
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
            (w.workerState === "running" ||
              ctx.activeWorkers.has(w.id) ||
              ctx.activeForeground.has(w.id)),
        ).length,
    "BEGIN",
  );
  const trackedPaths = new Set(input.receipt.changedFiles ?? []);
  let effectiveCurrentManifest = currentManifest;
  let concurrencyNote = "";
  if (siblingActiveCount > 0) {
    if (trackedPaths.size > 0) {
      const scoped: Record<string, WorkspaceManifestEntry> = { ...input.baselineManifest };
      for (const relPath of trackedPaths) {
        const nextEntry = currentManifest[relPath];
        if (nextEntry) scoped[relPath] = nextEntry;
        else delete scoped[relPath];
      }
      effectiveCurrentManifest = scoped;
    } else if (diffManifests(input.baselineManifest, currentManifest).length > 0) {
      concurrencyNote = `\n[并发写入提示：同主题有 ${siblingActiveCount} 个并行 Worker 正在运行，工作区差异可能包含并发修改]`;
    }
  }
  const changedFiles = diffManifests(input.baselineManifest, effectiveCurrentManifest);
  const enrichedReceipt = mergeEnrichedReceipt(
    input.receipt,
    changedFiles.map((f) => f.path),
  );
  const markDone = input.markDone ?? input.receipt.status === "done";

  if (effectiveKind === "task_complete") {
    if (changedFiles.length === 0 && (input.memoryIds?.length ?? 0) === 0) {
      if (markDone) {
        if (input.expectedEpoch !== undefined) {
          const fencedDone = ctx.store.fencedTransaction(input.worker.id, input.expectedEpoch, () =>
            updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
              markDone: true,
              note: enrichedReceipt.summary,
            }),
          );
          if (!fencedDone.committed) {
            return {
              guardedRunning: false,
              staleEpoch: true,
              checkpoint: null,
              enrichedReceipt,
            };
          }
        } else {
          ctx.store.transaction(() =>
            updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
              markDone: true,
              note: enrichedReceipt.summary,
            }),
          );
        }
      }
      return { guardedRunning: false, checkpoint: null, enrichedReceipt };
    }
  }

  const messages = ctx.store.transaction(
    () =>
      ctx.store
        .listMessages(input.worker.id)
        .filter((m) => !isMessageExcludedByRewind(m.id, meta?.rewoundMessageGroups)),
    "BEGIN",
  );

  const commitFn = () => {
    const cp = createCheckpointFromDiff(ctx.db, {
      topicId: input.topic.id,
      workspacePath: input.topic.workspacePath,
      baselineManifest: input.baselineManifest,
      currentManifest: effectiveCurrentManifest,
      taskId: input.worker.id,
      parentSessionId: meta?.originSessionId ?? input.worker.parentThreadId,
      originMessageId: meta?.originMessageId ?? null,
      stage: meta?.stage ?? input.topic.stages[0] ?? null,
      kind: input.kind ?? "task_complete",
      intentSummary: enrichedReceipt.summary,
      decisionNotes: `${input.replyText.slice(0, 600)}${concurrencyNote}`,
      transcript: {
        task: input.task,
        replyText: input.replyText,
        messages,
      },
    });
    let needsMirrorSync = false;
    if (input.memoryIds && input.memoryIds.length > 0) {
      if (input.memorySlot && input.expectedEpoch !== undefined) {
        const consolidated = input.memorySlot.consolidate({
          db: ctx.db,
          threadId: input.worker.id,
          expectedEpoch: input.expectedEpoch,
          topicId: input.topic.id,
          checkpointId: cp.id,
          createdMemoryIds: input.memoryIds,
        });
        needsMirrorSync = consolidated.needsMirrorSync;
      } else {
        bindMemoriesToCheckpoint(ctx.db, input.memoryIds, cp.id);
        needsMirrorSync = true;
      }
    }
    updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
      checkpointId: cp.id,
      ...(markDone ? { markDone: true } : {}),
      note: enrichedReceipt.summary,
    });
    return { cp, needsMirrorSync };
  };

  let checkpoint: Checkpoint;
  let needsMirrorSync = false;
  if (input.expectedEpoch !== undefined) {
    const fenced = ctx.store.fencedTransaction(input.worker.id, input.expectedEpoch, commitFn);
    if (!fenced.committed) {
      return {
        guardedRunning: false,
        staleEpoch: true,
        checkpoint: null,
        enrichedReceipt,
      };
    }
    checkpoint = fenced.value.cp;
    needsMirrorSync = fenced.value.needsMirrorSync;
  } else {
    const committed = ctx.store.transaction(commitFn);
    checkpoint = committed.cp;
    needsMirrorSync = committed.needsMirrorSync;
  }

  if (needsMirrorSync) {
    syncMirrorsForScope(ctx, "topic", input.topic.id);
    ctx.emitUpdate("memory_updated", {
      topicId: input.topic.id,
      threadId: input.worker.id,
      workerSessionId: input.worker.id,
    });
  }
  ctx.emitUpdate("checkpoint_updated", {
    topicId: input.topic.id,
    threadId: input.worker.id,
    workerSessionId: input.worker.id,
  });
  return { guardedRunning: false, checkpoint, enrichedReceipt, needsMirrorSync };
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
    if (!latest || latest.workerState === "human_taken_over") return null;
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
