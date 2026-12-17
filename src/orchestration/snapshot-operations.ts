import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { AgentType, CapabilityPackId } from "../contracts/agent-primitives.js";
import type { Topic } from "../contracts/domain.js";
import type { ForkPromoteStrategy } from "../contracts/session-state.js";
import { normalizeWorkspaceRelPath } from "../contracts/workspace-path.js";
import type {
  Checkpoint,
  CheckpointFileChange,
  CowReadonlyMount,
  SnapshotConflictEntry,
  SnapshotConflictReason,
  SnapshotReadSet,
  SnapshotRecord,
  SnapshotSandboxMode,
  SnapshotStatus,
  WorkspaceManifest,
} from "../contracts/workspace-schemas.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import {
  commitPreparedCheckpoint,
  prepareCheckpointDiffAssets,
  snapshotBaselineBlobs,
} from "../state/checkpoints.js";
import type { SessionStore } from "../state/session-store.js";
import type { SnapshotStore } from "../state/snapshot-store.js";
import { resolveVerifiedCowSandboxMounts } from "../state/workspace-cow-sandbox.js";
import { scanWorkspaceManifest } from "../state/workspace-fs.js";
import {
  materializeCowSandbox,
  persistSandboxBlobs,
  pruneEmptyParents,
  teardownSandboxDir,
} from "../state/workspace-stage.js";
import type { DeskRuntimeContext } from "./desk-types.js";

export interface ForkSnapshotInput {
  readonly topicId: string;
  readonly parentSnapshotId?: string | null;
  readonly branchKey?: string;
  readonly sandboxMode?: SnapshotSandboxMode;
  readonly workflowRunId?: string | null;
  readonly ownerThreadId?: string | null;
  readonly createWorker?: {
    readonly name?: string;
    readonly agentType?: AgentType;
    readonly parentThreadId?: string | null;
    readonly depth?: number;
    readonly allowedPacks?: readonly CapabilityPackId[] | null;
  };
  readonly bindWorkerId?: string | null;
  readonly allowedPacks?: readonly CapabilityPackId[] | null;
  readonly depth?: number;
}

export interface PromoteSnapshotInput {
  readonly snapshotId: string;
  readonly intentSummary?: string | undefined;
  readonly decisionNotes?: string | undefined;
  readonly stage?: string | null | undefined;
  readonly strategy?: ForkPromoteStrategy | undefined;
}

export interface MergeSnapshotsInput {
  readonly snapshotIds: readonly string[];
  readonly promoteToWorkspace?: boolean;
  readonly mergedBranchKey?: string;
  readonly intentSummary?: string;
  readonly decisionNotes?: string;
  readonly stage?: string | null;
}

export interface MergeChildSnapshotInput {
  readonly childSnapshotId: string;
}

type SnapshotConflictFailure = {
  readonly ok: false;
  readonly code: "snapshot_conflict";
  readonly reason: SnapshotConflictReason;
  readonly conflictPaths: readonly string[];
  readonly conflicts: readonly SnapshotConflictEntry[];
};

const TERMINAL_STATUSES = new Set<SnapshotStatus>(["promoted", "dropped"]);

function toConflictFailure(evalRes: {
  readonly reason: SnapshotConflictReason;
  readonly conflictingPaths: readonly string[];
  readonly conflicts: readonly SnapshotConflictEntry[];
}): SnapshotConflictFailure {
  return {
    ok: false,
    code: "snapshot_conflict",
    reason: evalRes.reason,
    conflictPaths: evalRes.conflictingPaths,
    conflicts: evalRes.conflicts,
  };
}

export function requireSnapshots(ctx: DeskRuntimeContext): SnapshotStore {
  if (!ctx.snapshots) {
    throw new Error("SnapshotStore is not mounted on DeskRuntimeContext");
  }
  return ctx.snapshots;
}

export function isSnapshotPromotionReadonlyBlocked(
  store: SessionStore,
  snapshots: SnapshotStore,
  snapshot: Pick<SnapshotRecord, "id" | "sandboxMode" | "ownerThreadId">,
): boolean {
  if (snapshot.sandboxMode === "readonly_shared") return true;
  for (const anc of snapshots.listAncestorChain(snapshot.id)) {
    if (anc.id === snapshot.id || anc.parentSnapshotId === null || anc.workflowRunId !== null) {
      continue;
    }
    if (anc.sandboxMode === "readonly_shared") return true;
  }
  const visited = new Set<string>();
  let curId = snapshot.ownerThreadId;
  let step = 0;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const worker = store.getWorkerSession(curId);
    if (!worker) break;
    const isReusedWorkflowSlotOwner = step === 0 && worker.workflowRunId !== null;
    if (
      !isReusedWorkflowSlotOwner &&
      (worker.agentType === "scout" || worker.agentType === "reviewer")
    ) {
      return true;
    }
    if (step > 0 && worker.activeSnapshotId) {
      const parentSnap = snapshots.getById(worker.activeSnapshotId);
      if (parentSnap?.sandboxMode === "readonly_shared") return true;
    }
    curId = worker.parentThreadId;
    step += 1;
  }
  return false;
}

export function resolveSnapshotExecutionDir(
  snapshots: SnapshotStore | undefined,
  snapshot: SnapshotRecord | null,
  workspacePath: string | null,
): {
  executionRootDir: string | null;
  sandboxMode?: SnapshotSandboxMode;
  readonlyMounts?: readonly CowReadonlyMount[];
} {
  if (!snapshot || !snapshots) return { executionRootDir: workspacePath };
  const chain = snapshots.listAncestorChain(snapshot.id);
  const withSandbox = chain.find((node) => Boolean(node.sandboxRelDir));
  if (snapshot.sandboxMode === "cow_isolated" && !withSandbox?.sandboxRelDir) {
    return { executionRootDir: null, sandboxMode: snapshot.sandboxMode };
  }
  const executionRootDir = withSandbox?.sandboxRelDir ?? workspacePath;
  const readonlyMounts = withSandbox?.sandboxRelDir
    ? resolveVerifiedCowSandboxMounts(withSandbox.sandboxRelDir, workspacePath)
    : undefined;
  return {
    executionRootDir,
    sandboxMode: snapshot.sandboxMode,
    ...(readonlyMounts && readonlyMounts.length > 0 ? { readonlyMounts } : {}),
  };
}

export function teardownSandboxDirsSafe(dirs: readonly (string | null | undefined)[]): void {
  const unique = new Set(dirs.filter((d): d is string => Boolean(d)));
  for (const dir of unique) {
    teardownSandboxDir(dir);
  }
}

function mergeReadSetsPreservingFirst(
  existing: Readonly<SnapshotReadSet>,
  incoming: Readonly<SnapshotReadSet>,
): SnapshotReadSet {
  const merged: SnapshotReadSet = { ...existing };
  for (const [relPath, sha] of Object.entries(incoming)) {
    if (!(relPath in merged)) merged[relPath] = sha;
  }
  return merged;
}

function collectSnapshotThreadIds(store: SessionStore, snapshot: SnapshotRecord): string[] {
  const ids = new Set<string>(snapshot.ownerThreadId ? [snapshot.ownerThreadId] : []);
  for (const worker of store.listWorkerSessions(snapshot.topicId, {
    includeSubagents: true,
    includeDismissed: true,
  })) {
    if (worker.activeSnapshotId === snapshot.id) ids.add(worker.id);
  }
  return [...ids];
}

function commitWalPromotionAndNotify(params: {
  ctx: DeskRuntimeContext;
  snapshotIds: readonly string[];
  topic: Topic;
  workspacePath: string;
  targetTree: WorkspaceManifest;
  liveManifest: WorkspaceManifest;
  taskId: string | null;
  stage: string | null | undefined;
  intentSummary: string;
  decisionNotes: string | undefined;
}) {
  const { ctx, topic, workspacePath } = params;
  const walRes = requireSnapshots(ctx).promoteWithWal({
    snapshotIds: params.snapshotIds,
    topicId: topic.id,
    workspacePath,
    targetTree: params.targetTree,
    currentManifest: params.liveManifest,
    checkpoint: {
      taskId: params.taskId,
      stage: params.stage ?? null,
      kind: "task_complete",
      intentSummary: params.intentSummary,
      ...(params.decisionNotes !== undefined ? { decisionNotes: params.decisionNotes } : {}),
    },
  });
  if (!walRes.ok) return walRes;
  teardownSandboxDirsSafe(walRes.sandboxDirsToCleanup);
  ctx.emitUpdate("checkpoint_updated", {
    topicId: topic.id,
    ...(params.taskId ? { workerSessionId: params.taskId } : {}),
  });
  return walRes;
}

function resolveForkBaseline(
  ctx: DeskRuntimeContext,
  topic: Topic,
  workspacePath: string,
  parentSnapshotId?: string | null,
):
  | { ok: true; parent: SnapshotRecord; baseManifest: WorkspaceManifest }
  | { ok: false; code: "snapshot_not_found" } {
  const snapshots = requireSnapshots(ctx);
  if (!parentSnapshotId) {
    const baseManifest = snapshotBaselineBlobs(workspacePath);
    const parent = ctx.store.transaction(() =>
      snapshots.ensureRootSnapshot({ topicId: topic.id, baseManifest }),
    );
    return { ok: true, parent, baseManifest };
  }
  const parent = ctx.store.transaction(() => snapshots.getById(parentSnapshotId), "BEGIN");
  if (!parent || parent.topicId !== topic.id) {
    return { ok: false, code: "snapshot_not_found" };
  }
  const hasSandbox =
    parent.sandboxMode === "cow_isolated" &&
    Boolean(parent.sandboxRelDir) &&
    existsSync(parent.sandboxRelDir as string);
  if (hasSandbox) {
    const sandboxDir = parent.sandboxRelDir as string;
    const baseManifest = scanWorkspaceManifest(sandboxDir);
    persistSandboxBlobs(workspacePath, sandboxDir, baseManifest);
    return { ok: true, parent, baseManifest };
  }
  const parentExec = ctx.store.transaction(
    () => resolveSnapshotExecutionDir(snapshots, parent, workspacePath),
    "BEGIN",
  );
  const blobSourceDir =
    parentExec.executionRootDir && existsSync(parentExec.executionRootDir)
      ? parentExec.executionRootDir
      : workspacePath;
  persistSandboxBlobs(workspacePath, blobSourceDir, parent.headManifest);
  return { ok: true, parent, baseManifest: parent.headManifest };
}

function validateForkWorkerSetup(
  ctx: DeskRuntimeContext,
  topic: Topic,
  parent: SnapshotRecord,
  input: ForkSnapshotInput,
):
  | {
      ok: true;
      parentThreadId: string;
      childDepth: number;
      allowedPacks: readonly CapabilityPackId[] | null;
    }
  | {
      ok: false;
      code:
        | "worker_not_found"
        | "cross_topic_denied"
        | "depth_limit_exceeded"
        | "capability_pack_escalation";
      reason?: string;
    } {
  const parentThreadId = input.createWorker?.parentThreadId ?? parent.ownerThreadId ?? "secretary";
  const parentWorker = ctx.store.transaction(
    () => ctx.store.getWorkerSession(parentThreadId),
    "BEGIN",
  );
  if (input.bindWorkerId) {
    const target = ctx.store.transaction(
      () => ctx.store.getWorkerSession(input.bindWorkerId as string),
      "BEGIN",
    );
    if (!target) return { ok: false, code: "worker_not_found" };
    if (target.topicId !== topic.id) return { ok: false, code: "cross_topic_denied" };
  }
  const parentDepth = parentWorker?.depth ?? 0;
  const parentPacks = parentWorker?.allowedPacks ?? topic.capabilityPackIds;
  const childDepth = input.createWorker?.depth ?? input.depth ?? parentDepth + 1;
  const requestedPacks = input.createWorker?.allowedPacks ?? input.allowedPacks;
  const needsValidation =
    Boolean(input.createWorker) || input.depth !== undefined || input.allowedPacks !== undefined;
  if (!needsValidation) {
    return {
      ok: true,
      parentThreadId,
      childDepth,
      allowedPacks: parentWorker?.allowedPacks ?? null,
    };
  }
  const check = SnapshotMergePolicy.validateChildCapabilities({
    parentDepth,
    childDepth,
    parentPacks,
    ...(requestedPacks !== undefined ? { requestedPacks } : {}),
  });
  if (!check.ok) return { ok: false, code: check.code, reason: check.reason };
  const effectivePacks =
    requestedPacks !== undefined ? check.allowedPacks : (parentWorker?.allowedPacks ?? null);
  return { ok: true, parentThreadId, childDepth, allowedPacks: effectivePacks };
}

export function forkSnapshotOp(ctx: DeskRuntimeContext, input: ForkSnapshotInput) {
  const topic = ctx.store.transaction(() => ctx.store.getTopic(input.topicId), "BEGIN");
  if (!topic) return { ok: false as const, code: "topic_not_found" as const };
  if (!topic.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };

  const baseline = resolveForkBaseline(ctx, topic, topic.workspacePath, input.parentSnapshotId);
  if (!baseline.ok) return baseline;

  const setup = validateForkWorkerSetup(ctx, topic, baseline.parent, input);
  if (!setup.ok) return setup;

  const snapshotId = randomUUID();
  const sandboxMode: SnapshotSandboxMode = input.sandboxMode ?? "cow_isolated";
  const branchKey = input.branchKey?.trim() || `branch-${snapshotId.slice(0, 8)}`;
  const sandboxDir =
    sandboxMode === "cow_isolated"
      ? materializeCowSandbox({
          workspacePath: topic.workspacePath,
          snapshotId,
          baseManifest: baseline.baseManifest,
          env: ctx.env,
        }).sandboxDir
      : null;

  try {
    const committed = ctx.store.transaction(() => {
      let workerThreadId: string | undefined = input.bindWorkerId ?? undefined;
      if (input.createWorker) {
        const isSubagent = setup.childDepth >= 2 || Boolean(input.workflowRunId);
        const worker = ctx.store.createWorkerSession({
          topicId: topic.id,
          sessionKind: isSubagent ? "subagent" : "coworker",
          ...(input.createWorker.agentType ? { agentType: input.createWorker.agentType } : {}),
          workflowRunId: isSubagent ? (input.workflowRunId ?? null) : null,
          name: input.createWorker.name?.trim() || `${topic.title}-${branchKey}`,
          parentThreadId: setup.parentThreadId,
          workerState: "idle",
          depth: setup.childDepth,
          activeSnapshotId: null,
          allowedPacks: setup.allowedPacks,
        });
        ctx.store.tasks.ensure({
          taskId: worker.id,
          stage: null,
          originSessionId: setup.parentThreadId,
          originMessageId: null,
          originText: branchKey,
        });
        workerThreadId = worker.id;
      }
      const snapshots = requireSnapshots(ctx);
      const snapshot = snapshots.forkSnapshot({
        id: snapshotId,
        topicId: topic.id,
        parentSnapshotId: baseline.parent.id,
        ownerThreadId: workerThreadId ?? input.ownerThreadId ?? null,
        workflowRunId: input.workflowRunId ?? null,
        branchKey,
        sandboxMode,
        sandboxRelDir: sandboxDir,
        baseManifest: baseline.baseManifest,
        headManifest: baseline.baseManifest,
      });
      if (workerThreadId) {
        ctx.store.updateWorkerSnapshotBinding(workerThreadId, {
          activeSnapshotId: snapshot.id,
          allowedPacks: setup.allowedPacks,
        });
      }
      const execDir = resolveSnapshotExecutionDir(
        snapshots,
        snapshot,
        topic.workspacePath,
      ).executionRootDir;
      return { snapshot, workerThreadId, executionRootDir: execDir };
    });
    return {
      ok: true as const,
      snapshot: committed.snapshot,
      sandboxDir,
      executionRootDir: committed.executionRootDir,
      ...(committed.workerThreadId ? { workerThreadId: committed.workerThreadId } : {}),
    };
  } catch (err) {
    teardownSandboxDirsSafe([sandboxDir]);
    throw err;
  }
}

export function refreshSnapshotStateOp(ctx: DeskRuntimeContext, snapshotId: string) {
  const snapshots = requireSnapshots(ctx);
  const loaded = ctx.store.transaction(() => {
    const snapshot = snapshots.getById(snapshotId);
    if (!snapshot) return { ok: false as const, code: "snapshot_not_found" as const };
    const topic = ctx.store.getTopic(snapshot.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    const threadIds = collectSnapshotThreadIds(ctx.store, snapshot);
    const execInfo = resolveSnapshotExecutionDir(snapshots, snapshot, topic.workspacePath);
    const extractedReadSet = ctx.store.receipts.extractReadSetForThreads({
      workspacePath: topic.workspacePath,
      threadIds,
      baseManifest: snapshot.baseManifest,
    });
    return {
      ok: true as const,
      snapshot,
      topic,
      workspacePath: topic.workspacePath,
      scanRoot: execInfo.executionRootDir,
      extractedReadSet,
    };
  }, "BEGIN");
  if (!loaded.ok) return loaded;
  if (TERMINAL_STATUSES.has(loaded.snapshot.status)) {
    return {
      ok: true as const,
      snapshot: loaded.snapshot,
      topic: loaded.topic,
      workspacePath: loaded.workspacePath,
    };
  }

  const canScan =
    loaded.snapshot.sandboxMode === "cow_isolated" &&
    Boolean(loaded.scanRoot) &&
    existsSync(loaded.scanRoot as string);
  const headManifest = canScan
    ? scanWorkspaceManifest(loaded.scanRoot as string)
    : loaded.snapshot.headManifest;
  if (canScan) {
    persistSandboxBlobs(loaded.workspacePath, loaded.scanRoot as string, headManifest);
  }
  const writeSet = SnapshotMergePolicy.diffManifests(loaded.snapshot.baseManifest, headManifest);
  const readSet = mergeReadSetsPreservingFirst(loaded.snapshot.readSet, loaded.extractedReadSet);

  const updated = ctx.store.transaction(() =>
    snapshots.updateHeadAndSets(loaded.snapshot.id, {
      headManifest,
      readSet,
      writeSet,
    }),
  );
  if (!updated) return { ok: false as const, code: "snapshot_not_found" as const };
  return {
    ok: true as const,
    snapshot: updated,
    topic: loaded.topic,
    workspacePath: loaded.workspacePath,
  };
}

function resolvePromotionLineageBaseline(
  snapshots: SnapshotStore,
  snapshot: SnapshotRecord,
): {
  readonly originBaseManifest: WorkspaceManifest;
  readonly cumulativeReadSet: SnapshotReadSet;
} {
  const { origin, unpromotedChain } = snapshots.resolveLineageOrigin(snapshot.id);
  const originBaseManifest = origin?.baseManifest ?? snapshot.baseManifest;
  let cumulativeReadSet: SnapshotReadSet = {};
  for (const node of unpromotedChain) {
    cumulativeReadSet = mergeReadSetsPreservingFirst(cumulativeReadSet, node.readSet);
  }
  return { originBaseManifest, cumulativeReadSet };
}

export function promoteSnapshotOp(ctx: DeskRuntimeContext, input: PromoteSnapshotInput) {
  const snapshots = requireSnapshots(ctx);
  const preSnap = ctx.store.transaction(() => snapshots.getById(input.snapshotId), "BEGIN");
  if (!preSnap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (TERMINAL_STATUSES.has(preSnap.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  const refreshed = refreshSnapshotStateOp(ctx, input.snapshotId);
  if (!refreshed.ok) return refreshed;
  const { snapshot, topic, workspacePath } = refreshed;
  if (TERMINAL_STATUSES.has(snapshot.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  if (
    ctx.store.transaction(
      () => isSnapshotPromotionReadonlyBlocked(ctx.store, snapshots, snapshot),
      "BEGIN",
    )
  ) {
    return { ok: false as const, code: "readonly_sandbox_violation" as const };
  }

  const { originBaseManifest, cumulativeReadSet } = ctx.store.transaction(
    () => resolvePromotionLineageBaseline(snapshots, snapshot),
    "BEGIN",
  );
  const liveManifest = scanWorkspaceManifest(workspacePath);
  const evalRes = SnapshotMergePolicy.evaluateSinglePromotion({
    baseManifest: originBaseManifest,
    headManifest: snapshot.headManifest,
    readSet: cumulativeReadSet,
    liveManifest,
    snapshotId: snapshot.id,
  });
  const strategy: ForkPromoteStrategy = input.strategy ?? "strict_patch";
  if (!evalRes.conflictFree && strategy === "strict_patch") {
    ctx.store.transaction(() => snapshots.markStatus(snapshot.id, "conflicted"));
    return toConflictFailure(evalRes);
  }

  let targetTree: WorkspaceManifest;
  let writeSet: readonly CheckpointFileChange[];
  let backupCheckpoint: Checkpoint | null = null;
  if (evalRes.conflictFree) {
    targetTree = evalRes.targetManifest;
    writeSet = evalRes.writeSet;
  } else {
    const overlay = SnapshotMergePolicy.applyBranchOverlayToManifest({
      baseManifest: originBaseManifest,
      headManifest: snapshot.headManifest,
      liveManifest,
    });
    targetTree = overlay.targetManifest;
    writeSet = overlay.effectiveWriteSet;
    if (overlay.overwrittenDriftPaths.length > 0) {
      const preparedBackup = prepareCheckpointDiffAssets({
        topicId: topic.id,
        workspacePath,
        baselineManifest: originBaseManifest,
        currentManifest: liveManifest,
        taskId: snapshot.ownerThreadId,
        kind: "rewind_backup",
        intentSummary: `候选分支「${snapshot.branchKey}」合入前主线自动备份`,
        decisionNotes: `合入候选分支前自动备份主工作区并发修改（涉及：${overlay.overwrittenDriftPaths.slice(0, 6).join(", ")}）`,
      });
      backupCheckpoint = ctx.store.transaction(() =>
        commitPreparedCheckpoint(ctx.store.executor.db, preparedBackup),
      );
    }
  }

  const walRes = commitWalPromotionAndNotify({
    ctx,
    snapshotIds: [snapshot.id],
    topic,
    workspacePath,
    targetTree,
    liveManifest,
    taskId: snapshot.ownerThreadId,
    stage: input.stage,
    intentSummary: input.intentSummary ?? `晋升快照分支 ${snapshot.branchKey}`,
    decisionNotes: input.decisionNotes,
  });
  if (!walRes.ok) return walRes;
  return {
    ok: true as const,
    checkpoint: walRes.checkpoint,
    backupCheckpoint,
    restoredFiles: walRes.restoredFiles,
    promotedMemoryIds: walRes.promotedMemoryIds,
    supersededMemoryIds: walRes.supersededMemoryIds,
    writeSet,
  };
}

function materializeMergedSnapshot(params: {
  ctx: DeskRuntimeContext;
  topic: Topic;
  workspacePath: string;
  baseManifest: WorkspaceManifest;
  mergedManifest: WorkspaceManifest;
  mergedReadSet: SnapshotReadSet;
  mergedWriteSet: readonly CheckpointFileChange[];
  branches: readonly SnapshotRecord[];
  mergedBranchKey: string;
}): { snapshot: SnapshotRecord; sandboxDir: string } {
  const { ctx, topic, workspacePath, branches } = params;
  for (const branch of branches) {
    if (branch.sandboxRelDir && existsSync(branch.sandboxRelDir)) {
      persistSandboxBlobs(workspacePath, branch.sandboxRelDir, params.mergedManifest);
    }
  }
  const mergedId = randomUUID();
  const mat = materializeCowSandbox({
    workspacePath,
    snapshotId: mergedId,
    baseManifest: params.mergedManifest,
    env: ctx.env,
  });
  const oldSandboxDirs: string[] = [];
  try {
    const snapshots = requireSnapshots(ctx);
    const mergedSnapshot = ctx.store.transaction(() => {
      const created = snapshots.forkSnapshot({
        id: mergedId,
        topicId: topic.id,
        parentSnapshotId: branches[0]?.parentSnapshotId ?? null,
        branchKey: params.mergedBranchKey,
        sandboxMode: "cow_isolated",
        sandboxRelDir: mat.sandboxDir,
        baseManifest: params.baseManifest,
        headManifest: params.mergedManifest,
      });
      const updated =
        snapshots.updateHeadAndSets(created.id, {
          headManifest: params.mergedManifest,
          readSet: params.mergedReadSet,
          writeSet: params.mergedWriteSet,
        }) ?? created;
      for (const branch of branches) {
        if (branch.sandboxRelDir) oldSandboxDirs.push(branch.sandboxRelDir);
        snapshots.markStatus(branch.id, "dropped", { clearSandboxRelDir: true });
      }
      snapshots.clearSnapshotBindings(branches.map((b) => b.id));
      return updated;
    });
    teardownSandboxDirsSafe(oldSandboxDirs);
    return { snapshot: mergedSnapshot, sandboxDir: mat.sandboxDir };
  } catch (err) {
    teardownSandboxDirsSafe([mat.sandboxDir]);
    throw err;
  }
}

export function mergeSnapshotsOp(ctx: DeskRuntimeContext, input: MergeSnapshotsInput) {
  const uniqueIds = [...new Set(input.snapshotIds)];
  if (uniqueIds.length === 0) return { ok: false as const, code: "invalid_request" as const };

  const refreshedList: Array<{ snapshot: SnapshotRecord; topic: Topic; workspacePath: string }> =
    [];
  for (const sid of uniqueIds) {
    const res = refreshSnapshotStateOp(ctx, sid);
    if (!res.ok) return res;
    if (TERMINAL_STATUSES.has(res.snapshot.status)) {
      return { ok: false as const, code: "invalid_snapshot_status" as const };
    }
    refreshedList.push(res);
  }
  const first = refreshedList[0] as {
    snapshot: SnapshotRecord;
    topic: Topic;
    workspacePath: string;
  };
  if (refreshedList.some((item) => item.topic.id !== first.topic.id)) {
    return { ok: false as const, code: "cross_topic_denied" as const };
  }

  const liveManifest = scanWorkspaceManifest(first.workspacePath);
  const mergeEval = SnapshotMergePolicy.evaluateDisjointMerge({
    liveManifest,
    allowReadWriteOverlap: input.promoteToWorkspace === false,
    branches: refreshedList.map(({ snapshot }) => ({
      snapshotId: snapshot.id,
      baseManifest: snapshot.baseManifest,
      headManifest: snapshot.headManifest,
      readSet: snapshot.readSet,
      writeSet: snapshot.writeSet,
    })),
  });
  if (!mergeEval.conflictFree) return toConflictFailure(mergeEval);

  if (input.promoteToWorkspace === false) {
    const mat = materializeMergedSnapshot({
      ctx,
      topic: first.topic,
      workspacePath: first.workspacePath,
      baseManifest: liveManifest,
      mergedManifest: mergeEval.mergedManifest,
      mergedReadSet: mergeEval.mergedReadSet,
      mergedWriteSet: mergeEval.mergedWriteSet,
      branches: refreshedList.map((r) => r.snapshot),
      mergedBranchKey: input.mergedBranchKey?.trim() || "merged",
    });
    return {
      ok: true as const,
      promoted: false as const,
      snapshot: mat.snapshot,
      sandboxDir: mat.sandboxDir,
      mergedWriteSet: mergeEval.mergedWriteSet,
    };
  }

  const snapshots = requireSnapshots(ctx);
  if (
    ctx.store.transaction(
      () =>
        refreshedList.some((r) =>
          isSnapshotPromotionReadonlyBlocked(ctx.store, snapshots, r.snapshot),
        ),
      "BEGIN",
    )
  ) {
    return { ok: false as const, code: "readonly_sandbox_violation" as const };
  }

  const branchKeys = refreshedList.map((r) => r.snapshot.branchKey).join(", ");
  const walRes = commitWalPromotionAndNotify({
    ctx,
    snapshotIds: uniqueIds,
    topic: first.topic,
    workspacePath: first.workspacePath,
    targetTree: mergeEval.mergedManifest,
    liveManifest,
    taskId: first.snapshot.ownerThreadId,
    stage: input.stage,
    intentSummary: input.intentSummary ?? `合并晋升 ${refreshedList.length} 个分支 (${branchKeys})`,
    decisionNotes: input.decisionNotes,
  });
  if (!walRes.ok) return walRes;
  return {
    ok: true as const,
    promoted: true as const,
    checkpoint: walRes.checkpoint,
    restoredFiles: walRes.restoredFiles,
    promotedMemoryIds: walRes.promotedMemoryIds,
    supersededMemoryIds: walRes.supersededMemoryIds,
    mergedWriteSet: mergeEval.mergedWriteSet,
  };
}

function applyWriteSetToSandboxDir(
  childSandboxDir: string,
  parentSandboxDir: string,
  writeSet: readonly CheckpointFileChange[],
): void {
  for (const change of writeSet) {
    const norm = normalizeWorkspaceRelPath(change.path);
    if (!norm.ok) continue;
    const dstAbs = path.join(parentSandboxDir, ...norm.relPath.split("/"));
    if (change.change === "deleted") {
      rmSync(dstAbs, { force: true });
      pruneEmptyParents(path.dirname(dstAbs), parentSandboxDir);
      continue;
    }
    const srcAbs = path.join(childSandboxDir, ...norm.relPath.split("/"));
    if (!existsSync(srcAbs)) continue;
    mkdirSync(path.dirname(dstAbs), { recursive: true });
    copyFileSync(srcAbs, dstAbs);
  }
}

export function mergeChildSnapshotOp(ctx: DeskRuntimeContext, input: MergeChildSnapshotInput) {
  const childRef = refreshSnapshotStateOp(ctx, input.childSnapshotId);
  if (!childRef.ok) return childRef;
  const child = childRef.snapshot;
  if (TERMINAL_STATUSES.has(child.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  if (!child.parentSnapshotId) return { ok: false as const, code: "no_parent_snapshot" as const };

  const parentRef = refreshSnapshotStateOp(ctx, child.parentSnapshotId);
  if (!parentRef.ok) return parentRef;
  const parent = parentRef.snapshot;
  const parentDir = parent.sandboxMode === "cow_isolated" ? parent.sandboxRelDir : null;
  if (!parentDir || !existsSync(parentDir)) {
    return { ok: false as const, code: "parent_not_isolated" as const };
  }

  const evalRes = SnapshotMergePolicy.evaluateSinglePromotion({
    baseManifest: child.baseManifest,
    headManifest: child.headManifest,
    readSet: child.readSet,
    liveManifest: parent.headManifest,
    snapshotId: child.id,
  });
  const snapshots = requireSnapshots(ctx);
  if (!evalRes.conflictFree) {
    ctx.store.transaction(() => snapshots.markStatus(child.id, "conflicted"));
    return toConflictFailure(evalRes);
  }

  if (child.sandboxRelDir && existsSync(child.sandboxRelDir)) {
    persistSandboxBlobs(childRef.workspacePath, child.sandboxRelDir, child.headManifest);
    applyWriteSetToSandboxDir(child.sandboxRelDir, parentDir, evalRes.writeSet);
  }

  const newParentHead = scanWorkspaceManifest(parentDir);
  const newParentWriteSet = SnapshotMergePolicy.diffManifests(parent.baseManifest, newParentHead);
  const mergedParentReadSet = mergeReadSetsPreservingFirst(parent.readSet, child.readSet);

  const committed = ctx.store.transaction(() => {
    const updatedParent = snapshots.updateHeadAndSets(parent.id, {
      headManifest: newParentHead,
      readSet: mergedParentReadSet,
      writeSet: newParentWriteSet,
    });
    snapshots.markStatus(child.id, "promoted", { clearSandboxRelDir: true });
    snapshots.clearSnapshotBindings([child.id]);
    return { updatedParent: updatedParent ?? parent, reparentedMemories: 0 };
  });

  teardownSandboxDirsSafe([child.sandboxRelDir]);
  return {
    ok: true as const,
    parentSnapshot: committed.updatedParent,
    mergedWriteSet: evalRes.writeSet,
    reparentedMemories: committed.reparentedMemories,
  };
}

export function dropSnapshotSubtreeOp(ctx: DeskRuntimeContext, snapshotId: string) {
  const snapshots = requireSnapshots(ctx);
  const existing = ctx.store.transaction(() => snapshots.getById(snapshotId), "BEGIN");
  if (!existing) return { ok: false as const, code: "snapshot_not_found" as const };
  const dropped = snapshots.dropSubtreeInTx(snapshotId);
  teardownSandboxDirsSafe(dropped.sandboxDirs);
  return {
    ok: true as const,
    droppedIds: dropped.droppedIds,
    droppedMemories: dropped.droppedMemories,
    cleanedSandboxCount: dropped.sandboxDirs.length,
  };
}

export function listSnapshotsOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  filter?: { status?: SnapshotStatus; workflowRunId?: string; limit?: number },
): { ok: true; snapshots: SnapshotRecord[] } | { ok: false; code: "topic_not_found" } {
  const topic = ctx.store.transaction(() => ctx.store.getTopic(topicId), "BEGIN");
  if (!topic) return { ok: false, code: "topic_not_found" };
  const snapshots = ctx.snapshots
    ? ctx.store.transaction(() => ctx.snapshots?.listByTopic(topicId, filter) ?? [], "BEGIN")
    : [];
  return { ok: true, snapshots };
}

export function getSnapshotFileDiffOp(
  ctx: DeskRuntimeContext,
  input: {
    topicId: string;
    snapshotId: string;
    path: string;
    against?: "base" | "live" | undefined;
  },
) {
  return ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(input.topicId);
    if (!topic) {
      return { ok: false as const, status: 404 as const, code: "topic_not_found" as const };
    }
    if (!ctx.snapshots) {
      return { ok: false as const, status: 404 as const, code: "snapshot_not_found" as const };
    }
    return ctx.snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: topic.workspacePath,
      snapshotId: input.snapshotId,
      relPath: input.path,
      ...(input.against ? { against: input.against } : {}),
    });
  }, "BEGIN");
}
