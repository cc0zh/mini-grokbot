import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type AgentType,
  type Checkpoint,
  type DeskDiscardForkResponse,
  type DeskForkCheckpointResponse,
  type DeskPromoteForkResponse,
  type ForkPromoteStrategy,
  MAX_ACTIVE_COWORKERS,
} from "../contracts/index.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import { prepareCheckpointDiffAssets, snapshotBaselineBlobs } from "../state/checkpoints.js";
import { scanWorkspaceManifest } from "../state/workspace-fs.js";
import { materializeCowSandbox, persistSandboxBlobs } from "../state/workspace-stage.js";
import { stopWorkerOp } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { syncMirrorsForScope } from "./memory-operations.js";
import {
  dropSnapshotSubtreeOp,
  refreshSnapshotStateOp,
  teardownSandboxDirsSafe,
} from "./snapshot-operations.js";

export interface ForkCheckpointInput {
  readonly checkpointId: string;
  readonly name?: string;
  readonly prompt?: string;
  readonly agentType?: AgentType;
}

export interface PromoteForkInput {
  readonly workerId: string;
  readonly note?: string;
  readonly strategy?: ForkPromoteStrategy;
}

export interface DiscardForkInput {
  readonly workerId: string;
}

function resolveForkAgentType(
  explicit: AgentType | undefined,
  inherited: AgentType | undefined,
): AgentType {
  if (explicit) return explicit;
  if (inherited && inherited !== "scout" && inherited !== "reviewer") return inherited;
  return "general";
}

export function settleForkedCoworkerTurnOp(ctx: DeskRuntimeContext, threadId: string): boolean {
  const info = ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(threadId);
    if (worker?.sessionKind !== "coworker" || !worker.activeSnapshotId) return null;
    const topic = ctx.store.getTopic(worker.topicId);
    const snap = ctx.store.snapshots.getById(worker.activeSnapshotId);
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

export function forkCheckpointOp(
  ctx: DeskRuntimeContext,
  input: ForkCheckpointInput,
):
  | { status: 200; data: DeskForkCheckpointResponse }
  | {
      status: 404;
      code: "checkpoint_not_found" | "topic_not_found" | "workspace_not_bound" | "manifest_missing";
    }
  | { status: 409; code: "coworker_cap_exceeded" } {
  const precheck = ctx.store.transaction(() => {
    const cp = ctx.store.checkpoints.getById(input.checkpointId);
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
      ? ctx.store.checkpoints.resolveKeptMessageIds(topic.workspacePath, cp)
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

  const treeRes = ctx.store.checkpoints.readTreeManifest(precheck.cp, precheck.workspacePath);
  if (!treeRes.ok) return { status: 404, code: treeRes.code };

  const liveBaseline = snapshotBaselineBlobs(precheck.workspacePath);
  const snapshotId = randomUUID();
  const branchKey = `fork-${precheck.cp.id.slice(0, 8)}-${snapshotId.slice(0, 6)}`;
  const sandboxDir = materializeCowSandbox({
    workspacePath: precheck.workspacePath,
    snapshotId,
    baseManifest: treeRes.treeManifest,
    env: ctx.env,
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
      const rootSnap = ctx.store.snapshots.ensureRootSnapshot({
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
      const snap = ctx.store.snapshots.forkSnapshot({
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

export function promoteForkOp(
  ctx: DeskRuntimeContext,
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
  if (
    ctx.store.transaction(() => ctx.store.isSnapshotPromotionReadonlyBlocked(snapshot), "BEGIN")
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
    ctx.store.transaction(() => ctx.store.snapshots.markStatus(snapshot.id, "conflicted"));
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
      ctx.store.checkpoints.commitPrepared(preparedBackup),
    );
  }

  const targetTree = evalRes.conflictFree ? evalRes.targetManifest : snapshot.headManifest;
  const writeSet = SnapshotMergePolicy.diffManifests(liveManifest, targetTree);
  const summaryNote = input.note?.trim();
  const intentSummary = summaryNote
    ? `合入分叉「${checked.worker.name}」：${summaryNote}`
    : `合入分叉「${checked.worker.name}」至主工作区`;

  const walRes = ctx.store.promoteSnapshotWithWal({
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
  if (walRes.promotedMemoryIds.length + walRes.supersededMemoryIds.length > 0) {
    syncMirrorsForScope(ctx, "topic", topic.id);
    ctx.emitUpdate("memory_updated", { topicId: topic.id });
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

export function discardForkOp(
  ctx: DeskRuntimeContext,
  input: DiscardForkInput,
):
  | { status: 200; data: DeskDiscardForkResponse }
  | { status: 404; code: "worker_not_found" }
  | { status: 409; code: "fork_not_active" } {
  const checked = ctx.store.transaction(() => {
    const worker = ctx.store.getWorkerSession(input.workerId);
    if (worker?.sessionKind !== "coworker") {
      return { ok: false as const, status: 404 as const, code: "worker_not_found" as const };
    }
    if (!worker.activeSnapshotId) {
      return { ok: false as const, status: 409 as const, code: "fork_not_active" as const };
    }
    return {
      ok: true as const,
      worker,
      snapshotId: worker.activeSnapshotId,
      isRunning: worker.workerState === "running" || Boolean(ctx.store.getActiveRunId(worker.id)),
    };
  }, "BEGIN");
  if (!checked.ok) {
    return checked.status === 409
      ? { status: 409, code: checked.code }
      : { status: 404, code: checked.code };
  }

  if (checked.isRunning) {
    stopWorkerOp(ctx, checked.worker.id, { allowPreemptHuman: true });
  }
  const dropped = dropSnapshotSubtreeOp(ctx, checked.snapshotId);
  const dismissed =
    ctx.store.transaction(() => ctx.store.dismissCoworker(checked.worker.id)) ?? checked.worker;

  ctx.emitUpdate("worker_updated", {
    topicId: dismissed.topicId,
    threadId: dismissed.id,
    workerSessionId: dismissed.id,
  });

  return {
    status: 200,
    data: {
      discarded: true,
      workerSession: dismissed,
      droppedSnapshotIds: dropped.ok ? [...dropped.droppedIds] : [checked.snapshotId],
      droppedMemories: dropped.ok ? dropped.droppedMemories : 0,
    },
  };
}
