import { randomUUID } from "node:crypto";
import type {
  Checkpoint,
  CreateTopicBody,
  DeskCreateSessionBody,
  DeskTopicView,
  DeskUpdateTaskMetaBody,
  FileExplainEntry,
  RewindCheckpointMode,
  SessionHandoffResult,
  StageLoopView,
  StandaloneSession,
  TaskMeta,
  Topic,
} from "../contracts/index.js";
import {
  type deskRewindCheckpointPreviewSchema,
  V1_CAPABILITY_PACK_IDS,
} from "../contracts/index.js";
import { RewindPolicy } from "../governance/content-policies.js";
import {
  applyPreparedRewindFs,
  cleanupPreparedRewindStage,
  commitPreparedCheckpoint,
  deleteRewindJournal,
  explainProjectFile,
  getCheckpointById,
  listProjectCheckpoints,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
  previewCheckpointRewind,
  recordRewindJournal,
} from "../state/checkpoints.js";
import { revertAgentMemoryItem } from "../state/memory.js";
import { bumpThreadEpoch } from "../state/runtime-state.js";
import {
  clearThreadHandoffBoundary,
  createStandaloneSessionRow,
} from "../state/standalone-sessions.js";
import {
  buildStageLoopView,
  getTaskMeta,
  isMessageExcludedByRewind,
  updateTaskMeta,
  validateTaskStage,
} from "../state/task-meta.js";
import { provisionManagedWorkspaceDir, scanWorkspaceManifest } from "../state/workspace-fs.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { syncAllMirrorsForTopicOp, syncMirrorsForScope } from "./memory-operations.js";
import { resolveSessionRollThreshold, rollSessionIfNeeded } from "./session-handoff.js";

export function createTopicOp(
  ctx: DeskRuntimeContext,
  input: CreateTopicBody,
  buildTopicView: (topic: Topic) => DeskTopicView,
): DeskTopicView {
  const topicId = randomUUID();
  const explicitWorkspace = input.workspacePath?.trim();
  const resolvedWorkspace = explicitWorkspace
    ? explicitWorkspace
    : ctx.defaultWorkspacesDir
      ? provisionManagedWorkspaceDir(ctx.defaultWorkspacesDir, topicId, input.title)
      : null;

  const view = ctx.store.transaction(() => {
    ctx.store.ensureSecretarySession();
    const topic = ctx.store.createTopic({
      id: topicId,
      title: input.title,
      capabilityPackIds: input.capabilityPackIds ?? [...V1_CAPABILITY_PACK_IDS],
      autoDispatch: input.autoDispatch ?? true,
      memoryDoc: input.memoryDoc ?? "",
      workspacePath: resolvedWorkspace,
      stages: input.stages ?? [],
    });
    return buildTopicView(topic);
  });
  if (view.workspacePath) syncAllMirrorsForTopicOp(ctx, view.id);
  ctx.emitUpdate("topic_created", { topicId: view.id });
  return view;
}

export function createStandaloneSessionOp(
  ctx: DeskRuntimeContext,
  body: DeskCreateSessionBody,
): { status: 201; data: StandaloneSession } | { status: 404; code: "topic_not_found" } {
  const created = ctx.store.transaction(() => {
    if (body.topicId) {
      const topic = ctx.store.getTopic(body.topicId);
      if (!topic) return null;
    }
    return createStandaloneSessionRow(ctx.db, {
      ...(body.name ? { name: body.name } : {}),
      topicId: body.topicId ?? null,
    });
  });
  if (!created) return { status: 404, code: "topic_not_found" };
  ctx.emitUpdate("message_committed", { threadId: created.id, topicId: created.topicId });
  return { status: 201, data: created };
}

export function handoffSessionOp(
  ctx: DeskRuntimeContext,
  threadId: string,
  reason?: string,
):
  | { status: 200; data: SessionHandoffResult }
  | { status: 404; code: "thread_not_found" }
  | { status: 409; code: "handoff_not_supported" } {
  const kind = ctx.store.transaction(() => ctx.store.getThreadKind(threadId), "BEGIN");
  if (!kind) return { status: 404, code: "thread_not_found" };
  const rolled = rollSessionIfNeeded(ctx.db, ctx.store, threadId, {
    thresholdTokens: resolveSessionRollThreshold(ctx.env),
    force: true,
    ...(reason ? { reason } : {}),
  });
  if (!rolled) return { status: 404, code: "thread_not_found" };
  if (rolled.rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled.activeSessionId,
      ...(kind === "worker" ? { workerSessionId: threadId } : {}),
    });
  }
  return { status: 200, data: rolled };
}

export function getStageLoopViewOp(
  ctx: DeskRuntimeContext,
  topicId: string,
): { status: 200; data: StageLoopView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(() => buildStageLoopView(ctx.db, topicId), "BEGIN");
  if (!view) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: view };
}

export function updateTaskMetaOp(
  ctx: DeskRuntimeContext,
  taskId: string,
  body: DeskUpdateTaskMetaBody,
):
  | { status: 200; data: TaskMeta }
  | { status: 400; code: "invalid_request" }
  | { status: 404; code: "task_not_found" } {
  const res = ctx.store.transaction<
    | { status: 200; data: TaskMeta }
    | { status: 400; code: "invalid_request" }
    | { status: 404; code: "task_not_found" }
  >(() => {
    const worker = ctx.store.getWorkerSession(taskId);
    if (!worker) return { status: 404, code: "task_not_found" };
    const topic = ctx.store.getTopic(worker.topicId);
    if (!topic) return { status: 404, code: "task_not_found" };
    if (!getTaskMeta(ctx.db, taskId)) return { status: 404, code: "task_not_found" };
    if (body.stage !== undefined) {
      const check = validateTaskStage(topic.stages, body.stage);
      if (!check.ok) return { status: 400, code: "invalid_request" };
    }
    const updated = updateTaskMeta(ctx.db, topic.stages, taskId, {
      ...(body.stage !== undefined ? { stage: body.stage } : {}),
      ...(body.bounce !== undefined ? { bounce: body.bounce } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(body.todos !== undefined ? { todos: body.todos } : {}),
      ...(body.lifecycleMode !== undefined ? { lifecycleMode: body.lifecycleMode } : {}),
    });
    return updated ? { status: 200, data: updated } : { status: 404, code: "task_not_found" };
  });
  if (res.status === 200) {
    ctx.emitUpdate("worker_updated", { threadId: taskId, workerSessionId: taskId });
  }
  return res;
}

export function listCheckpointsOp(
  ctx: DeskRuntimeContext,
  topicId: string,
): { status: 200; data: { checkpoints: Checkpoint[] } } | { status: 404; code: "topic_not_found" } {
  const res = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return null;
    return { checkpoints: listProjectCheckpoints(ctx.db, topicId) };
  }, "BEGIN");
  if (!res) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: res };
}

export function explainFileOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  relPath: string,
):
  | { status: 200; data: { path: string; history: FileExplainEntry[] } }
  | { status: 400; code: "invalid_path" }
  | { status: 403; code: "desk_meta_forbidden" }
  | { status: 404; code: "topic_not_found" } {
  const res = ctx.store.transaction<
    | { kind: "topic_not_found" }
    | { kind: "invalid_path" | "desk_meta_forbidden" }
    | { kind: "ok"; path: string; history: FileExplainEntry[] }
  >(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { kind: "topic_not_found" };
    const explained = explainProjectFile(ctx.db, topicId, relPath);
    if (!explained.ok) return { kind: explained.code };
    return { kind: "ok", path: explained.path, history: explained.history };
  }, "BEGIN");
  if (res.kind === "ok") return { status: 200, data: { path: res.path, history: res.history } };
  if (res.kind === "topic_not_found") return { status: 404, code: "topic_not_found" };
  if (res.kind === "desk_meta_forbidden") return { status: 403, code: "desk_meta_forbidden" };
  return { status: 400, code: "invalid_path" };
}

export function rewindCheckpointOp(
  ctx: DeskRuntimeContext,
  checkpointId: string,
  options?: {
    note?: string;
    mode?: RewindCheckpointMode;
    dryRun?: boolean;
    revertMemoryIds?: string[];
  },
):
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
  | { status: 409; code: "worker_running" } {
  const note = options?.note;
  const mode: RewindCheckpointMode = options?.mode ?? "files_only";

  if (options?.dryRun === true) {
    const previewRes = ctx.store.transaction(() => {
      const cp = getCheckpointById(ctx.db, checkpointId);
      if (!cp) return { ok: false as const, code: "checkpoint_not_found" as const };
      const topic = ctx.store.getTopic(cp.topicId);
      if (!topic?.workspacePath)
        return { ok: false as const, code: "workspace_not_bound" as const };
      return previewCheckpointRewind(ctx.db, topic.workspacePath, checkpointId);
    }, "BEGIN");
    if (!previewRes.ok) return { status: 404, code: previewRes.code };
    return { status: 200, data: previewRes.preview };
  }

  // Phase 1 (outside tx): validate checkpoint, stage files to .desk/.rewind_stage_*, prepare backup assets
  const preRead = ctx.store.transaction(() => {
    const cp = getCheckpointById(ctx.db, checkpointId);
    if (!cp) return { ok: false as const, code: "checkpoint_not_found" as const };
    const topic = ctx.store.getTopic(cp.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    const taskMetaBefore = cp.taskId ? getTaskMeta(ctx.db, cp.taskId) : null;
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

  // Phase 2 (single sync tx): verify no running worker or active_exec_count, write rewind_journal + DB rewind
  const dbRes = ctx.store.transaction(() => {
    const cp = getCheckpointById(ctx.db, checkpointId);
    if (!cp) return { ok: false as const, code: "checkpoint_not_found" as const };
    const topic = ctx.store.getTopic(cp.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    if (ctx.store.hasRunningWorkerOrExecOnTopic(cp.topicId)) {
      return { ok: false as const, code: "worker_running" as const };
    }
    const pre = previewCheckpointRewind(ctx.db, topic.workspacePath, checkpointId, currentManifest);
    const cuts = pre.ok ? pre.perThreadCuts : [];
    const eligibleMemoryIds = pre.ok ? pre.preview.agentMemoriesToRevert.map((m) => m.id) : [];
    const eligibleMemorySet = new Set(eligibleMemoryIds);
    const rewindPlan = RewindPolicy.resolvePlan(mode, {
      eligibleAgentMemoryIds: eligibleMemoryIds,
      ...(options?.revertMemoryIds ? { requestedMemoryIds: options.revertMemoryIds } : {}),
    });

    recordRewindJournal(ctx.db, {
      id: journalId,
      topicId: cp.topicId,
      checkpointId: cp.id,
      stageDir: preparedFs.plan.stageDir,
      payload: {
        stagedWrites: preparedFs.plan.stagedWrites.map((w) => ({
          relPath: w.relPath,
          stageAbs: w.stageAbs,
          targetAbs: w.targetAbs,
        })),
        toDelete: preparedFs.plan.toDelete.map((d) => ({
          relPath: d.relPath,
          absPath: d.absPath,
          rootRealPath: d.rootRealPath,
        })),
      },
    });

    const backupCheckpoint = commitPreparedCheckpoint(ctx.db, preparedBackup);

    const revertedMemoryIds: string[] = [];
    for (const mid of rewindPlan.memoryIdsToRevert) {
      const reverted = revertAgentMemoryItem(ctx.db, mid, {
        doNotRestoreIds: eligibleMemorySet,
        cutoffCreatedAt: cp.createdAt,
      });
      if (reverted.ok) revertedMemoryIds.push(mid);
    }

    let excludedMessageCount = 0;
    let dismissedReviews = 0;
    let workerName: string | null = null;
    const affectedWorkerIds: string[] = [];
    const cpLabel = [cp.stage ? `${cp.stage} · ` : "", cp.intentSummary]
      .join("")
      .replace(/<[a-zA-Z!/][^>]*>/g, "")
      .replace(/```/g, "")
      .replace(/\0/g, "")
      .trim()
      .slice(0, 140);
    const receiptNote = note?.trim()
      ? `（${note
          .trim()
          .replace(/<[a-zA-Z!/][^>]*>/g, "")
          .replace(/```/g, "")
          .replace(/\0/g, "")
          .slice(0, 60)}）`
      : "";
    const fullRewindSummary = [
      ...`已回退至检查点「${cpLabel || cp.id.slice(0, 8)}」，该点之后的修改与待验收内容已撤销${receiptNote}。`,
    ]
      .slice(0, 280)
      .join("");
    const filesOnlyNotice = `工作区文件已回退至检查点「${cpLabel || cp.id.slice(0, 8)}」${receiptNote}`;

    for (const cut of cuts) {
      bumpThreadEpoch(ctx.db, cut.threadId);
      const isTargetWorker = cut.threadId === cp.taskId;
      const hasCutMessages = cut.excludedMessageIds.length > 0;
      if (!isTargetWorker && !hasCutMessages) continue;
      affectedWorkerIds.push(cut.threadId);

      const targetWorker = ctx.store.getWorkerSession(cut.threadId);
      if (targetWorker && (isTargetWorker || !workerName)) {
        workerName = targetWorker.name;
      }

      if (!rewindPlan.cutContext) {
        // Q1 = C (files_only): preserve worker history, workerState, and open review card;
        // append non-destructive notice in TaskMeta note & receipt summary only.
        if (isTargetWorker && getTaskMeta(ctx.db, cut.threadId)) {
          updateTaskMeta(ctx.db, topic.stages, cut.threadId, {
            note: filesOnlyNotice,
          });
        }
        if (isTargetWorker && targetWorker?.lastReceipt) {
          const prevSummary = targetWorker.lastReceipt.summary;
          const nextSummary = prevSummary.includes(filesOnlyNotice)
            ? prevSummary
            : [...`${prevSummary}（${filesOnlyNotice}）`].slice(0, 280).join("");
          ctx.store.saveWorkerReceipt(
            cut.threadId,
            { ...targetWorker.lastReceipt, summary: nextSummary },
            targetWorker.workerState,
          );
        }
        continue;
      }

      const addRewoundGroup = hasCutMessages
        ? {
            checkpointId: cp.id,
            anchorMessageId: cut.anchorMessageId,
            excludedMessageIds: cut.excludedMessageIds,
          }
        : undefined;
      const restoreMessageIds = cut.keptMessageIds.length > 0 ? cut.keptMessageIds : undefined;
      const cutExcluded = addRewoundGroup ? addRewoundGroup.excludedMessageIds.length : 0;
      excludedMessageCount += cutExcluded;

      if (rewindPlan.clearHandoffPastCut) {
        clearThreadHandoffBoundary(ctx.db, cut.threadId);
      }

      if (rewindPlan.bounceTaskMeta && getTaskMeta(ctx.db, cut.threadId)) {
        const suffixParts: string[] = [];
        if (cutExcluded > 0) suffixParts.push(`屏蔽 ${cutExcluded} 条后续对话`);
        if (isTargetWorker && revertedMemoryIds.length > 0) {
          suffixParts.push(`撤回 ${revertedMemoryIds.length} 条 AI 笔记`);
        }
        const suffix = suffixParts.length > 0 ? `（${suffixParts.join("，")}）` : "";
        updateTaskMeta(ctx.db, topic.stages, cut.threadId, {
          bounce: true,
          note: note?.trim()
            ? `Checkpoint 回退：${note.trim()}${suffix}`
            : `Checkpoint 回退重做${suffix}`,
          ...(addRewoundGroup ? { addRewoundGroup } : {}),
          ...(restoreMessageIds ? { restoreMessageIds } : {}),
        });
      }
      if (rewindPlan.dismissReview) {
        dismissedReviews += ctx.store.resolveOpenAttentionForWorker(
          cut.threadId,
          "READY_FOR_REVIEW",
          "dismissed",
        );
      }
      if (rewindPlan.resetWorkerState && targetWorker) {
        ctx.store.saveWorkerReceipt(
          cut.threadId,
          { status: "interrupted", summary: fullRewindSummary },
          "idle",
        );
      }
    }

    if (cp.taskId && !cuts.some((cut) => cut.threadId === cp.taskId)) {
      bumpThreadEpoch(ctx.db, cp.taskId);
      affectedWorkerIds.push(cp.taskId);
    }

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
      affectedWorkerIds,
      unrevertedMemoryCount: rewindPlan.unrevertedMemoryCount,
    };
  });
  if (!dbRes.ok) {
    cleanupPreparedRewindStage(preparedFs.plan);
    if (dbRes.code === "worker_running") return { status: 409, code: "worker_running" as const };
    return { status: 404, code: dbRes.code };
  }

  // Phase 3 (outside tx): atomic renameSync swap + record rewind checkpoint & clear journal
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
    const cp = commitPreparedCheckpoint(ctx.db, preparedRewindCp);
    deleteRewindJournal(ctx.db, journalId);
    return cp;
  });
  const res = {
    ...dbRes,
    rewindCheckpoint,
    restoredFiles: applied.restoredFiles,
  };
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
  ctx.enqueueDeskUpdate(`rewind:${res.rewoundTo.topicId}:${res.rewoundTo.taskId ?? "topic"}`, {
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
  if (res.revertedMemoryIds.length > 0) {
    syncMirrorsForScope(ctx, "topic", res.rewoundTo.topicId);
    ctx.emitUpdate("memory_updated", {
      topicId: res.rewoundTo.topicId,
      ...(res.rewoundTo.taskId ? { workerSessionId: res.rewoundTo.taskId } : {}),
    });
  }
  if (res.dismissedReviews > 0) {
    ctx.emitUpdate("attention_updated", {
      topicId: res.rewoundTo.topicId,
      ...(res.rewoundTo.taskId ? { workerSessionId: res.rewoundTo.taskId } : {}),
    });
  }
  for (const workerId of res.affectedWorkerIds) {
    ctx.emitUpdate("worker_updated", {
      topicId: res.rewoundTo.topicId,
      threadId: workerId,
      workerSessionId: workerId,
    });
  }
  ctx.emitUpdate("checkpoint_updated", {
    topicId: res.rewoundTo.topicId,
    ...(res.rewoundTo.taskId ? { workerSessionId: res.rewoundTo.taskId } : {}),
  });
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
