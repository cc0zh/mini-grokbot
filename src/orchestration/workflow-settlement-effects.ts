import { statSync } from "node:fs";
import type {
  SnapshotRecord,
  WorkflowEffect,
  WorkflowEvaluateJoinResult,
  WorkflowJoinNode,
  WorkflowNodeRuntimeState,
  WorkflowRunRecord,
} from "../contracts/index.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import type { DeskStore } from "../state/desk-store.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import {
  mergeSnapshotsOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  teardownSandboxDirsSafe,
} from "./snapshot-operations.js";

export function collectRunSnapshotIds(store: DeskStore, run: WorkflowRunRecord): string[] {
  const ids = new Set<string>([run.rootSnapshotId]);
  for (const snap of store.snapshots.listByTopic(run.topicId, {
    workflowRunId: run.id,
    limit: 200,
  })) {
    ids.add(snap.id);
  }
  const stateSnaps = Object.values(run.nodeStates)
    .map((ns) => ns.snapshotId)
    .filter((s): s is string => Boolean(s));
  for (const sid of stateSnaps) ids.add(sid);
  return [...ids];
}

// Subtree deletion must not reach a retained descendant through its parent.
export function dropInterruptedSnapshotsInTx(
  store: DeskStore,
  run: WorkflowRunRecord,
  retained: ReadonlySet<string>,
): string[] {
  const keep = new Set<string>();
  for (const id of retained) {
    for (const snap of store.snapshots.listAncestorChain(id)) keep.add(snap.id);
  }
  const dirs: string[] = [];
  for (const id of collectRunSnapshotIds(store, run)) {
    if (!keep.has(id)) dirs.push(...store.dropSnapshotSubtreeInTx(id).sandboxDirs);
  }
  return dirs;
}

export function availableWorkflowSnapshots(store: DeskStore, run: WorkflowRunRecord): Set<string> {
  const available = new Set<string>();
  for (const state of Object.values(run.nodeStates)) {
    if (state.status !== "failed" || !state.snapshotId) continue;
    const chain = store.snapshots.listAncestorChain(state.snapshotId);
    const root = chain.findIndex((s) => s.id === run.rootSnapshotId);
    if (root < 0) continue;
    const valid = chain
      .slice(0, root + 1)
      .every(
        (s) =>
          s.workflowRunId === run.id &&
          s.topicId === run.topicId &&
          (s.status === "active" || s.status === "verified") &&
          (s.sandboxMode === "readonly_shared" ||
            Boolean(
              s.sandboxRelDir &&
                statSync(s.sandboxRelDir, { throwIfNoEntry: false })?.isDirectory(),
            )),
      );
    if (valid) available.add(state.snapshotId);
  }
  return available;
}

export function collectRunWorkerIds(run: WorkflowRunRecord): string[] {
  const stateWorkers = Object.values(run.nodeStates)
    .map((ns) => ns.workerSessionId)
    .filter((w): w is string => Boolean(w));
  return [...new Set([...Object.values(run.slotThreads), ...stateWorkers])];
}

export function dropRunSnapshots(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  excludeIds: ReadonlySet<string> = new Set(),
): void {
  const ids = collectRunSnapshotIds(ctx.store, run).filter((id) => !excludeIds.has(id));
  const sandboxDirs: string[] = [];
  ctx.store.transaction(() => {
    for (const sid of ids) {
      const res = ctx.store.dropSnapshotSubtreeInTx(sid);
      sandboxDirs.push(...res.sandboxDirs);
    }
  });
  ctx.store.afterCommit(() => teardownSandboxDirsSafe(sandboxDirs));
}

export function resolveWorkflowAttentionInTx(
  store: DeskStore,
  topicId: string,
  runId: string,
  decision: "dismissed" | "resolved",
): number {
  let count = 0;
  for (const item of store.listAttentionItems({ status: "open", topicId })) {
    const payload = item.payload as { workflowRunId?: string };
    if (payload.workflowRunId === runId) {
      store.resolveAttentionItem(item.id, decision);
      count += 1;
    }
  }
  return count;
}

const BOUNDARY_NOTICE_META = {
  waiting_human: { kind: "worker_waiting_user", label: "待人工裁决", defaultBlocker: null },
  completed: { kind: "worker_done", label: "已完成", defaultBlocker: null },
  failed: { kind: "worker_error", label: "异常熔断", defaultBlocker: "workflow_failed" },
} as const;

export function deliverWorkflowBoundaryNotice(
  ctx: DeskRuntimeContext,
  runId: string,
  boundary: keyof typeof BOUNDARY_NOTICE_META,
  summaryText: string,
  extra?: {
    readonly checkpointId?: string | null;
    readonly blocker?: string | null;
    readonly wakeSecretary?: boolean;
  },
): void {
  const loaded = ctx.store.transaction(() => {
    const latest = ctx.store.workflows.getById(runId);
    if (!latest || latest.stoppedByUser) return null;
    return {
      run: latest,
      topicTitle: ctx.store.getTopic(latest.topicId)?.title ?? latest.topicId,
    };
  }, "BEGIN");
  if (!loaded) return;
  const { run, topicTitle } = loaded;
  const meta = BOUNDARY_NOTICE_META[boundary];
  ctx.enqueueParentNotice(`workflow:${run.id}:${boundary}`, {
    kind: meta.kind,
    wakeSecretary: extra?.wakeSecretary ?? true,
    targetSessionId: run.originSessionId ?? "secretary",
    topicId: run.topicId,
    topicTitle,
    workerSessionId: null,
    workerName: `工作流·${run.title}`,
    summary: `[工作流「${run.title}」${meta.label}] ${summaryText}`.slice(0, 900),
    blocker: extra?.blocker ?? meta.defaultBlocker,
    checkpointId: extra?.checkpointId ?? run.mergedCheckpointId ?? null,
    retryBudget: 0,
    timestamp: new Date().toISOString(),
  });
}

function summarizeCompletedWorkflowReport(ctx: DeskRuntimeContext, run: WorkflowRunRecord): string {
  return ctx.store.transaction(() => {
    const latest = ctx.store.workflows.getById(run.id) ?? run;
    const passed = Object.values(latest.nodeStates).filter((ns) => ns.status === "passed");
    const summaries = passed
      .map((ns) => {
        const workerSummary = ns.workerSessionId
          ? ctx.store.getWorkerSession(ns.workerSessionId)?.lastReceipt?.summary
          : undefined;
        const text = workerSummary || ns.verifySummary;
        return text ? `${ns.nodeId}: ${text}` : "";
      })
      .filter(Boolean);
    return summaries.slice(-3).join(" | ") || "全部工序节点已完成。";
  }, "BEGIN");
}

export function createWorkflowAttention(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  input: {
    type: "READY_FOR_REVIEW" | "NEED_DECISION" | "STALLED_OR_ERROR";
    summary: string;
    joinNodeId?: string;
    candidateBranchKeys?: readonly string[];
  },
): void {
  const created = ctx.store.transaction(() => {
    const alreadyOpen = ctx.store
      .listAttentionItems({ status: "open", topicId: run.topicId })
      .some((item) => (item.payload as { workflowRunId?: string }).workflowRunId === run.id);
    if (alreadyOpen) return null;
    if (input.type === "STALLED_OR_ERROR") {
      return ctx.store.createAttentionItem({
        type: "STALLED_OR_ERROR",
        topicId: run.topicId,
        workerSessionId: null,
        payload: { status: "stalled", summary: input.summary, blocker: "workflow_failed" },
      });
    }
    const base = {
      summary: input.summary,
      workflowRunId: run.id,
      workflowTitle: run.title,
      ...(input.joinNodeId ? { joinNodeId: input.joinNodeId } : {}),
      ...(input.candidateBranchKeys
        ? {
            candidateBranchCount: input.candidateBranchKeys.length,
            options: [...input.candidateBranchKeys],
          }
        : {}),
    };
    return ctx.store.createAttentionItem({
      type: input.type,
      topicId: run.topicId,
      workerSessionId: null,
      payload: base,
    });
  });
  if (created) {
    ctx.emitUpdate("attention_updated", { topicId: run.topicId, attentionItemId: created.id });
  }
}

function makePatchedJoinStates(
  run: WorkflowRunRecord,
  joinNode: WorkflowJoinNode,
  status: WorkflowNodeRuntimeState["status"],
  nowIso: string,
): Record<string, WorkflowNodeRuntimeState> {
  const joinKey = WorkflowKernel.makeNodeStateKey(joinNode.nodeId, "main");
  return {
    ...run.nodeStates,
    [joinKey]: {
      nodeId: joinNode.nodeId,
      branchKey: "main",
      status,
      snapshotId: null,
      workerSessionId: null,
      verifyReceiptId: null,
      verifySummary: "",
      verifyStdout: "",
      verifyStderr: "",
      errorMessage: null,
      bounceCount: 0,
      subagentCount: 0,
      startedAt: run.nodeStates[joinKey]?.startedAt ?? nowIso,
      endedAt: status === "waiting_human" ? null : nowIso,
      updatedAt: nowIso,
    },
  };
}

export function applyJoinDecision(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  joinNode: WorkflowJoinNode,
  decision: WorkflowEvaluateJoinResult,
  releaseRunController: (ctx: DeskRuntimeContext, runId: string) => void,
): readonly WorkflowEffect[] {
  const nowIso = new Date().toISOString();
  if (decision.decision === "silent_drop") {
    releaseRunController(ctx, run.id);
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        nodeStates: makePatchedJoinStates(run, joinNode, "dropped", nowIso),
        status: "dropped",
        updatedAt: nowIso,
      });
    });
    dropRunSnapshots(ctx, run);
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    return [];
  }
  if (decision.decision === "suspend_human_compare") {
    releaseRunController(ctx, run.id);
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        nodeStates: makePatchedJoinStates(run, joinNode, "waiting_human", nowIso),
        status: "waiting_human",
        updatedAt: nowIso,
      });
    });
    createWorkflowAttention(ctx, run, {
      type: decision.attentionType,
      summary: decision.reason,
      joinNodeId: joinNode.nodeId,
      candidateBranchKeys: decision.candidateBranchKeys,
    });
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    deliverWorkflowBoundaryNotice(ctx, run.id, "waiting_human", decision.reason);
    return [];
  }
  if (decision.decision === "promote_directly") {
    const promo = mergeSnapshotsOp(ctx, {
      snapshotIds: decision.winningSnapshotIds,
      promoteToWorkspace: true,
      intentSummary: `工作流自动合流：${run.title}`,
    });
    if (!(promo.ok && promo.promoted)) {
      return applyJoinDecision(
        ctx,
        run,
        joinNode,
        {
          decision: "suspend_human_compare",
          attentionType: "NEED_DECISION",
          candidateBranchKeys: [],
          reason: "自动晋升受阻，转人工裁决。",
        },
        releaseRunController,
      );
    }
    releaseRunController(ctx, run.id);
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        nodeStates: makePatchedJoinStates(run, joinNode, "passed", nowIso),
        status: "completed",
        mergedCheckpointId: promo.checkpoint.id,
        updatedAt: nowIso,
      });
    });
    dropRunSnapshots(ctx, run, new Set(decision.winningSnapshotIds));
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    deliverWorkflowBoundaryNotice(
      ctx,
      run.id,
      "completed",
      `已自动合流落盘（Checkpoint ${promo.checkpoint.id.slice(0, 8)}）。`,
      { checkpointId: promo.checkpoint.id },
    );
    return [];
  }
  const mat = mergeSnapshotsOp(ctx, {
    snapshotIds: decision.sourceSnapshotIds,
    promoteToWorkspace: false,
    mergedBranchKey: "merged",
  });
  if (!mat.ok || mat.promoted) {
    return applyJoinDecision(
      ctx,
      run,
      joinNode,
      {
        decision: "suspend_human_compare",
        attentionType: "NEED_DECISION",
        candidateBranchKeys: [],
        reason: "合并中间快照失败，转人工裁决。",
      },
      releaseRunController,
    );
  }
  const adv = WorkflowKernel.advanceAfterNode({
    blueprint: run.blueprint,
    nodeStates: run.nodeStates,
    edgeBounces: run.edgeBounces,
    completedNodeId: joinNode.nodeId,
    branchKey: "main",
    outcome: { kind: "join_settled", mergedSnapshotId: mat.snapshot.id },
    nowIso,
  });
  ctx.store.transaction(() => {
    ctx.store.workflows.saveTransition({
      runId: run.id,
      nodeStates: adv.nodeStates,
      edgeBounces: adv.edgeBounces,
      status: adv.nextRunStatus,
      updatedAt: nowIso,
    });
  });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  return adv.effects;
}

function retainWinningSnapshotForHumanReview(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  snap: SnapshotRecord,
  attentionType: "READY_FOR_REVIEW" | "NEED_DECISION",
  summary: string,
  releaseRunController: (ctx: DeskRuntimeContext, runId: string) => void,
): void {
  releaseRunController(ctx, run.id);
  const nowIso = new Date().toISOString();
  ctx.store.transaction(() => {
    ctx.store.workflows.saveTransition({
      runId: run.id,
      status: "waiting_human",
      updatedAt: nowIso,
    });
  });
  createWorkflowAttention(ctx, run, {
    type: attentionType,
    summary,
    candidateBranchKeys: [snap.branchKey],
  });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  deliverWorkflowBoundaryNotice(ctx, run.id, "waiting_human", summary);
}

function resolveUnpromotedDirtySnapshot(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  winningSnapshotId: string | null | undefined,
): SnapshotRecord | null {
  if (!winningSnapshotId || run.mergedCheckpointId) return null;
  const ref = refreshSnapshotStateOp(ctx, winningSnapshotId);
  const snap = ref.ok
    ? ref.snapshot
    : ctx.store.transaction(() => ctx.store.snapshots.getById(winningSnapshotId), "BEGIN");
  if (snap?.status !== "active" || snap.sandboxMode !== "cow_isolated") return null;
  return snap.writeSet.length > 0 ? snap : null;
}

export function finalizeRunStatusEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  status: "dropped" | "failed" | "completed",
  releaseRunController: (ctx: DeskRuntimeContext, runId: string) => void,
  detail?: { winningSnapshotId?: string | null | undefined; reason?: string | undefined },
): void {
  if (status === "completed") {
    const unpromotedSnap = resolveUnpromotedDirtySnapshot(ctx, run, detail?.winningSnapshotId);
    if (unpromotedSnap) {
      retainWinningSnapshotForHumanReview(
        ctx,
        run,
        unpromotedSnap,
        "READY_FOR_REVIEW",
        "工作流已在隔离沙箱完成变更，保留快照待确认合入。",
        releaseRunController,
      );
      return;
    }
  }
  releaseRunController(ctx, run.id);
  ctx.store.transaction(() => {
    ctx.store.workflows.saveTransition({ runId: run.id, status });
  });
  if (status !== "failed") {
    dropRunSnapshots(
      ctx,
      run,
      new Set(detail?.winningSnapshotId ? [detail.winningSnapshotId] : []),
    );
  }
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  if (status === "completed") {
    deliverWorkflowBoundaryNotice(
      ctx,
      run.id,
      "completed",
      summarizeCompletedWorkflowReport(ctx, run),
    );
  } else if (status === "failed") {
    deliverWorkflowBoundaryNotice(
      ctx,
      run.id,
      "failed",
      detail?.reason ?? "工作流节点失败已熔断。",
      { blocker: "workflow_failed" },
    );
  }
}

export function applyAutoPromoteEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  snapshotId: string,
  releaseRunController: (ctx: DeskRuntimeContext, runId: string) => void,
): boolean {
  const ref = refreshSnapshotStateOp(ctx, snapshotId);
  const snap = ref.ok
    ? ref.snapshot
    : ctx.store.transaction(() => ctx.store.snapshots.getById(snapshotId), "BEGIN");
  if (!snap || snap.sandboxMode === "readonly_shared" || snap.writeSet.length === 0) {
    return true;
  }
  const promo = promoteSnapshotOp(ctx, {
    snapshotId,
    intentSummary: `工作流验证通过自动落盘：${run.title}`,
  });
  if (promo.ok) {
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        mergedCheckpointId: promo.checkpoint.id,
      });
    });
    dropRunSnapshots(ctx, run, new Set([snapshotId]));
    return true;
  }
  const conflictSummary = `自动晋升落盘冲突（${promo.code}），已保留胜出快照待人工合入。`;
  retainWinningSnapshotForHumanReview(
    ctx,
    run,
    snap,
    "NEED_DECISION",
    conflictSummary,
    releaseRunController,
  );
  return false;
}
