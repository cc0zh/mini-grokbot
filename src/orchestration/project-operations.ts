import { randomUUID } from "node:crypto";
import { CAPABILITY_PACK_IDS, MAX_ACTIVE_COWORKERS } from "../contracts/agent-primitives.js";
import type {
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  StageLoopView,
} from "../contracts/desk-views.js";
import type {
  CreateTopicBody,
  DeskCreateSessionBody,
  DeskUpdateTaskMetaBody,
  DeskWorkerSummary,
  deskRewindCheckpointPreviewSchema,
  Schedule,
  SecretarySession,
  Topic,
  UpdateTopicBody,
  WorkerSession,
} from "../contracts/domain.js";
import type {
  Checkpoint,
  FileExplainEntry,
  RewindCheckpointMode,
  SessionHandoffResult,
  TaskMeta,
} from "../contracts/workspace-schemas.js";
import { RewindPolicy } from "../governance/content-policies.js";
import { ImagePolicy } from "../governance/image-policy.js";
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
import type { SessionStore } from "../state/session-store.js";
import { buildStageLoopView } from "../state/stage-loop-view.js";
import { isMessageExcludedByRewind, validateTaskStage } from "../state/task-meta.js";
import type { WorkflowStore } from "../state/workflow-store.js";
import { provisionManagedWorkspaceDir, scanWorkspaceManifest } from "../state/workspace-fs.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { reconcileTopicWatermarkFromMemoryInTx, syncMirrorsForScope } from "./memory-operations.js";
import { resolveSessionRollThreshold, rollSessionIfNeeded } from "./session-handoff.js";
import { collectCascadingRewindSubtreeInTx } from "./subagent-operations.js";
import { applyWorkerLifecycleInTx, flushWorkerLifecyclePostCommit } from "./worker-lifecycle.js";
import { reconcileOrphanWaitingWorkflowsInTx } from "./workflow-runner.js";

export function buildTopicView(
  store: SessionStore,
  topic: Topic,
  workflows?: WorkflowStore,
): DeskTopicView {
  const workers = store
    .listWorkerSessions(topic.id)
    .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
  const workerSummaries: DeskWorkerSummary[] = workers.map((worker) => ({
    ...worker,
    activeRunId: store.getActiveRunId(worker.id),
  }));
  return {
    ...topic,
    workers: workerSummaries,
    workflowRuns: workflows?.listSummariesByTopic(topic.id) ?? [],
  };
}

export function createTopicOp(ctx: DeskRuntimeContext, input: CreateTopicBody): DeskTopicView {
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
      capabilityPackIds: input.capabilityPackIds ?? [...CAPABILITY_PACK_IDS],
      autoDispatch: input.autoDispatch ?? true,
      memoryDoc: input.memoryDoc ?? "",
      workspacePath: resolvedWorkspace,
    });
    if (input.memoryDoc?.trim()) {
      ctx.memory?.seedInitialTopicMemory({
        topicId: topic.id,
        memoryDoc: input.memoryDoc,
        createdAt: topic.createdAt,
      });
    }
    return buildTopicView(ctx.store, topic, ctx.workflows);
  });
  if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
  ctx.emitUpdate("topic_created", { topicId: view.id });
  return view;
}

export function createCoworkerSessionOp(
  ctx: DeskRuntimeContext,
  body: DeskCreateSessionBody,
):
  | { status: 201; data: WorkerSession }
  | { status: 404; code: "topic_not_found" }
  | { status: 409; code: "coworker_cap_exceeded" } {
  const created = ctx.store.transaction<
    | { status: 201; data: WorkerSession }
    | { status: 404; code: "topic_not_found" }
    | { status: 409; code: "coworker_cap_exceeded" }
  >(() => {
    const topic = ctx.store.getTopic(body.topicId);
    if (!topic) return { status: 404, code: "topic_not_found" };
    if (ctx.store.countActiveCoworkers(topic.id) >= MAX_ACTIVE_COWORKERS) {
      return { status: 409, code: "coworker_cap_exceeded" };
    }
    const secretary = ctx.store.ensureSecretarySession();
    const activeCount = ctx.store.countActiveCoworkers(topic.id);
    const worker = ctx.store.createWorkerSession({
      topicId: topic.id,
      sessionKind: "coworker",
      ...(body.agentType ? { agentType: body.agentType } : {}),
      name: body.name?.trim() || `${topic.title}-同事#${activeCount + 1}`,
      parentThreadId: secretary.id,
      workerState: "idle",
    });
    ctx.store.tasks.ensure({
      taskId: worker.id,
      stage: null,
      originSessionId: secretary.id,
      originMessageId: null,
      originText: worker.name,
    });
    return { status: 201, data: worker };
  });
  if (created.status === 201) {
    ctx.emitUpdate("worker_updated", {
      topicId: created.data.topicId,
      threadId: created.data.id,
      workerSessionId: created.data.id,
    });
  }
  return created;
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
  const rolled = rollSessionIfNeeded(ctx.store, threadId, {
    thresholdTokens: resolveSessionRollThreshold(ctx.env),
    force: true,
    ...(reason ? { reason } : {}),
    ...(ctx.memory ? { memory: ctx.memory } : {}),
  });
  if (!rolled) return { status: 404, code: "thread_not_found" };
  if (rolled.rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled.activeSessionId,
      ...(kind !== "secretary" ? { workerSessionId: threadId } : {}),
    });
  }
  return { status: 200, data: rolled };
}

export function getStageLoopViewOp(
  ctx: DeskRuntimeContext,
  topicId: string,
): { status: 200; data: StageLoopView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(
    () =>
      buildStageLoopView(
        ctx.store.executor.db,
        topicId,
        ctx.workflows?.listSummariesByTopic(topicId) ?? [],
      ),
    "BEGIN",
  );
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
    if (!ctx.store.tasks.get(taskId)) return { status: 404, code: "task_not_found" };
    if (body.stage !== undefined) {
      const check = validateTaskStage([], body.stage);
      if (!check.ok) return { status: 400, code: "invalid_request" };
    }
    const updated = ctx.store.tasks.update([], taskId, {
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
    return { checkpoints: listProjectCheckpoints(ctx.store.executor.db, topicId) };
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
    const explained = explainProjectFile(ctx.store.executor.db, topicId, relPath);
    if (!explained.ok) return { kind: explained.code };
    return { kind: "ok", path: explained.path, history: explained.history };
  }, "BEGIN");
  if (res.kind === "ok") return { status: 200, data: { path: res.path, history: res.history } };
  if (res.kind === "topic_not_found") return { status: 404, code: "topic_not_found" };
  if (res.kind === "desk_meta_forbidden") return { status: 403, code: "desk_meta_forbidden" };
  return { status: 400, code: "invalid_path" };
}

function applyFilesOnlyWorkerNotice(
  ctx: DeskRuntimeContext,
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
  ctx: DeskRuntimeContext;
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
    applyWorkerLifecycleInTx(ctx.store, cut.threadId, "rewind_files_only");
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
    applyWorkerLifecycleInTx(ctx.store, cut.threadId, "rewind_files_only");
    if (isTargetWorker) applyFilesOnlyWorkerNotice(ctx, topicStages, cut.threadId, filesOnlyNotice);
    return { affected: true, isTargetWorker, workerName, excludedCount: 0, dismissedReviews: 0 };
  }
  const cutLifecycle = applyWorkerLifecycleInTx(ctx.store, cut.threadId, "rewind_context_cut");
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
  ctx: DeskRuntimeContext,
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

function readPreRewindTarget(ctx: DeskRuntimeContext, checkpointId: string) {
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
  ctx: DeskRuntimeContext,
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
  ctx.enqueueParentNotice(`rewind:${res.rewoundTo.topicId}:${res.rewoundTo.taskId ?? "topic"}`, {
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
    syncMirrorsForScope(ctx, "topic", res.rewoundTo.topicId);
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

export function rewindCheckpointOp(
  ctx: DeskRuntimeContext,
  checkpointId: string,
  options?: {
    note?: string | undefined;
    mode?: RewindCheckpointMode | undefined;
    dryRun?: boolean | undefined;
    revertMemoryIds?: readonly string[] | undefined;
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
    return dryRunRewindPreview(ctx, checkpointId);
  }

  // Phase 1 (outside tx): validate checkpoint, stage files to .desk/.rewind_stage_*, prepare backup assets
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
  // Phase 2 (single sync tx): verify no running worker or active_exec_count, write rewind_journal + DB rewind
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

    const droppedSnapshots = collectCascadingRewindSubtreeInTx(ctx.store, ctx.snapshots, {
      topicId: cp.topicId,
      checkpointCreatedAt: cp.createdAt,
      rewoundThreadIds: affectedWorkerIds,
    });
    affectedWorkerIds.push(...droppedSnapshots.pausedThreadIds);
    const orphanWorkflows = reconcileOrphanWaitingWorkflowsInTx(
      ctx.store,
      ctx.workflows,
      ctx.snapshots,
      cp.topicId,
    );
    dismissedReviews += orphanWorkflows.resolvedAttentionCount;
    if (ctx.memory) reconcileTopicWatermarkFromMemoryInTx(ctx.memory, cp.topicId);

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
    const cp = commitPreparedCheckpoint(db, preparedRewindCp);
    deleteRewindJournal(db, journalId);
    return cp;
  });
  flushWorkerLifecyclePostCommit(ctx, {
    abortTargets: dbRes.pausedChildIds.map((tid) => ({
      threadId: tid,
      reason: "checkpoint_rewound",
    })),
    sandboxDirsToCleanup: dbRes.droppedSandboxDirs,
    skillThreadsToRelease: dbRes.pausedChildIds,
  });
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

export function updateTopicOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  body: UpdateTopicBody,
): { status: 200; data: DeskTopicView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(() => {
    const updated = ctx.store.updateTopic(topicId, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.autoDispatch !== undefined ? { autoDispatch: body.autoDispatch } : {}),
      ...(body.capabilityPackIds !== undefined
        ? { capabilityPackIds: body.capabilityPackIds }
        : {}),
      ...(body.memoryDoc !== undefined ? { memoryDoc: body.memoryDoc } : {}),
      ...(body.workspacePath !== undefined ? { workspacePath: body.workspacePath } : {}),
      ...(body.archived !== undefined ? { archived: body.archived } : {}),
    });
    if (updated && body.memoryDoc?.trim()) {
      ctx.memory?.seedInitialTopicMemory({
        topicId: updated.id,
        memoryDoc: body.memoryDoc,
        createdAt: updated.updatedAt,
      });
    }
    return updated ? buildTopicView(ctx.store, updated, ctx.workflows) : null;
  });
  if (!view) return { status: 404, code: "topic_not_found" };
  if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
  ctx.emitUpdate("topic_updated", { topicId: view.id });
  return { status: 200, data: view };
}

export function getDeskSnapshotOp(
  ctx: DeskRuntimeContext,
  schedules?: readonly Schedule[],
): DeskSnapshot {
  return ctx.store.transaction(() => {
    const secretary: SecretarySession = ctx.store.ensureSecretarySession();
    const topics = ctx.store
      .listTopics()
      .map((topic) => buildTopicView(ctx.store, topic, ctx.workflows));
    const attentionItems = ctx.store.listAttentionItems({ status: "open" });
    return {
      secretary,
      topics,
      attentionItems,
      schedules: schedules ? [...schedules] : (ctx.schedules?.list() ?? []),
      runtime: { aiMode: "live", modelId: ctx.env.OPENAI_MODEL?.trim() || null },
      supportsVision: ImagePolicy.resolveVisionSupport(ctx.env),
      eventCursor: ctx.events.cursor(),
      eventEpoch: ctx.events.eventEpoch,
    };
  }, "BEGIN");
}

export function getSessionSnapshotOp(
  ctx: DeskRuntimeContext,
  threadId: string,
): DeskSessionSnapshot | null {
  const base = ctx.store.transaction(() => {
    if (threadId === "secretary") {
      const secretary = ctx.store.ensureSecretarySession();
      return {
        plane: "control" as const,
        workspaceRoot: null,
        snapshot: {
          session: secretary,
          topic: null,
          messages: ctx.store.listMessages(secretary.id),
          runs: ctx.store.listRuns(secretary.id),
          toolReceipts: ctx.store.receipts.listTurnReceipts({
            threadId: secretary.id,
            workspacePath: null,
          }),
          subagents: [],
          attentionItems: ctx.store.listAttentionItems({ status: "open" }),
          latestRun: ctx.store.getLatestRun(secretary.id),
          eventCursor: ctx.events.cursor(),
          eventEpoch: ctx.events.eventEpoch,
        },
      };
    }
    const worker = ctx.store.getWorkerSession(threadId);
    if (!worker) return null;
    const topic = ctx.store.getTopic(worker.topicId);
    const attentionItems = ctx.store
      .listAttentionItems({ status: "open", topicId: worker.topicId })
      .filter((item) => item.workerSessionId === worker.id || item.workerSessionId === null);
    const childSubagents = ctx.store.listSubagentSessionsByParent(worker.id).map((sub) => {
      const subMsgs = ctx.store.listMessages(sub.id);
      const lastAssistant = [...subMsgs].reverse().find((m) => m.author === "assistant");
      const subReceipts = ctx.store.receipts.listTurnReceipts({
        threadId: sub.id,
        workspacePath: topic?.workspacePath ?? null,
      });
      return {
        threadId: sub.id,
        name: sub.name,
        agentType: sub.agentType,
        mode:
          sub.agentType === "scout" || sub.agentType === "reviewer"
            ? ("scout" as const)
            : ("subworker" as const),
        status: sub.workerState,
        snapshotId: sub.activeSnapshotId,
        summary: sub.lastReceipt?.summary ?? lastAssistant?.text.slice(0, 200) ?? "",
        blocker: sub.lastReceipt?.blocker ?? null,
        thinkingText: lastAssistant?.thinkingText ?? null,
        receiptIds: subReceipts.map((r) => r.receiptId),
        toolReceipts: subReceipts,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      };
    });
    return {
      plane: "data" as const,
      workspaceRoot: topic?.workspacePath ?? null,
      snapshot: {
        session: worker,
        topic,
        messages: ctx.store.listMessages(worker.id),
        runs: ctx.store.listRuns(worker.id),
        toolReceipts: ctx.store.receipts.listTurnReceipts({
          threadId: worker.id,
          workspacePath: topic?.workspacePath ?? null,
        }),
        subagents: childSubagents,
        attentionItems,
        latestRun: ctx.store.getLatestRun(worker.id),
        eventCursor: ctx.events.cursor(),
        eventEpoch: ctx.events.eventEpoch,
      },
    };
  }, "BEGIN");
  if (!base) return null;
  const availableSkills = ctx.skillSessions?.listSessionSkills
    ? [
        ...ctx.skillSessions.listSessionSkills({
          plane: base.plane,
          workspaceRoot: base.workspaceRoot,
        }),
      ]
    : [];
  return { ...base.snapshot, availableSkills };
}
