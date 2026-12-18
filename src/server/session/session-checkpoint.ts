import {
  type Topic,
  type VerificationStatus,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../../shared/session-protocol.js";
import type { Checkpoint, CheckpointKind } from "../../shared/workspace-protocol.js";
import { diffManifests } from "../infra/workspace-manifest.js";
import {
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../workspace/workspace-fs.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { isMessageExcludedByRewind } from "./session-store.js";

function inferReceiptVerificationStatus(receipt: WorkerReceipt): VerificationStatus {
  if (receipt.verificationStatus) return receipt.verificationStatus;
  if (receipt.unverified) return "unverified";
  if (receipt.verification) {
    return /(?:未通过|: failed\b|: timeout\b|: blocked\b)/i.test(receipt.verification)
      ? "failed"
      : "passed";
  }
  return "unverified";
}

function resolveMergedUnverifiedReason(
  receipt: WorkerReceipt,
  verificationStatus: VerificationStatus,
  mergedFiles: readonly string[],
): string | undefined {
  if (verificationStatus === "passed") return undefined;
  if (verificationStatus === "failed") {
    return receipt.unverified ?? receipt.verification ?? "最近验证未通过";
  }
  return receipt.unverified ?? (mergedFiles.length > 0 ? "未运行项目脚本验证" : undefined);
}

export function mergeEnrichedReceipt(
  receipt: WorkerReceipt,
  diffPaths: readonly string[],
): WorkerReceipt {
  const mergedFiles = [...new Set([...(receipt.changedFiles ?? []), ...diffPaths])]
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p.length <= 260 && !p.includes("\0"))
    .slice(0, 32);
  const verificationStatus = inferReceiptVerificationStatus(receipt);
  const unverified = resolveMergedUnverifiedReason(receipt, verificationStatus, mergedFiles);
  const treeVerified =
    verificationStatus === "passed"
      ? receipt.treeVerified
      : receipt.treeVerified !== undefined || unverified
        ? false
        : undefined;
  return workerReceiptSchema.parse({
    status: receipt.status,
    summary: receipt.summary,
    ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
    ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
    ...(mergedFiles.length > 0 ? { changedFiles: mergedFiles } : {}),
    ...(receipt.verification ? { verification: receipt.verification } : {}),
    verificationStatus,
    ...(treeVerified !== undefined ? { treeVerified } : {}),
    ...(treeVerified === true && receipt.verifiedTreeSha256
      ? { verifiedTreeSha256: receipt.verifiedTreeSha256 }
      : {}),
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
export function prepareTaskCompletionCheckpoint(
  ctx: Pick<DeskRuntimeContext, "store" | "workspace">,
  input: {
    worker: WorkerSession;
    topic: Topic;
    baselineManifest: Record<string, WorkspaceManifestEntry>;
    currentManifest?: Record<string, WorkspaceManifestEntry> | null;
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
  if (input.worker.depth >= 2) {
    return {
      guardedRunning: false,
      preparedCheckpoint: null,
      enrichedReceipt: input.receipt,
      markDone: false,
    };
  }
  if (input.expectedEpoch !== undefined) {
    const epochValid = ctx.store.transaction(
      () => ctx.store.mailbox.isThreadEpochCurrent(input.worker.id, input.expectedEpoch as number),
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

  const meta = ctx.store.transaction(() => ctx.store.tasks.get(input.worker.id), "BEGIN");
  const activeRun = ctx.store.transaction(
    () => ctx.store.getActiveRunInfo(input.worker.id),
    "BEGIN",
  );
  if ((activeRun?.activeExecCount ?? 0) > 0) {
    return {
      guardedRunning: true,
      preparedCheckpoint: null,
      enrichedReceipt: input.receipt,
      markDone: false,
    };
  }

  const effectiveKind = input.kind ?? "task_complete";
  const currentManifest =
    input.currentManifest ??
    (isBoundWorkspaceDir(input.topic.workspacePath)
      ? scanWorkspaceManifest(input.topic.workspacePath)
      : {});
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

  if (!ctx.workspace || (effectiveKind === "task_complete" && changedFiles.length === 0)) {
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

  const preparedCheckpoint = ctx.workspace.prepareCheckpointDiffAssets({
    topicId: input.topic.id,
    workspacePath: input.topic.workspacePath,
    baselineManifest: input.baselineManifest,
    currentManifest: effectiveCurrentManifest,
    taskId: input.worker.id,
    parentSessionId: meta?.originSessionId ?? input.worker.parentThreadId,
    originMessageId: meta?.originMessageId ?? null,
    stage: meta?.stage ?? null,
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
 * Phase 2 (inside single atomic SQLite transaction):
 * Commit checkpoint row, bind agent experience memories, and advance task stage metadata.
 */
export function commitPreparedTaskCompletionInTx(
  ctx: Pick<DeskRuntimeContext, "store" | "workspace">,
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
  if (!prepared.preparedCheckpoint || !ctx.workspace) {
    if (prepared.markDone) {
      ctx.store.tasks.update([], input.workerId, {
        markDone: true,
        note: prepared.enrichedReceipt.summary,
      });
    }
    return { checkpoint: null, needsMirrorSync: false };
  }

  const cp = ctx.workspace.commitPreparedCheckpoint(prepared.preparedCheckpoint);
  ctx.store.tasks.update([], input.workerId, {
    checkpointId: cp.id,
    ...(prepared.markDone ? { markDone: true } : {}),
    note: prepared.enrichedReceipt.summary,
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
