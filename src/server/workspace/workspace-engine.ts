import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  Checkpoint,
  deskRewindCheckpointPreviewSchema,
  FileExplainEntry,
  RewindCheckpointMode,
} from "../../shared/workspace-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { ScopedLiveHandles } from "../infra/live-handles.js";
import {
  getSqliteExecutor,
  type SqliteExecutor,
  type SqliteExecutorTarget,
} from "../infra/sqlite-executor.js";
import type { MemoryStore } from "../memory/memory.js";
import { RewindPolicy } from "../session/session-policies.js";
import type { SkillAssignmentTracker } from "../session/session-skills.js";
import { isMessageExcludedByRewind, type SessionStore } from "../session/session-store.js";
import {
  cascadeRewindSubagents,
  enqueueParentNotice,
  transitionWorkerLifecycle,
} from "../session/worker-lifecycle.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import {
  applyPreparedRewindFs,
  cleanupPreparedRewindStage,
  commitPreparedCheckpoint,
  deleteRewindJournal,
  ensureCheckpointsDdl,
  explainProjectFile,
  getCheckpointById,
  listPendingRewindStageDirs,
  listProjectCheckpoints,
  listRecentCheckpointSummariesForRelay,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
  previewCheckpointRewind,
  recordRewindJournal,
  rollForwardRewindJournals,
  snapshotBaselineBlobs,
} from "./checkpoints.js";
import {
  dropSnapshotSubtreeOp,
  forkSnapshotOp,
  mergeChildSnapshotOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  teardownSandboxDirsSafe,
} from "./snapshot-operations.js";
import { getSnapshotStore, type SnapshotStore } from "./snapshot-store.js";
import { evaluateAndRunVerifyGate } from "./verify-gate-runner.js";
import { scanWorkspaceManifest } from "./workspace-fs.js";

function normalizeStagePathForCompare(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function cleanupOrphanRewindStages(
  workspaces: readonly (string | null)[],
  pendingStageDirs: ReadonlySet<string>,
): void {
  for (const ws of workspaces) {
    if (!ws) continue;
    const deskDir = path.join(ws, ".desk");
    if (!existsSync(deskDir)) continue;
    try {
      for (const entry of readdirSync(deskDir)) {
        if (!entry.startsWith(".rewind_stage_")) continue;
        const full = path.join(deskDir, entry);
        if (pendingStageDirs.has(normalizeStagePathForCompare(full))) continue;
        rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup of orphaned staging directories
    }
  }
}

export interface RewindCheckpointDeps {
  readonly store: SessionStore;
  readonly liveHandles: ScopedLiveHandles;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly snapshots?: SnapshotStore | undefined;
  readonly workflows?: WorkflowStore | undefined;
  readonly memory?: MemoryStore | undefined;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  readonly globalMemoryDir?: string | null | undefined;
  isClosed?(): boolean;
  drainMailbox?(targetThreadId?: string): void;
}

function applyFilesOnlyWorkerNotice(
  ctx: { readonly store: SessionStore },
  topicStages: readonly string[],
  threadId: string,
  filesOnlyNotice: string,
): void {
  if (ctx.store.tasks.get(threadId)) {
    ctx.store.tasks.update(topicStages, threadId, { note: filesOnlyNotice });
  }
  const targetWorker = ctx.store.getWorkerSession(threadId);
  if (targetWorker?.lastReceipt) {
    const prevSummary = targetWorker.lastReceipt.summary;
    const nextSummary = prevSummary.includes(filesOnlyNotice)
      ? prevSummary
      : [...`${prevSummary}（${filesOnlyNotice}）`].slice(0, 280).join("");
    ctx.store.saveWorkerReceipt(
      threadId,
      { ...targetWorker.lastReceipt, summary: nextSummary },
      targetWorker.workerState,
    );
  }
}

function formatRewindBounceNote(
  note: string | undefined,
  excludedCount: number,
  revertedMemCount: number,
): string {
  const parts = [
    excludedCount > 0 ? `屏蔽 ${excludedCount} 条后续对话` : "",
    revertedMemCount > 0 ? `撤回 ${revertedMemCount} 条 AI 笔记` : "",
  ].filter(Boolean);
  const suffix = parts.length > 0 ? `（${parts.join("，")}）` : "";
  return note?.trim() ? `Checkpoint 回退：${note.trim()}${suffix}` : `Checkpoint 回退重做${suffix}`;
}

function applySingleWorkerRewindCut(input: {
  ctx: { readonly store: SessionStore };
  cp: Checkpoint;
  topicStages: readonly string[];
  cut: {
    threadId: string;
    anchorMessageId: string | null;
    keptMessageIds: string[];
    excludedMessageIds: string[];
  };
  rewindPlan: ReturnType<typeof RewindPolicy.resolvePlan>;
  note: string | undefined;
  filesOnlyNotice: string;
  fullRewindSummary: string;
  revertedMemoryCount: number;
}): {
  affected: boolean;
  isTargetWorker: boolean;
  workerName: string | null;
  excludedCount: number;
  dismissedReviews: number;
} {
  const { ctx, cp, topicStages, cut, rewindPlan, note, filesOnlyNotice, fullRewindSummary } = input;
  const isTargetWorker = cut.threadId === cp.taskId;
  const hasCutMessages = cut.excludedMessageIds.length > 0;
  if (!isTargetWorker && !hasCutMessages) {
    transitionWorkerLifecycle({ store: ctx.store }, cut.threadId, "rewind_files_only");
    return {
      affected: false,
      isTargetWorker,
      workerName: null,
      excludedCount: 0,
      dismissedReviews: 0,
    };
  }
  const targetWorker = ctx.store.getWorkerSession(cut.threadId);
  const workerName = targetWorker?.name ?? null;
  if (!rewindPlan.cutContext) {
    transitionWorkerLifecycle({ store: ctx.store }, cut.threadId, "rewind_files_only");
    if (isTargetWorker) applyFilesOnlyWorkerNotice(ctx, topicStages, cut.threadId, filesOnlyNotice);
    return { affected: true, isTargetWorker, workerName, excludedCount: 0, dismissedReviews: 0 };
  }
  const cutLifecycle = transitionWorkerLifecycle(
    { store: ctx.store },
    cut.threadId,
    "rewind_context_cut",
  );
  const addRewoundGroup = hasCutMessages
    ? {
        checkpointId: cp.id,
        anchorMessageId: cut.anchorMessageId,
        excludedMessageIds: cut.excludedMessageIds,
      }
    : undefined;
  const restoreMessageIds = cut.keptMessageIds.length > 0 ? cut.keptMessageIds : undefined;
  const excludedCount = addRewoundGroup ? addRewoundGroup.excludedMessageIds.length : 0;
  ctx.store.receipts.rollbackFileBaselinesForRewind({
    threadId: cut.threadId,
    excludedMessageIds: cut.excludedMessageIds,
    checkpointCreatedAt: cp.createdAt,
  });
  if (rewindPlan.clearHandoffPastCut) ctx.store.sessions.clearHandoffBoundary(cut.threadId);
  if (rewindPlan.bounceTaskMeta && ctx.store.tasks.get(cut.threadId)) {
    const noteText = formatRewindBounceNote(
      note,
      excludedCount,
      isTargetWorker ? input.revertedMemoryCount : 0,
    );
    ctx.store.tasks.update(topicStages, cut.threadId, {
      bounce: true,
      note: noteText,
      ...(addRewoundGroup ? { addRewoundGroup } : {}),
      ...(restoreMessageIds ? { restoreMessageIds } : {}),
    });
  }
  const dismissedReviews = rewindPlan.dismissReview ? cutLifecycle.dismissedAttentionCount : 0;
  if (rewindPlan.resetWorkerState && targetWorker) {
    ctx.store.saveWorkerReceipt(
      cut.threadId,
      { status: "interrupted", summary: fullRewindSummary },
      "idle",
    );
  }
  return { affected: true, isTargetWorker, workerName, excludedCount, dismissedReviews };
}

function dryRunRewindPreview(
  ctx: { readonly store: SessionStore },
  checkpointId: string,
):
  | { status: 200; data: ReturnType<typeof deskRewindCheckpointPreviewSchema.parse> }
  | { status: 404; code: "checkpoint_not_found" | "workspace_not_bound" | "manifest_missing" } {
  const db = ctx.store.executor.db;
  const previewRes = ctx.store.transaction(() => {
    const cp = getCheckpointById(db, checkpointId);
    if (!cp) return { ok: false as const, code: "checkpoint_not_found" as const };
    const topic = ctx.store.getTopic(cp.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    return previewCheckpointRewind(db, topic.workspacePath, checkpointId);
  }, "BEGIN");
  return previewRes.ok
    ? { status: 200, data: previewRes.preview }
    : { status: 404, code: previewRes.code };
}

function readPreRewindTarget(ctx: { readonly store: SessionStore }, checkpointId: string) {
  return ctx.store.transaction(() => {
    const cp = getCheckpointById(ctx.store.executor.db, checkpointId);
    if (!cp) return { ok: false as const, code: "checkpoint_not_found" as const };
    const topic = ctx.store.getTopic(cp.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    const taskMetaBefore = cp.taskId ? ctx.store.tasks.get(cp.taskId) : null;
    const backupTranscriptMessages = cp.taskId
      ? ctx.store
          .listMessages(cp.taskId)
          .filter((m) => !isMessageExcludedByRewind(m.id, taskMetaBefore?.rewoundMessageGroups))
          .map((m) => ({ id: m.id }))
      : undefined;
    return {
      ok: true as const,
      cp,
      topic,
      workspacePath: topic.workspacePath,
      backupTranscriptMessages,
    };
  }, "BEGIN");
}

function sanitizeRewindSnippet(raw: string, maxLen: number): string {
  return raw
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/```/g, "")
    .replace(/\0/g, "")
    .trim()
    .slice(0, maxLen);
}

function buildRewindNoticeTexts(
  cp: { id: string; stage: string | null; intentSummary: string },
  note?: string,
): { fullRewindSummary: string; filesOnlyNotice: string } {
  const cpLabel = sanitizeRewindSnippet(
    [cp.stage ? `${cp.stage} · ` : "", cp.intentSummary].join(""),
    140,
  );
  const cleanNote = note ? sanitizeRewindSnippet(note, 60) : "";
  const receiptNote = cleanNote ? `（${cleanNote}）` : "";
  const label = cpLabel || cp.id.slice(0, 8);
  return {
    fullRewindSummary: [
      ...`已回退至检查点「${label}」，该点之后的修改与待验收内容已撤销${receiptNote}。`,
    ]
      .slice(0, 280)
      .join(""),
    filesOnlyNotice: `工作区文件已回退至检查点「${label}」${receiptNote}`,
  };
}

function emitPostRewindNotifications(
  ctx: RewindCheckpointDeps,
  res: {
    rewoundTo: Checkpoint;
    topicTitle: string;
    workerName: string | null;
    restoredFiles: string[];
    excludedMessageCount: number;
    revertedMemoryIds: string[];
    unrevertedMemoryCount: number;
    dismissedReviews: number;
    reconciledWorkflowCount?: number | undefined;
    affectedWorkerIds: string[];
  },
): void {
  const cpStageLabel = res.rewoundTo.stage
    ? `${res.rewoundTo.stage} · ${res.rewoundTo.intentSummary}`
    : res.rewoundTo.intentSummary;
  const syncParts = [
    `项目「${res.topicTitle}」已回退至检查点「${cpStageLabel}」，该检查点之后的编辑与输出已撤销。`,
  ];
  if (res.restoredFiles.length > 0) {
    const shownFiles = res.restoredFiles.slice(0, 6).join(", ");
    const fileSuffix = res.restoredFiles.length > 6 ? ` 等 ${res.restoredFiles.length} 个文件` : "";
    syncParts.push(`已恢复文件：${shownFiles}${fileSuffix}。`);
  }
  if (res.excludedMessageCount > 0) {
    syncParts.push(`已屏蔽后续 ${res.excludedMessageCount} 条对话。`);
  }
  if (res.revertedMemoryIds.length > 0) {
    syncParts.push(`已撤回 ${res.revertedMemoryIds.length} 条 AI 笔记。`);
  } else if (res.unrevertedMemoryCount > 0) {
    syncParts.push(
      `另有 ${res.unrevertedMemoryCount} 条回退点之后自动沉淀的记忆保留未撤回，请勿沿用已撤销文件结论。`,
    );
  }
  syncParts.push("后续汇总或调度请以当前工作区与最新状态为准，勿沿用回退前已撤销的内容。");
  enqueueParentNotice(ctx, `rewind:${res.rewoundTo.topicId}:${res.rewoundTo.taskId ?? "topic"}`, {
    kind: "dispatch_canceled",
    wakeSecretary: false,
    topicId: res.rewoundTo.topicId,
    topicTitle: res.topicTitle,
    workerSessionId: res.rewoundTo.taskId,
    workerName: res.workerName,
    checkpointId: res.rewoundTo.id,
    summary: syncParts.join(""),
    blocker: null,
    timestamp: new Date().toISOString(),
  });
  const scopeMeta = {
    topicId: res.rewoundTo.topicId,
    ...(res.rewoundTo.taskId ? { workerSessionId: res.rewoundTo.taskId } : {}),
  };
  if (res.revertedMemoryIds.length > 0) {
    ctx.memory?.syncScopeMirrors(
      { store: ctx.store, globalMemoryDir: ctx.globalMemoryDir ?? null },
      "topic",
      res.rewoundTo.topicId,
    );
    ctx.emitUpdate("memory_updated", scopeMeta);
  }
  if (res.dismissedReviews > 0) ctx.emitUpdate("attention_updated", scopeMeta);
  if ((res.reconciledWorkflowCount ?? 0) > 0) ctx.emitUpdate("workflow_updated", scopeMeta);
  for (const workerId of res.affectedWorkerIds) {
    ctx.emitUpdate("worker_updated", {
      topicId: res.rewoundTo.topicId,
      threadId: workerId,
      workerSessionId: workerId,
    });
  }
  ctx.emitUpdate("checkpoint_updated", scopeMeta);
}

export interface RewindCheckpointOptions {
  readonly note?: string | undefined;
  readonly mode?: RewindCheckpointMode | undefined;
  readonly dryRun?: boolean | undefined;
  readonly revertMemoryIds?: readonly string[] | undefined;
}

export type RewindCheckpointResult =
  | {
      status: 200;
      data:
        | ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>
        | {
            rewoundTo: Checkpoint;
            backupCheckpoint: Checkpoint;
            rewindCheckpoint: Checkpoint;
            restoredFiles: string[];
            mode: RewindCheckpointMode;
            excludedMessageCount: number;
            revertedMemoryIds: string[];
          };
    }
  | { status: 404; code: "checkpoint_not_found" | "workspace_not_bound" | "manifest_missing" }
  | { status: 409; code: "worker_running" };

export function listCheckpointsOp(
  ctx: { readonly store: SessionStore },
  topicId: string,
): { status: 200; data: { checkpoints: Checkpoint[] } } | { status: 404; code: "topic_not_found" } {
  ensureCheckpointsDdl(ctx.store.executor.db);
  const res = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return null;
    return { checkpoints: listProjectCheckpoints(ctx.store.executor.db, topicId) };
  }, "BEGIN");
  if (!res) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: res };
}

export function explainFileOp(
  ctx: { readonly store: SessionStore },
  topicId: string,
  relPath: string,
):
  | { status: 200; data: { path: string; history: FileExplainEntry[] } }
  | { status: 400; code: "invalid_path" }
  | { status: 403; code: "desk_meta_forbidden" }
  | { status: 404; code: "topic_not_found" } {
  ensureCheckpointsDdl(ctx.store.executor.db);
  const res = ctx.store.transaction<
    | { kind: "topic_not_found" }
    | { kind: "invalid_path" | "desk_meta_forbidden" }
    | { kind: "ok"; path: string; history: FileExplainEntry[] }
  >(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { kind: "topic_not_found" };
    const explained = explainProjectFile(ctx.store.executor.db, topicId, relPath);
    if (!explained.ok) return { kind: explained.code };
    return { kind: "ok", path: explained.path, history: explained.history };
  }, "BEGIN");
  if (res.kind === "ok") return { status: 200, data: { path: res.path, history: res.history } };
  if (res.kind === "topic_not_found") return { status: 404, code: "topic_not_found" };
  if (res.kind === "desk_meta_forbidden") return { status: 403, code: "desk_meta_forbidden" };
  return { status: 400, code: "invalid_path" };
}

export function rewindCheckpointOp(
  ctx: RewindCheckpointDeps,
  checkpointId: string,
  options?: RewindCheckpointOptions,
): RewindCheckpointResult {
  ensureCheckpointsDdl(ctx.store.executor.db);
  const note = options?.note;
  const mode: RewindCheckpointMode = options?.mode ?? "files_only";

  if (options?.dryRun === true) {
    return dryRunRewindPreview(ctx, checkpointId);
  }

  const preRead = readPreRewindTarget(ctx, checkpointId);
  if (!preRead.ok) return { status: 404, code: preRead.code };

  const currentManifest = scanWorkspaceManifest(preRead.workspacePath);
  const preparedFs = prepareCheckpointRewind(preRead.cp, preRead.workspacePath, currentManifest);
  if (!preparedFs.ok) return { status: 404, code: preparedFs.code };

  const preparedBackup = prepareCheckpointDiffAssets({
    topicId: preRead.cp.topicId,
    workspacePath: preRead.workspacePath,
    baselineManifest: preparedFs.plan.targetTree,
    currentManifest,
    taskId: preRead.cp.taskId,
    parentSessionId: preRead.cp.parentSessionId,
    stage: preRead.cp.stage,
    kind: "rewind_backup",
    intentSummary: `回退前自动备份（目标 Checkpoint ${checkpointId.slice(0, 8)}）`,
    decisionNotes: note ?? "",
    ...(preRead.backupTranscriptMessages
      ? { transcript: { messages: preRead.backupTranscriptMessages } }
      : {}),
  });
  const journalId = randomUUID();

  const db = ctx.store.executor.db;
  const dbRes = ctx.store.transaction(() => {
    const cp = getCheckpointById(db, checkpointId);
    if (!cp) return { ok: false as const, code: "checkpoint_not_found" as const };
    const topic = ctx.store.getTopic(cp.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    if (ctx.store.hasRunningWorkerOrExecOnTopic(cp.topicId)) {
      return { ok: false as const, code: "worker_running" as const };
    }
    const pre = previewCheckpointRewind(db, topic.workspacePath, checkpointId, currentManifest);
    const cuts = pre.ok ? pre.perThreadCuts : [];
    const rewindPlan = RewindPolicy.resolvePlan(mode);

    recordRewindJournal(db, {
      id: journalId,
      topicId: cp.topicId,
      checkpointId: cp.id,
      stageDir: preparedFs.plan.stageDir,
      payload: {
        operation: "rewind",
        workspacePath: topic.workspacePath,
        blobsDir: preparedFs.plan.blobsDir,
        stagedWrites: preparedFs.plan.stagedWrites.map((w) => ({
          relPath: w.relPath,
          stageAbs: w.stageAbs,
          targetAbs: w.targetAbs,
          sha256: w.entry.sha256,
        })),
        toDelete: preparedFs.plan.toDelete.map((d) => ({
          relPath: d.relPath,
          absPath: d.absPath,
          rootRealPath: d.rootRealPath,
        })),
        rewindCheckpointSpec: {
          baselineManifest: currentManifest,
          targetTree: preparedFs.plan.targetTree,
          taskId: cp.taskId,
          parentSessionId: cp.parentSessionId,
          stage: cp.stage,
          intentSummary: `回退至检查点 ${checkpointId.slice(0, 8)}（${cp.intentSummary.slice(0, 60)}）`,
          decisionNotes: note ?? "",
        },
      },
    });

    const backupCheckpoint = commitPreparedCheckpoint(db, preparedBackup);
    const revertedMemoryIds: string[] = [];

    let excludedMessageCount = 0;
    let dismissedReviews = 0;
    let workerName: string | null = null;
    const affectedWorkerIds: string[] = [];
    const { fullRewindSummary, filesOnlyNotice } = buildRewindNoticeTexts(cp, note);

    for (const cut of cuts) {
      const res = applySingleWorkerRewindCut({
        ctx,
        cp,
        topicStages: [],
        cut,
        rewindPlan,
        note,
        filesOnlyNotice,
        fullRewindSummary,
        revertedMemoryCount: revertedMemoryIds.length,
      });
      if (!res.affected) continue;
      affectedWorkerIds.push(cut.threadId);
      if (res.workerName && (res.isTargetWorker || !workerName)) workerName = res.workerName;
      excludedMessageCount += res.excludedCount;
      dismissedReviews += res.dismissedReviews;
    }

    if (cp.taskId && !cuts.some((cut) => cut.threadId === cp.taskId)) {
      ctx.store.mailbox.bumpThreadEpoch(cp.taskId);
      affectedWorkerIds.push(cp.taskId);
    }

    const droppedSnapshots = cascadeRewindSubagents(ctx, {
      topicId: cp.topicId,
      checkpointCreatedAt: cp.createdAt,
      rewoundThreadIds: affectedWorkerIds,
    });
    affectedWorkerIds.push(...droppedSnapshots.pausedThreadIds);
    const orphanWorkflows = ctx.workflows
      ? ctx.workflows.reconcileOrphanWaitingInTx(ctx.store, ctx.snapshots, cp.topicId)
      : { reconciledRunIds: [] as string[], resolvedAttentionCount: 0 };
    dismissedReviews += orphanWorkflows.resolvedAttentionCount;
    if (ctx.memory) ctx.memory.reconcileTopicWatermarkInTx(cp.topicId);

    return {
      ok: true as const,
      rewoundTo: cp,
      backupCheckpoint,
      mode,
      excludedMessageCount,
      revertedMemoryIds,
      topicTitle: topic.title,
      workerName,
      dismissedReviews,
      reconciledWorkflowCount: orphanWorkflows.reconciledRunIds.length,
      affectedWorkerIds,
      unrevertedMemoryCount: 0,
      droppedSandboxDirs: droppedSnapshots.sandboxDirs,
      pausedChildIds: droppedSnapshots.pausedThreadIds,
      flushPostRewindCleanup: droppedSnapshots.flushPostRewindCleanup,
    };
  });
  if (!dbRes.ok) {
    cleanupPreparedRewindStage(preparedFs.plan);
    if (dbRes.code === "worker_running") return { status: 409, code: "worker_running" as const };
    return { status: 404, code: dbRes.code };
  }

  const applied = applyPreparedRewindFs(preparedFs.plan);
  const preparedRewindCp = prepareCheckpointDiffAssets({
    topicId: dbRes.rewoundTo.topicId,
    workspacePath: preRead.workspacePath,
    baselineManifest: currentManifest,
    currentManifest: applied.postRewindManifest,
    taskId: dbRes.rewoundTo.taskId,
    parentSessionId: dbRes.rewoundTo.parentSessionId,
    stage: dbRes.rewoundTo.stage,
    kind: "rewind",
    intentSummary: `回退至检查点 ${checkpointId.slice(0, 8)}（${dbRes.rewoundTo.intentSummary.slice(0, 60)}）`,
    decisionNotes: note ?? "",
  });
  const rewindCheckpoint = ctx.store.transaction(() => {
    const cp = commitPreparedCheckpoint(db, preparedRewindCp);
    deleteRewindJournal(db, journalId);
    return cp;
  });
  dbRes.flushPostRewindCleanup();

  const res = {
    ...dbRes,
    rewindCheckpoint,
    restoredFiles: applied.restoredFiles,
  };
  emitPostRewindNotifications(ctx, res);
  return {
    status: 200,
    data: {
      rewoundTo: res.rewoundTo,
      backupCheckpoint: res.backupCheckpoint,
      rewindCheckpoint: res.rewindCheckpoint,
      restoredFiles: res.restoredFiles,
      mode: res.mode,
      excludedMessageCount: res.excludedMessageCount,
      revertedMemoryIds: res.revertedMemoryIds,
    },
  };
}

/**
 * Concrete narrow facade owning workspace CAS checkpoints, atomic rewind journals,
 * and CoW snapshot sandboxes.
 */
export class WorkspaceEngine {
  readonly snapshots: SnapshotStore;

  constructor(
    readonly executor: SqliteExecutor,
    fallbackBlobDir?: string | null,
  ) {
    this.snapshots = getSnapshotStore(executor, fallbackBlobDir);
  }

  listRecentCheckpointSummaries(topicId: string, limit = 5) {
    return listRecentCheckpointSummariesForRelay(this.executor.db, topicId, limit);
  }

  readonly snapshotBaselineBlobs = snapshotBaselineBlobs;
  readonly prepareCheckpointDiffAssets = prepareCheckpointDiffAssets;

  commitPreparedCheckpoint(cp: Checkpoint): Checkpoint {
    return commitPreparedCheckpoint(this.executor.db, cp);
  }

  reconcileStartup(
    workspacePaths: readonly (string | null)[],
    sandboxDirsToCleanup: readonly (string | null | undefined)[],
  ): void {
    rollForwardRewindJournals(this.executor.db);
    const pendingStageDirs = new Set(
      listPendingRewindStageDirs(this.executor.db).map(normalizeStagePathForCompare),
    );
    cleanupOrphanRewindStages(workspacePaths, pendingStageDirs);
    teardownSandboxDirsSafe(sandboxDirsToCleanup);
  }

  readonly forkSnapshot = forkSnapshotOp;
  readonly promoteSnapshot = promoteSnapshotOp;
  readonly mergeChildSnapshot = mergeChildSnapshotOp;
  readonly dropSnapshotSubtree = dropSnapshotSubtreeOp;
  readonly refreshSnapshotState = refreshSnapshotStateOp;
  readonly teardownSandboxDirs = teardownSandboxDirsSafe;
  readonly evaluateAndRunVerifyGate = evaluateAndRunVerifyGate;
}

export function getWorkspaceEngine(
  target: SqliteExecutorTarget,
  fallbackBlobDir?: string | null,
): WorkspaceEngine {
  return new WorkspaceEngine(getSqliteExecutor(target), fallbackBlobDir);
}
