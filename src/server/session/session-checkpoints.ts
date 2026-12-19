import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { AgentType } from "../../shared/agent-primitives.js";
import type {
  DeskDiscardForkResponse,
  DeskForkCheckpointResponse,
  DeskPromoteForkResponse,
} from "../../shared/http.js";
import type { RunOwnerKind } from "../../shared/session-protocol.js";
import {
  type Checkpoint,
  deskRewindCheckpointPreviewSchema,
  type FileExplainEntry,
  type ForkPromoteStrategy,
  type RewindCheckpointMode,
  type RewindThreadCut,
} from "../../shared/workspace-protocol.js";
import { MAX_ACTIVE_COWORKERS } from "../infra/agent-catalog.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { ScopedLiveHandles } from "../infra/live-handles.js";
import { decodeText, stmt } from "../infra/sql-primitives.js";
import { diffManifests, type WorkspaceManifestEntry } from "../infra/workspace-manifest.js";
import type { MemoryStore } from "../memory/memory.js";
import {
  deleteRewindJournal,
  ensureCheckpointsDdl,
  explainProjectFile,
  getCheckpointById,
  insertCheckpoint,
  listProjectCheckpoints,
  prepareCheckpointDiffAssets,
  readCheckpointTreeManifest,
  recordRewindJournal,
  snapshotBaselineBlobs,
} from "../workspace/checkpoints.js";
import {
  applyStagedTreeFs,
  persistSandboxBlobs,
  prepareManifestTreeStage,
  SnapshotMergePolicy,
  type SnapshotStore,
} from "../workspace/snapshots.js";
import {
  materializeCowSandbox,
  removePathWithRetry,
  scanWorkspaceManifest,
  teardownSandboxDirsSafe,
} from "../workspace/workspace-fs.js";
import { RewindPolicy } from "./session-policies.js";
import type { SkillAssignmentTracker } from "./session-skills.js";
import {
  isSnapshotPromotionReadonlyBlocked,
  refreshSnapshotStateOp,
  requireSnapshots,
} from "./session-snapshots.js";
import {
  getTaskMeta,
  isMessageExcludedByRewind,
  listWorkerThreadIdsByTopic,
  type SessionStore,
} from "./session-store.js";
import type { SessionEnvironment } from "./session-types.js";
import {
  cascadeRewindSubagents,
  enqueueParentNotice,
  teardownCoworkerLifecycleOp,
  transitionWorkerLifecycle,
} from "./worker-lifecycle.js";

function formatCutSnippet(
  role: SQLOutputValue | undefined,
  rawText: SQLOutputValue | undefined,
): string | null {
  const prefix = role === "assistant" ? "[AI]" : "[你]";
  const clean = String(decodeText(rawText)).replace(/\s+/g, " ").trim().slice(0, 80);
  return clean ? `${prefix} ${clean}` : null;
}

function expandKeptWithCompletedTurnReplies(
  db: DatabaseSync,
  threadId: string,
  seedIds: readonly string[],
): { keptIds: Set<string>; anchorMessageId: string | null } {
  const seedSet = new Set(seedIds);
  if (seedSet.size === 0) return { keptIds: seedSet, anchorMessageId: null };
  const findPairedAsst = stmt(
    db,
    `SELECT m.id FROM messages m
     JOIN runs r ON r.thread_id = m.thread_id AND r.id = m.run_id
     WHERE m.thread_id = ? AND m.role = 'assistant' AND r.input_message_id = ?`,
  );
  for (const msgId of seedIds) {
    for (const row of findPairedAsst.all(threadId, msgId)) {
      seedSet.add(String(row.id));
    }
  }
  const ordered = stmt(db, "SELECT id FROM messages WHERE thread_id = ? ORDER BY position ASC")
    .all(threadId)
    .map((r) => String(r.id))
    .filter((id) => seedSet.has(id));
  return { keptIds: new Set(ordered), anchorMessageId: ordered.at(-1) ?? null };
}

function resolveCheckpointKeptMessageIds(
  db: DatabaseSync,
  workspacePath: string,
  target: Checkpoint,
): { keptIds: Set<string>; anchorMessageId: string | null } {
  if (!target.taskId) return { keptIds: new Set(), anchorMessageId: null };
  if (target.transcriptRelPath) {
    const abs = path.join(workspacePath, ...target.transcriptRelPath.split("/"));
    if (existsSync(abs)) {
      try {
        const raw = JSON.parse(readFileSync(abs, "utf8")) as {
          messages?: Array<{ id?: unknown }>;
        };
        if (Array.isArray(raw.messages)) {
          const ids = raw.messages
            .map((m) => (typeof m?.id === "string" ? m.id : null))
            .filter((id): id is string => Boolean(id));
          if (ids.length > 0) {
            return expandKeptWithCompletedTurnReplies(db, target.taskId, ids);
          }
        }
      } catch {
        // Fallback to DB timestamp lookup below.
      }
    }
  }
  const rows = stmt(
    db,
    "SELECT id FROM messages WHERE thread_id = ? AND created_at <= ? ORDER BY position ASC",
  ).all(target.taskId, target.createdAt);
  const ids = rows.map((r) => String(r.id));
  return expandKeptWithCompletedTurnReplies(db, target.taskId, ids);
}

function computeTopicConsistentCut(
  db: DatabaseSync,
  workspacePath: string,
  targetCheckpoint: Checkpoint,
): RewindThreadCut[] {
  const workerThreadIds = listWorkerThreadIdsByTopic(db, targetCheckpoint.topicId);
  const cuts: RewindThreadCut[] = [];

  for (const threadId of workerThreadIds) {
    const meta = getTaskMeta(db, threadId);
    const rows = stmt(
      db,
      "SELECT id, text, role, created_at FROM messages WHERE thread_id = ? ORDER BY position ASC",
    ).all(threadId);

    const excludedMessageIds: string[] = [];
    const snippets: string[] = [];

    if (targetCheckpoint.taskId && threadId === targetCheckpoint.taskId) {
      const kept = resolveCheckpointKeptMessageIds(db, workspacePath, targetCheckpoint);
      for (const row of rows) {
        const msgId = String(row.id);
        if (kept.keptIds.has(msgId)) continue;
        if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
        excludedMessageIds.push(msgId);
        if (snippets.length < 6) {
          const snippet = formatCutSnippet(row.role, row.text);
          if (snippet) snippets.push(snippet);
        }
      }
      cuts.push({
        threadId,
        anchorMessageId: kept.anchorMessageId,
        keptMessageIds: [...kept.keptIds],
        excludedMessageIds,
        snippets,
      });
      continue;
    }

    const keptMessageIds: string[] = [];
    for (const row of rows) {
      const msgId = String(row.id);
      const createdAt = String(row.created_at);
      if (createdAt <= targetCheckpoint.createdAt) {
        keptMessageIds.push(msgId);
        continue;
      }
      if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
      excludedMessageIds.push(msgId);
      if (snippets.length < 6) {
        const snippet = formatCutSnippet(row.role, row.text);
        if (snippet) snippets.push(snippet);
      }
    }
    cuts.push({
      threadId,
      anchorMessageId: keptMessageIds.at(-1) ?? null,
      keptMessageIds,
      excludedMessageIds,
      snippets,
    });
  }

  return cuts;
}

function previewCheckpointRewind(
  db: DatabaseSync,
  workspacePath: string | null | undefined,
  checkpointId: string,
  precomputedManifest?: Record<string, WorkspaceManifestEntry>,
):
  | {
      ok: true;
      preview: ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>;
      anchorMessageId: string | null;
      keptMessageIds: string[];
      excludedMessageIds: string[];
      perThreadCuts: RewindThreadCut[];
    }
  | { ok: false; code: "checkpoint_not_found" | "workspace_not_bound" | "manifest_missing" } {
  const target = getCheckpointById(db, checkpointId);
  if (!target) return { ok: false, code: "checkpoint_not_found" };
  if (!workspacePath || !existsSync(workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const treeLoaded = readCheckpointTreeManifest(target, workspacePath);
  if (!treeLoaded.ok) return treeLoaded;
  const targetTree = treeLoaded.treeManifest;
  const currentManifest = precomputedManifest ?? scanWorkspaceManifest(workspacePath);
  const fileChanges = diffManifests(currentManifest, targetTree).map((f) => ({
    path: f.path,
    change: f.change,
  }));

  const perThreadCuts = computeTopicConsistentCut(db, workspacePath, target);
  const targetCut = target.taskId
    ? perThreadCuts.find((cut) => cut.threadId === target.taskId)
    : undefined;
  const anchorMessageId = targetCut?.anchorMessageId ?? null;
  const keptMessageIds = targetCut?.keptMessageIds ?? [];
  const excludedMessageIds = targetCut?.excludedMessageIds ?? [];
  const totalExcludedCount = perThreadCuts.reduce(
    (sum, cut) => sum + cut.excludedMessageIds.length,
    0,
  );
  const orderedCuts = targetCut
    ? [targetCut, ...perThreadCuts.filter((cut) => cut.threadId !== targetCut.threadId)]
    : perThreadCuts;
  const excludedSnippets: string[] = [];
  for (const cut of orderedCuts) {
    for (const snippet of cut.snippets) {
      if (excludedSnippets.length >= 6) break;
      excludedSnippets.push(snippet);
    }
    if (excludedSnippets.length >= 6) break;
  }

  return {
    ok: true,
    anchorMessageId,
    keptMessageIds,
    excludedMessageIds,
    perThreadCuts,
    preview: deskRewindCheckpointPreviewSchema.parse({
      dryRun: true,
      targetCheckpoint: target,
      fileChanges,
      excludedMessageCount: totalExcludedCount,
      excludedMessageSnippets: excludedSnippets,
      perThreadCuts,
      agentMemoriesToRevert: [],
    }),
  };
}

type RewindCheckpointDeps = {
  readonly store: SessionStore;
  readonly liveHandles: ScopedLiveHandles;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly snapshots?: SnapshotStore | undefined;
  readonly workflowRunner?:
    | {
        reconcileOrphanWaiting(topicId?: string): {
          readonly reconciledRunIds: readonly string[];
          readonly resolvedAttentionCount: number;
        };
      }
    | undefined;
  readonly memory?: MemoryStore | undefined;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  readonly globalMemoryDir?: string | null | undefined;
  isClosed?(): boolean;
  drainMailbox?(targetThreadId?: string): void;
};

type RewindCheckpointOptions = {
  readonly note?: string | undefined;
  readonly mode?: RewindCheckpointMode | undefined;
  readonly dryRun?: boolean | undefined;
  readonly revertMemoryIds?: readonly string[] | undefined;
};

type RewindCheckpointResult =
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
  if (rewindPlan.bounceTaskMeta) {
    if (!ctx.store.tasks.get(cut.threadId)) ctx.store.tasks.ensure({ taskId: cut.threadId });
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

function listCheckpointsOp(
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

function explainFileOp(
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

function rewindCheckpointOp(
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
  const treeLoaded = readCheckpointTreeManifest(preRead.cp, preRead.workspacePath);
  if (!treeLoaded.ok) return { status: 404, code: treeLoaded.code };
  const preparedFs = prepareManifestTreeStage({
    workspacePath: preRead.workspacePath,
    targetTree: treeLoaded.treeManifest,
    currentManifest,
  });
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

    const backupCheckpoint = insertCheckpoint(db, preparedBackup);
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
    const orphanWorkflows = ctx.workflowRunner
      ? ctx.workflowRunner.reconcileOrphanWaiting(cp.topicId)
      : { reconciledRunIds: [] as readonly string[], resolvedAttentionCount: 0 };
    dismissedReviews += orphanWorkflows.resolvedAttentionCount;
    if (ctx.memory) ctx.memory.reconcileWatermark(cp.topicId, ctx.store.consolidation);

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
    removePathWithRetry(preparedFs.plan.stageDir);
    if (dbRes.code === "worker_running") return { status: 409, code: "worker_running" as const };
    return { status: 404, code: dbRes.code };
  }

  const applied = applyStagedTreeFs(preparedFs.plan);
  const preparedRewindCp = prepareCheckpointDiffAssets({
    topicId: dbRes.rewoundTo.topicId,
    workspacePath: preRead.workspacePath,
    baselineManifest: currentManifest,
    currentManifest: applied.postApplyManifest,
    taskId: dbRes.rewoundTo.taskId,
    parentSessionId: dbRes.rewoundTo.parentSessionId,
    stage: dbRes.rewoundTo.stage,
    kind: "rewind",
    intentSummary: `回退至检查点 ${checkpointId.slice(0, 8)}（${dbRes.rewoundTo.intentSummary.slice(0, 60)}）`,
    decisionNotes: note ?? "",
  });
  const rewindCheckpoint = ctx.store.transaction(() => {
    const cp = insertCheckpoint(db, preparedRewindCp);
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

type ForkCheckpointInput = {
  readonly checkpointId: string;
  readonly name?: string | undefined;
  readonly prompt?: string | undefined;
  readonly agentType?: AgentType | undefined;
};

type PromoteForkInput = {
  readonly workerId: string;
  readonly note?: string | undefined;
  readonly strategy?: ForkPromoteStrategy | undefined;
};

type DiscardForkInput = {
  readonly workerId: string;
};

function resolveForkAgentType(
  explicit: AgentType | undefined,
  inherited: AgentType | undefined,
): AgentType {
  if (explicit) return explicit;
  if (inherited && inherited !== "scout" && inherited !== "reviewer") return inherited;
  return "general";
}

export function settleForkedCoworkerTurnOp(
  ctx: { readonly store: SessionStore; readonly snapshots?: SnapshotStore | undefined },
  threadId: string,
): boolean {
  if (!ctx.snapshots) return false;
  const snapshots = ctx.snapshots;
  const info = ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(threadId);
    if (worker?.sessionKind !== "coworker" || !worker.activeSnapshotId) return null;
    const topic = ctx.store.getTopic(worker.topicId);
    const snap = snapshots.getById(worker.activeSnapshotId);
    return { worker, topic, snap };
  }, "BEGIN");
  if (!info?.snap) return false;

  const refreshed = refreshSnapshotStateOp(ctx, info.snap.id);
  if (
    refreshed.ok &&
    refreshed.snapshot.sandboxRelDir &&
    existsSync(refreshed.snapshot.sandboxRelDir)
  ) {
    persistSandboxBlobs(
      refreshed.workspacePath,
      refreshed.snapshot.sandboxRelDir,
      refreshed.snapshot.headManifest,
    );
  }
  return true;
}

function forkCheckpointOp(
  ctx: {
    readonly store: SessionStore;
    readonly snapshots?: SnapshotStore | undefined;
    readonly env: SessionEnvironment;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
    runGuarded(label: string, fn: () => Promise<unknown>): void;
    spawnDelegatedTurn(
      workerSessionId: string,
      task: string,
      ownerKind?: RunOwnerKind,
    ): Promise<void>;
  },
  input: ForkCheckpointInput,
):
  | { status: 200; data: DeskForkCheckpointResponse }
  | {
      status: 404;
      code: "checkpoint_not_found" | "topic_not_found" | "workspace_not_bound" | "manifest_missing";
    }
  | { status: 409; code: "coworker_cap_exceeded" } {
  const snapshots = requireSnapshots(ctx);
  const db = ctx.store.executor.db;
  const precheck = ctx.store.transaction(() => {
    const cp = getCheckpointById(db, input.checkpointId);
    if (!cp)
      return { ok: false as const, status: 404 as const, code: "checkpoint_not_found" as const };
    const topic = ctx.store.getTopic(cp.topicId);
    if (!topic)
      return { ok: false as const, status: 404 as const, code: "topic_not_found" as const };
    if (!topic.workspacePath || !existsSync(topic.workspacePath)) {
      return { ok: false as const, status: 404 as const, code: "workspace_not_bound" as const };
    }
    if (ctx.store.countActiveCoworkers(topic.id) >= MAX_ACTIVE_COWORKERS) {
      return { ok: false as const, status: 409 as const, code: "coworker_cap_exceeded" as const };
    }
    const sourceWorker = cp.taskId ? ctx.store.getWorkerSession(cp.taskId) : null;
    const kept = cp.taskId
      ? resolveCheckpointKeptMessageIds(db, topic.workspacePath, cp)
      : { keptIds: new Set<string>(), anchorMessageId: null };
    return {
      ok: true as const,
      cp,
      topic,
      workspacePath: topic.workspacePath,
      sourceWorker,
      kept,
    };
  }, "BEGIN");
  if (!precheck.ok) {
    return precheck.status === 409
      ? { status: 409, code: precheck.code }
      : { status: 404, code: precheck.code };
  }

  const treeRes = readCheckpointTreeManifest(precheck.cp, precheck.workspacePath);
  if (!treeRes.ok) return { status: 404, code: treeRes.code };

  const liveBaseline = snapshotBaselineBlobs(precheck.workspacePath);
  const snapshotId = randomUUID();
  const branchKey = `fork-${precheck.cp.id.slice(0, 8)}-${snapshotId.slice(0, 6)}`;
  const sandboxDir = materializeCowSandbox({
    workspacePath: precheck.workspacePath,
    snapshotId,
    baseManifest: treeRes.treeManifest,
    sandboxRoot: ctx.env.DESK_SANDBOX_ROOT ?? null,
  }).sandboxDir;

  const trimmedPrompt = input.prompt?.trim() || "";
  const hasInitialPrompt = trimmedPrompt.length > 0;

  let committed:
    | { ok: true; data: DeskForkCheckpointResponse; topicId: string }
    | { ok: false; status: 409; code: "coworker_cap_exceeded" };
  try {
    committed = ctx.store.transaction(() => {
      if (ctx.store.countActiveCoworkers(precheck.topic.id) >= MAX_ACTIVE_COWORKERS) {
        return { ok: false as const, status: 409 as const, code: "coworker_cap_exceeded" as const };
      }
      const secretary = ctx.store.ensureSecretarySession();
      const rootSnap = snapshots.ensureRootSnapshot({
        topicId: precheck.topic.id,
        baseManifest: liveBaseline,
      });
      const agentType = resolveForkAgentType(input.agentType, precheck.sourceWorker?.agentType);
      const baseTitle = precheck.sourceWorker?.name ?? precheck.topic.title;
      const forkName = input.name?.trim() || `${baseTitle} · 分叉(${precheck.cp.id.slice(0, 6)})`;
      const createdWorker = ctx.store.createWorkerSession({
        topicId: precheck.topic.id,
        sessionKind: "coworker",
        agentType,
        name: forkName,
        parentThreadId: secretary.id,
        workerState: hasInitialPrompt ? "running" : "idle",
        depth: 1,
        activeSnapshotId: null,
        allowedPacks: precheck.sourceWorker?.allowedPacks ?? null,
      });
      ctx.store.tasks.ensure({
        taskId: createdWorker.id,
        stage: precheck.cp.stage,
        originSessionId: secretary.id,
        originMessageId: precheck.kept.anchorMessageId,
        originText: `分叉自检查点 ${precheck.cp.id.slice(0, 8)}：${precheck.cp.intentSummary}`,
      });
      const snap = snapshots.forkSnapshot({
        id: snapshotId,
        topicId: precheck.topic.id,
        parentSnapshotId: rootSnap.id,
        ownerThreadId: createdWorker.id,
        workflowRunId: null,
        branchKey,
        sandboxMode: "cow_isolated",
        sandboxRelDir: sandboxDir,
        baseManifest: treeRes.treeManifest,
        headManifest: treeRes.treeManifest,
      });
      const boundWorker =
        ctx.store.updateWorkerSnapshotBinding(createdWorker.id, {
          activeSnapshotId: snap.id,
          allowedPacks: precheck.sourceWorker?.allowedPacks ?? null,
        }) ?? createdWorker;

      let clonedMessageCount = 0;
      if (precheck.sourceWorker && precheck.kept.keptIds.size > 0) {
        const cloned = ctx.store.cloneThreadHistorySlice(
          precheck.sourceWorker.id,
          boundWorker.id,
          precheck.kept.keptIds,
        );
        clonedMessageCount = cloned.clonedMessageCount;
        ctx.store.receipts.cloneForRunMap({
          sourceThreadId: precheck.sourceWorker.id,
          targetThreadId: boundWorker.id,
          runIdMap: cloned.runIdMap,
        });
      }

      return {
        ok: true as const,
        topicId: precheck.topic.id,
        data: {
          forkedFromCheckpointId: precheck.cp.id,
          snapshotId: snap.id,
          workerSession: boundWorker,
          clonedMessageCount,
          promptDispatched: hasInitialPrompt,
        },
      };
    });
  } catch (err) {
    teardownSandboxDirsSafe([sandboxDir]);
    throw err;
  }

  if (!committed.ok) {
    teardownSandboxDirsSafe([sandboxDir]);
    return { status: committed.status, code: committed.code };
  }

  ctx.emitUpdate("worker_updated", {
    topicId: committed.topicId,
    threadId: committed.data.workerSession.id,
    workerSessionId: committed.data.workerSession.id,
  });

  if (hasInitialPrompt) {
    const targetWorkerId = committed.data.workerSession.id;
    setImmediate(() =>
      ctx.runGuarded("checkpoint_fork_prompt", () =>
        ctx.spawnDelegatedTurn(targetWorkerId, trimmedPrompt, "human"),
      ),
    );
  }
  return { status: 200, data: committed.data };
}

function promoteForkOp(
  ctx: {
    readonly store: SessionStore;
    readonly memory?: MemoryStore | undefined;
    readonly snapshots?: SnapshotStore | undefined;
    isClosed(): boolean;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  input: PromoteForkInput,
):
  | { status: 200; data: DeskPromoteForkResponse }
  | { status: 403; code: "readonly_sandbox_violation" }
  | {
      status: 404;
      code: "worker_not_found" | "snapshot_not_found" | "workspace_not_bound" | "manifest_missing";
    }
  | {
      status: 409;
      code: "worker_running" | "fork_not_active" | "live_workspace_drift";
    } {
  const checked = ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(input.workerId);
    if (worker?.sessionKind !== "coworker" || worker.dismissedAt !== null) {
      return { ok: false as const, status: 404 as const, code: "worker_not_found" as const };
    }
    if (worker.workerState === "running" || ctx.store.getActiveRunId(worker.id)) {
      return { ok: false as const, status: 409 as const, code: "worker_running" as const };
    }
    if (!worker.activeSnapshotId) {
      return { ok: false as const, status: 409 as const, code: "fork_not_active" as const };
    }
    return { ok: true as const, worker, snapshotId: worker.activeSnapshotId };
  }, "BEGIN");
  if (!checked.ok) {
    return checked.status === 409
      ? { status: 409, code: checked.code }
      : { status: 404, code: checked.code };
  }

  const refreshed = refreshSnapshotStateOp(ctx, checked.snapshotId);
  if (!refreshed.ok) {
    return { status: 404, code: refreshed.code };
  }
  const { snapshot, topic, workspacePath } = refreshed;
  if (snapshot.status === "promoted" || snapshot.status === "dropped") {
    return { status: 409, code: "fork_not_active" };
  }
  const snapshots = requireSnapshots(ctx);
  if (
    ctx.store.transaction(
      () => isSnapshotPromotionReadonlyBlocked(ctx.store, snapshots, snapshot),
      "BEGIN",
    )
  ) {
    return { status: 403, code: "readonly_sandbox_violation" };
  }

  const liveManifest = scanWorkspaceManifest(workspacePath);
  const evalRes = SnapshotMergePolicy.evaluateSinglePromotion({
    baseManifest: snapshot.baseManifest,
    headManifest: snapshot.headManifest,
    readSet: snapshot.readSet,
    liveManifest,
    snapshotId: snapshot.id,
  });

  const strategy: ForkPromoteStrategy = input.strategy ?? "adopt_branch_tree";
  if (!evalRes.conflictFree && strategy === "strict_patch") {
    ctx.store.transaction(() => snapshots.markStatus(snapshot.id, "conflicted"));
    return { status: 409, code: "live_workspace_drift" };
  }

  let backupCheckpoint: Checkpoint | null = null;
  if (!evalRes.conflictFree) {
    const preparedBackup = prepareCheckpointDiffAssets({
      topicId: topic.id,
      workspacePath,
      baselineManifest: snapshot.baseManifest,
      currentManifest: liveManifest,
      taskId: checked.worker.id,
      kind: "rewind_backup",
      intentSummary: `分叉合入前主线自动备份（${checked.worker.name}）`,
      decisionNotes: "合入历史分叉前自动保存当前主线工作区快照，可随时一键回退。",
    });
    backupCheckpoint = ctx.store.transaction(() =>
      insertCheckpoint(ctx.store.executor.db, preparedBackup),
    );
  }

  const targetTree = evalRes.conflictFree ? evalRes.targetManifest : snapshot.headManifest;
  const writeSet = SnapshotMergePolicy.diffManifests(liveManifest, targetTree);
  const summaryNote = input.note?.trim();
  const intentSummary = summaryNote
    ? `合入分叉「${checked.worker.name}」：${summaryNote}`
    : `合入分叉「${checked.worker.name}」至主工作区`;

  const walRes = snapshots.promoteWithWal({
    snapshotIds: [snapshot.id],
    topicId: topic.id,
    workspacePath,
    targetTree,
    currentManifest: liveManifest,
    ...(snapshot.sandboxRelDir ? { sourceSandboxDir: snapshot.sandboxRelDir } : {}),
    checkpoint: {
      taskId: checked.worker.id,
      stage: null,
      kind: "task_complete",
      intentSummary,
      ...(summaryNote ? { decisionNotes: summaryNote } : {}),
    },
  });
  if (!walRes.ok) return { status: 404, code: walRes.code };

  teardownSandboxDirsSafe(walRes.sandboxDirsToCleanup);
  const mem = ctx.memory;
  if (!ctx.isClosed() && mem) {
    mem.reconcileWatermark(topic.id, ctx.store.consolidation);
  }
  const updatedWorker =
    ctx.store.transaction(() => ctx.store.getWorkerSession(checked.worker.id), "BEGIN") ??
    checked.worker;
  ctx.emitUpdate("checkpoint_updated", {
    topicId: topic.id,
    workerSessionId: updatedWorker.id,
  });
  ctx.emitUpdate("worker_updated", {
    topicId: topic.id,
    threadId: updatedWorker.id,
    workerSessionId: updatedWorker.id,
  });

  return {
    status: 200,
    data: {
      workerSession: updatedWorker,
      checkpoint: walRes.checkpoint,
      backupCheckpoint,
      restoredFiles: walRes.restoredFiles,
      promotedMemoryIds: walRes.promotedMemoryIds,
      writeSet,
    },
  };
}

function discardForkOp(
  ctx: Parameters<typeof teardownCoworkerLifecycleOp>[0],
  input: DiscardForkInput,
):
  | { status: 200; data: DeskDiscardForkResponse }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "fork_not_active" } {
  const res = teardownCoworkerLifecycleOp(ctx, {
    workerId: input.workerId,
    reason: "discard_fork",
    requireActiveFork: true,
  });
  if (res.status !== 200) return res;
  return {
    status: 200,
    data: {
      discarded: true,
      workerSession: res.workerSession,
      droppedSnapshotIds: res.droppedSnapshotIds,
      droppedMemories: res.droppedMemories,
    },
  };
}

export function createSessionCheckpointOperations(deps: {
  readonly store: SessionStore;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly env: SessionEnvironment;
  readonly globalMemoryDir?: string | null | undefined;
  readonly liveHandles: ScopedLiveHandles;
  readonly memory?: MemoryStore | undefined;
  readonly getWorkflowController?:
    | (() =>
        | {
            reconcileOrphanWaiting(topicId?: string): {
              readonly reconciledRunIds: readonly string[];
              readonly resolvedAttentionCount: number;
            };
          }
        | null
        | undefined)
    | undefined;
  readonly snapshots?: SnapshotStore | undefined;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  isClosed?(): boolean;
  drainMailbox?(targetThreadId?: string): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ): Promise<void>;
}) {
  const {
    store,
    emitUpdate,
    env,
    globalMemoryDir = null,
    liveHandles,
    memory,
    snapshots,
    skillSessions,
  } = deps;
  const storeCtx = { store };
  const forkCtx = {
    store,
    snapshots,
    env,
    emitUpdate,
    runGuarded: deps.runGuarded,
    spawnDelegatedTurn: deps.spawnDelegatedTurn,
  };
  const promoteCtx = {
    store,
    memory,
    snapshots,
    isClosed: () => deps.isClosed?.() ?? false,
    emitUpdate,
  };
  const discardCtx = {
    store,
    liveHandles,
    skillSessions,
    snapshots,
    emitUpdate,
  };

  return Object.freeze({
    listCheckpoints: (topicId: string) => listCheckpointsOp(storeCtx, topicId),
    explainFile: (topicId: string, relPath: string) => explainFileOp(storeCtx, topicId, relPath),
    rewindCheckpoint: (checkpointId: string, options?: RewindCheckpointOptions) =>
      rewindCheckpointOp(
        {
          store,
          liveHandles,
          emitUpdate,
          snapshots,
          workflowRunner: deps.getWorkflowController?.() ?? undefined,
          memory,
          skillSessions,
          globalMemoryDir,
          ...(deps.isClosed ? { isClosed: deps.isClosed } : {}),
          ...(deps.drainMailbox ? { drainMailbox: deps.drainMailbox } : {}),
        },
        checkpointId,
        options,
      ),
    forkCheckpoint: (input: ForkCheckpointInput) => forkCheckpointOp(forkCtx, input),
    promoteFork: (input: PromoteForkInput) => promoteForkOp(promoteCtx, input),
    discardFork: (input: DiscardForkInput) => discardForkOp(discardCtx, input),
  });
}
