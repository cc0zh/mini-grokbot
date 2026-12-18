import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { AgentType } from "../../shared/agent-primitives.js";
import type {
  DeskDiscardForkResponse,
  DeskForkCheckpointResponse,
  DeskPromoteForkResponse,
} from "../../shared/http.js";
import type { RunOwnerKind } from "../../shared/session-protocol.js";
import type { Checkpoint, ForkPromoteStrategy } from "../../shared/workspace-protocol.js";
import { MAX_ACTIVE_COWORKERS } from "../infra/agent-catalog.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { MemoryStore } from "../memory/memory.js";
import type { SessionStore } from "../session/session-store.js";
import type { SessionEnvironment } from "../session/session-types.js";
import { teardownCoworkerLifecycleOp } from "../session/worker-lifecycle.js";
import {
  commitPreparedCheckpoint,
  getCheckpointById,
  prepareCheckpointDiffAssets,
  readCheckpointTreeManifest,
  resolveCheckpointKeptMessageIds,
  snapshotBaselineBlobs,
} from "./checkpoints.js";
import {
  isSnapshotPromotionReadonlyBlocked,
  refreshSnapshotStateOp,
  requireSnapshots,
  teardownSandboxDirsSafe,
} from "./snapshot-operations.js";
import { SnapshotMergePolicy } from "./snapshot-policy.js";
import type { SnapshotStore } from "./snapshot-store.js";
import { scanWorkspaceManifest } from "./workspace-fs.js";
import { materializeCowSandbox, persistSandboxBlobs } from "./workspace-stage.js";

export interface ForkCheckpointInput {
  readonly checkpointId: string;
  readonly name?: string | undefined;
  readonly prompt?: string | undefined;
  readonly agentType?: AgentType | undefined;
}

export interface PromoteForkInput {
  readonly workerId: string;
  readonly note?: string | undefined;
  readonly strategy?: ForkPromoteStrategy | undefined;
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

export function forkCheckpointOp(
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

export function promoteForkOp(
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
      commitPreparedCheckpoint(ctx.store.executor.db, preparedBackup),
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
    ctx.store.transaction(() => {
      mem.reconcileTopicWatermarkInTx(topic.id);
    });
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
