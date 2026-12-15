import {
  type Checkpoint,
  diffManifests,
  type Topic,
  type WorkerSession,
} from "../contracts/index.js";
import { prepareCheckpointDiffAssets } from "../state/checkpoints.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import {
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../state/workspace-fs.js";
import type { DeskRuntimeContext } from "./desk-types.js";

export interface PreparedTaskCompletion {
  readonly preparedCheckpoint: Checkpoint | null;
  readonly summary: string;
  readonly markTaskDone: boolean;
}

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

/**
 * Phase 1 (outside SQLite transaction):
 * Diff changed workspace files, stage CAS blobs under .desk/blobs, and build checkpoint manifest.
 */
export function inspectTaskCompletion(
  ctx: DeskRuntimeContext,
  input: {
    worker: WorkerSession;
    topic: Topic;
    baselineManifest: Record<string, WorkspaceManifestEntry>;
    trackedFiles: readonly string[];
    expectedEpoch: number;
    ranProjectScript: boolean;
  },
) {
  const epochValid = ctx.store.transaction(
    () => ctx.store.mailbox.isThreadEpochCurrent(input.worker.id, input.expectedEpoch),
    "BEGIN",
  );
  if (!epochValid) return { abort: "stale_epoch" as const };
  const meta = ctx.store.transaction(() => ctx.store.tasks.get(input.worker.id), "BEGIN");
  const activeRun = ctx.store.transaction(
    () => ctx.store.getActiveRunInfo(input.worker.id),
    "BEGIN",
  );
  if ((activeRun?.activeExecCount ?? 0) > 0) return { abort: "guarded_running" as const };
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
    trackedFiles: input.trackedFiles,
    siblingActiveCount,
    ranProjectScript: Boolean(input.ranProjectScript),
  });
  const changedFiles = diffManifests(input.baselineManifest, effectiveCurrentManifest);
  return {
    diffPaths: changedFiles.map((f) => f.path),
    prepare(summary: string, task: string, replyText: string) {
      if (!changedFiles.length) return null;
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
        stage: meta?.stage ?? null,
        kind: "task_complete",
        intentSummary: summary,
        decisionNotes: `${replyText.slice(0, 600)}${concurrencyNote}`,
        transcript: {
          task,
          replyText,
          messages,
        },
      });

      return preparedCheckpoint;
    },
  };
}

/**
 * Phase 2 (inside single atomic SQLite transaction):
 * Commit checkpoint row, bind agent experience memories, and advance task stage metadata.
 */
export function commitPreparedTaskCompletionInTx(
  ctx: DeskRuntimeContext,
  input: {
    workerId: string;
    topic: Topic;
    prepared: PreparedTaskCompletion;
    memoryIds?: readonly string[];
  },
): { checkpoint: Checkpoint | null; needsMirrorSync: boolean } {
  const { prepared } = input;
  const worker = ctx.store.getWorkerSession(input.workerId);
  if (worker && worker.depth >= 2) {
    return { checkpoint: null, needsMirrorSync: false };
  }
  if (!prepared.preparedCheckpoint) {
    if (prepared.markTaskDone) {
      ctx.store.tasks.update([], input.workerId, {
        markDone: true,
        note: prepared.summary,
      });
    }
    return { checkpoint: null, needsMirrorSync: false };
  }

  const cp = ctx.store.checkpoints.commitPrepared(prepared.preparedCheckpoint);
  ctx.store.tasks.update([], input.workerId, {
    checkpointId: cp.id,
    ...(prepared.markTaskDone ? { markDone: true } : {}),
    note: prepared.summary,
  });
  return { checkpoint: cp, needsMirrorSync: false };
}

export function formatLivenessAbortSummary(reason: string): string {
  if (reason === "llm_turn_budget_exceeded") {
    return "任务超过最大对话轮次上限，已安全中止，可收窄范围重试。";
  }
  if (reason === "tool_call_budget_exceeded") {
    return "任务超过最大工具调用次数上限，已安全中止，可收窄范围重试。";
  }
  if (reason === "repeated_failure_streak") {
    return "连续 4 轮工具执行报错无修复进展，已自动中止防空转，请调整思路后重试或直接接管。";
  }
  if (reason === "no_progress_loop") {
    return "检测到连续 4 次完全相同的动作与观测无实质进展，已自动中止防空转。";
  }
  if (reason === "tool_error_budget_exceeded") {
    return "单轮任务累计工具执行错误达 10 次上限，已自动中止，建议排查根因后重试。";
  }
  return `任务因活性保护（${reason}）自动中止，建议重新派发或直接接管。`;
}
