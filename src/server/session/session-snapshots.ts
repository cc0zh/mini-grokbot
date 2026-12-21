import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  AgentType,
  CapabilityPackId,
  SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type { Topic, WorkerReceipt } from "../../shared/session-protocol.js";
import type { WorkflowVerifyGatePredicate } from "../../shared/workflow-protocol.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type {
  Checkpoint,
  CheckpointFileChange,
  ForkPromoteStrategy,
  SnapshotStatus,
} from "../../shared/workspace-protocol.js";
import { isReadOnlyAgentType } from "../infra/agent-catalog.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { DEFAULT_TREE_HASH_EXEC_TOOL_ID } from "../infra/exec-argv.js";
import type {
  CowReadonlyMount,
  SnapshotReadSet,
  WorkspaceManifest,
} from "../infra/workspace-manifest.js";
import { runProjectScript } from "../tools/project-exec.js";
import {
  insertCheckpoint,
  prepareCheckpointDiffAssets,
  snapshotBaselineBlobs,
} from "../workspace/checkpoints.js";
import {
  evaluateVerifyGate,
  persistSandboxBlobs,
  type SnapshotConflictEntry,
  type SnapshotConflictReason,
  SnapshotMergePolicy,
  type SnapshotRecord,
  type SnapshotStore,
} from "../workspace/snapshots.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  materializeCowSandbox,
  pruneEmptyParents,
  resolveVerifiedCowSandboxMounts,
  scanWorkspaceManifest,
  teardownSandboxDirsSafe,
} from "../workspace/workspace-fs.js";
import { getReceiptById } from "./session-receipts.js";
import type { SessionStore } from "./session-store.js";
import type { SessionEnvironment } from "./session-types.js";

type ForkSnapshotInput = {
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
};

type PromoteSnapshotInput = {
  readonly snapshotId: string;
  readonly intentSummary?: string | undefined;
  readonly decisionNotes?: string | undefined;
  readonly stage?: string | null | undefined;
  readonly strategy?: ForkPromoteStrategy | undefined;
};

type MergeSnapshotsInput = {
  readonly snapshotIds: readonly string[];
  readonly promoteToWorkspace?: boolean;
  readonly mergedBranchKey?: string;
  readonly intentSummary?: string;
  readonly decisionNotes?: string;
  readonly stage?: string | null;
};

type MergeChildSnapshotInput = {
  readonly childSnapshotId: string;
};

type SnapshotConflictFailure = {
  readonly ok: false;
  readonly code: "snapshot_conflict";
  readonly reason: SnapshotConflictReason;
  readonly conflictPaths: readonly string[];
  readonly conflicts: readonly SnapshotConflictEntry[];
};

const TERMINAL_SNAPSHOT_STATUSES = new Set<SnapshotStatus>(["promoted", "dropped"]);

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

type SnapshotContext = {
  readonly store: SessionStore;
  readonly snapshots?: SnapshotStore | undefined;
};

export function requireSnapshots(ctx: {
  readonly snapshots?: SnapshotStore | undefined;
}): SnapshotStore {
  if (!ctx.snapshots) {
    throw new Error("SnapshotStore is not mounted");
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
    if (!isReusedWorkflowSlotOwner && isReadOnlyAgentType(worker.agentType)) {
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
  return snapshots.resolveExecutionDir(snapshot, workspacePath);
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
  ctx: {
    readonly snapshots?: SnapshotStore | undefined;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  };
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
  ctx: SnapshotContext,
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
  ctx: { readonly store: SessionStore },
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

export function forkSnapshotOp(
  ctx: SnapshotContext & { readonly env: SessionEnvironment },
  input: ForkSnapshotInput,
) {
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
          sandboxRoot: ctx.env.DESK_SANDBOX_ROOT ?? null,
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

export function refreshSnapshotStateOp(ctx: SnapshotContext, snapshotId: string) {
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
  if (TERMINAL_SNAPSHOT_STATUSES.has(loaded.snapshot.status)) {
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

export function promoteSnapshotOp(
  ctx: SnapshotContext & { readonly emitUpdate: DeskEventBus["emitUpdate"] },
  input: PromoteSnapshotInput,
) {
  const snapshots = requireSnapshots(ctx);
  const preSnap = ctx.store.transaction(() => snapshots.getById(input.snapshotId), "BEGIN");
  if (!preSnap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (TERMINAL_SNAPSHOT_STATUSES.has(preSnap.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  const refreshed = refreshSnapshotStateOp(ctx, input.snapshotId);
  if (!refreshed.ok) return refreshed;
  const { snapshot, topic, workspacePath } = refreshed;
  if (TERMINAL_SNAPSHOT_STATUSES.has(snapshot.status)) {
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
        insertCheckpoint(ctx.store.executor.db, preparedBackup),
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
  ctx: SnapshotContext & { readonly env: SessionEnvironment };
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
    sandboxRoot: ctx.env.DESK_SANDBOX_ROOT ?? null,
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

export function mergeSnapshotsOp(
  ctx: SnapshotContext & {
    readonly env: SessionEnvironment;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  input: MergeSnapshotsInput,
) {
  const uniqueIds = [...new Set(input.snapshotIds)];
  if (uniqueIds.length === 0) return { ok: false as const, code: "invalid_request" as const };

  const refreshedList: Array<{ snapshot: SnapshotRecord; topic: Topic; workspacePath: string }> =
    [];
  for (const sid of uniqueIds) {
    const res = refreshSnapshotStateOp(ctx, sid);
    if (!res.ok) return res;
    if (TERMINAL_SNAPSHOT_STATUSES.has(res.snapshot.status)) {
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

export function mergeChildSnapshotOp(ctx: SnapshotContext, input: MergeChildSnapshotInput) {
  const childRef = refreshSnapshotStateOp(ctx, input.childSnapshotId);
  if (!childRef.ok) return childRef;
  const child = childRef.snapshot;
  if (TERMINAL_SNAPSHOT_STATUSES.has(child.status)) {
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

export function dropSnapshotSubtreeOp(ctx: SnapshotContext, snapshotId: string) {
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

export function getSnapshotFileDiffOp(
  ctx: SnapshotContext,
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
    const snap = ctx.snapshots.getById(input.snapshotId);
    const verifyReceipt = snap?.verifyReceiptId
      ? getReceiptById(ctx.store.executor.db, snap.verifyReceiptId)
      : null;
    return ctx.snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: topic.workspacePath,
      snapshotId: input.snapshotId,
      relPath: input.path,
      ...(input.against ? { against: input.against } : {}),
      verifyReceipt,
    });
  }, "BEGIN");
}

const MAX_VERIFY_STREAM_CHARS = 8_000;

function clampVerifyStreamLog(raw: string | undefined): string {
  if (!raw) return "";
  return raw.length <= MAX_VERIFY_STREAM_CHARS
    ? raw
    : `${raw.slice(0, 3_600)}\n…(truncated)…\n${raw.slice(-4_000)}`;
}

function extractStreamsFromReceiptOutput(
  ctx: { readonly store: SessionStore },
  threadId: string,
  workspacePath: string,
  receiptId: string | null,
): { stdout: string; stderr: string } {
  if (!receiptId) return { stdout: "", stderr: "" };
  const hit = ctx.store.transaction(
    () =>
      ctx.store.receipts
        .listTurnReceipts({ threadId, workspacePath, limit: 60 })
        .find((r) => r.receiptId === receiptId) ?? null,
    "BEGIN",
  );
  if (!hit?.outputPreview) return { stdout: "", stderr: "" };
  try {
    const parsed = JSON.parse(hit.outputPreview) as {
      stdout?: unknown;
      stderr?: unknown;
    };
    return {
      stdout: clampVerifyStreamLog(typeof parsed.stdout === "string" ? parsed.stdout : ""),
      stderr: clampVerifyStreamLog(typeof parsed.stderr === "string" ? parsed.stderr : ""),
    };
  } catch {
    return { stdout: clampVerifyStreamLog(hit.outputPreview), stderr: "" };
  }
}

type VerifyGateScriptOutcome = {
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly receiptId: string | null;
  readonly failureReason?: string;
};

type VerifyGateHostContext = {
  readonly store: SessionStore;
  readonly snapshots?: SnapshotStore | undefined;
  readonly env?: SessionEnvironment | NodeJS.ProcessEnv | undefined;
};

const CANCELLED_VERIFY_GATE: VerifyGateScriptOutcome = {
  passed: false,
  exitCode: null,
  stdout: "",
  stderr: "VerifyGate aborted.",
  receiptId: null,
  failureReason: "VerifyGate aborted.",
};

async function executeVerifyGateScript(params: {
  readonly ctx: VerifyGateHostContext;
  readonly workspacePath: string;
  readonly execRoot: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly callIdPrefix?: string;
}): Promise<VerifyGateScriptOutcome> {
  const { ctx, workspacePath, execRoot, threadId, runId, command, args } = params;
  if (params.signal?.aborted) return CANCELLED_VERIFY_GATE;
  const readonlyMounts = resolveVerifiedCowSandboxMounts(execRoot, workspacePath);
  const baseRes = await runProjectScript({
    rootDir: execRoot,
    ...(readonlyMounts.length > 0 ? { readonlyMounts } : {}),
    command,
    args: [...args],
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    ...(ctx.env ? { env: ctx.env as NodeJS.ProcessEnv } : {}),
  });
  const rawRes =
    isBoundWorkspaceDir(execRoot) && baseRes.code !== "workspace_not_bound"
      ? {
          ...baseRes,
          postExecTreeSha256: computeManifestTreeSha256(scanWorkspaceManifest(execRoot)),
        }
      : baseRes;
  if (params.signal?.aborted) return CANCELLED_VERIFY_GATE;
  const passed = Boolean(rawRes.ok) && rawRes.exitCode === 0;
  const stdout = clampVerifyStreamLog(rawRes.stdout);
  const stderr = clampVerifyStreamLog(rawRes.stderr);
  const exitCode = rawRes.exitCode ?? null;

  let receiptId: string | null = null;
  if (runId) {
    const prefix = params.callIdPrefix ?? "vgate";
    const recorded = ctx.store.transaction(() => {
      const nextSeq =
        ctx.store.receipts
          .listReplayReceipts(threadId)
          .filter((r) => r.runId === runId)
          .reduce((max, r) => Math.max(max, r.seq), 0) + 1;
      return ctx.store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath,
        executionRootDir: execRoot,
        executions: [
          {
            seq: nextSeq,
            toolCallId: `${prefix}_${randomUUID().slice(0, 8)}`,
            toolName: DEFAULT_TREE_HASH_EXEC_TOOL_ID,
            args: { command, args: [...args] },
            ok: passed,
            durationMs: Number(rawRes.durationMs ?? 0),
            rawOutput: JSON.stringify(rawRes),
            ...(rawRes.postExecTreeSha256 ? { postExecTreeSha256: rawRes.postExecTreeSha256 } : {}),
          },
        ],
      });
    });
    receiptId = recorded[0]?.receiptId ?? null;
  }

  if (passed) {
    return { passed: true, exitCode, stdout, stderr, receiptId };
  }
  const tail = [rawRes.stderr, rawRes.stdout].filter(Boolean).join("\n").trim().slice(-600);
  return {
    passed: false,
    exitCode,
    stdout,
    stderr,
    receiptId,
    failureReason: `exitCode=${String(exitCode ?? "null")}${tail ? `: ${tail}` : ""}`,
  };
}

type CanonicalVerifyGateResult =
  | {
      readonly status: "passed";
      readonly receiptId: string | null;
      readonly summary: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly snapshot: SnapshotRecord;
      readonly spawnedReceiptId: string | null;
    }
  | {
      readonly status: "failed";
      readonly receiptId: string | null;
      readonly reason: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly snapshot: SnapshotRecord;
      readonly spawnedReceiptId: string | null;
    };

export async function evaluateAndRunVerifyGate(params: {
  readonly ctx: VerifyGateHostContext;
  readonly gate: WorkflowVerifyGatePredicate;
  readonly snapshot: SnapshotRecord;
  readonly workspacePath: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly turnStartIso?: string;
  readonly workerReceipt: WorkerReceipt | null;
  readonly signal?: AbortSignal;
  readonly callIdPrefix?: string;
}): Promise<CanonicalVerifyGateResult> {
  const { ctx, gate, workspacePath, threadId, runId, workerReceipt } = params;
  let snap = params.snapshot;
  const readReceipts = () =>
    ctx.store.transaction(
      () => ctx.store.receipts.listExecForThread(threadId, params.turnStartIso),
      "BEGIN",
    );

  let evalRes = evaluateVerifyGate({
    gate,
    currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
    receiptsInTurn: readReceipts(),
    existingFiles: snap.headManifest,
    workerReceipt,
  });

  let rerunStdout = "";
  let rerunStderr = "";
  let spawnedReceiptId: string | null = null;

  if (evalRes.status === "needs_host_rerun") {
    const execRoot =
      resolveSnapshotExecutionDir(ctx.snapshots, snap, workspacePath).executionRootDir ??
      workspacePath;
    const rerun = await executeVerifyGateScript({
      ctx,
      workspacePath,
      execRoot,
      threadId,
      runId,
      command: evalRes.command,
      args: evalRes.args,
      ...(evalRes.timeoutMs !== undefined ? { timeoutMs: evalRes.timeoutMs } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.callIdPrefix ? { callIdPrefix: params.callIdPrefix } : {}),
    });
    rerunStdout = rerun.stdout;
    rerunStderr = rerun.stderr;
    spawnedReceiptId = rerun.receiptId;

    if (params.signal?.aborted) {
      return {
        status: "failed",
        receiptId: null,
        reason: "VerifyGate aborted.",
        stdout: "",
        stderr: "VerifyGate aborted.",
        snapshot: snap,
        spawnedReceiptId: null,
      };
    }
    const postRefresh = refreshSnapshotStateOp(ctx, snap.id);
    if (postRefresh.ok) snap = postRefresh.snapshot;

    evalRes = evaluateVerifyGate({
      gate,
      currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
      receiptsInTurn: readReceipts(),
      existingFiles: snap.headManifest,
      workerReceipt,
      hostRerunAttempted: true,
      hostRerunReceiptId: rerun.receiptId,
      ...(rerun.failureReason ? { hostRerunFailureReason: rerun.failureReason } : {}),
    });
  }

  if (evalRes.status === "passed") {
    const streams =
      rerunStdout || rerunStderr
        ? { stdout: rerunStdout, stderr: rerunStderr }
        : extractStreamsFromReceiptOutput(ctx, threadId, workspacePath, evalRes.receiptId);
    return {
      status: "passed",
      receiptId: evalRes.receiptId,
      summary: evalRes.summary,
      stdout: streams.stdout,
      stderr: streams.stderr,
      snapshot: snap,
      spawnedReceiptId,
    };
  }

  const failedReceiptId = evalRes.status === "failed" ? (evalRes.receiptId ?? null) : null;
  const streams =
    rerunStdout || rerunStderr
      ? { stdout: rerunStdout, stderr: rerunStderr }
      : extractStreamsFromReceiptOutput(ctx, threadId, workspacePath, failedReceiptId);
  return {
    status: "failed",
    receiptId: failedReceiptId,
    reason: evalRes.status === "failed" ? evalRes.reason : "Host verification did not pass.",
    stdout: streams.stdout,
    stderr: streams.stderr,
    snapshot: snap,
    spawnedReceiptId,
  };
}
