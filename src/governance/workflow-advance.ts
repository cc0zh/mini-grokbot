import type {
  WorkflowAdvanceInput,
  WorkflowAdvanceResult,
  WorkflowEffect,
  WorkflowForkBranch,
  WorkflowNode,
  WorkflowNodeRuntimeState,
} from "../contracts/index.js";
import { collectReachable, type IndexedBlueprint, indexBlueprint } from "./workflow-graph.js";
import { scheduleNode } from "./workflow-scheduling.js";

const SETTLED_STATUSES = new Set<string>(["passed", "failed", "dropped", "skipped"]);

const BASE_NODE_STATE: Omit<WorkflowNodeRuntimeState, "nodeId" | "branchKey" | "updatedAt"> = {
  status: "pending",
  snapshotId: null,
  workerSessionId: null,
  verifyReceiptId: null,
  verifySummary: "",
  verifyStdout: "",
  verifyStderr: "",
  errorMessage: null,
  bounceCount: 0,
  subagentCount: 0,
  startedAt: null,
  endedAt: null,
};

export function makeNodeStateKey(nodeId: string, branchKey = "main"): string {
  return branchKey === "main" ? nodeId : `${branchKey}:${nodeId}`;
}

export function makeBounceKey(edgeId: string, branchKey = "main"): string {
  return branchKey === "main" ? edgeId : `${branchKey}:${edgeId}`;
}

function upsertNodeState(
  states: Record<string, WorkflowNodeRuntimeState>,
  nodeId: string,
  branchKey: string,
  patch: Partial<WorkflowNodeRuntimeState>,
  nowIso: string,
): void {
  const key = makeNodeStateKey(nodeId, branchKey);
  states[key] = {
    ...BASE_NODE_STATE,
    startedAt: nowIso,
    ...states[key],
    nodeId,
    branchKey,
    ...patch,
    updatedAt: nowIso,
  };
}

function toForkEffectBranch(br: WorkflowForkBranch) {
  return {
    branchKey: br.branchKey,
    label: br.label,
    targetNodeId: br.targetNodeId,
    ...(br.promptOverride !== undefined ? { promptOverride: br.promptOverride } : {}),
  };
}

function isBranchSettledAtJoin(
  idx: IndexedBlueprint,
  states: Readonly<Record<string, WorkflowNodeRuntimeState>>,
  joinNodeId: string,
): boolean {
  const incomingPreds = idx.nextEdges
    .filter((e) => e.toNodeId === joinNodeId)
    .map((e) => e.fromNodeId);
  const feedingForks = idx.forkEdges.filter((f) =>
    collectReachable(
      f.branches.map((b) => b.targetNodeId),
      idx.fwdAdj,
    ).has(joinNodeId),
  );
  if (feedingForks.length === 0) {
    return incomingPreds.every((predId) => SETTLED_STATUSES.has(String(states[predId]?.status)));
  }
  const joinSet = new Set([joinNodeId]);
  return feedingForks.every((fork) =>
    fork.branches.every((branch) => {
      const sub = collectReachable([branch.targetNodeId], idx.fwdAdj, joinSet);
      return incomingPreds
        .filter((predId) => sub.has(predId))
        .every((predId) => {
          const st = states[makeNodeStateKey(predId, branch.branchKey)] ?? states[predId];
          return SETTLED_STATUSES.has(String(st?.status));
        });
    }),
  );
}

function advanceForwardEdges(
  idx: IndexedBlueprint,
  nextStates: Record<string, WorkflowNodeRuntimeState>,
  completedNodeId: string,
  branchKey: string,
  snapshotId: string | null,
  nowIso: string,
): { nextRunStatus: "running" | "completed"; effects: WorkflowEffect[] } {
  const outFork = idx.forkEdges.find((e) => e.fromNodeId === completedNodeId);
  if (outFork) {
    outFork.branches.forEach((br) => {
      upsertNodeState(nextStates, br.targetNodeId, br.branchKey, { status: "pending" }, nowIso);
    });
    return {
      nextRunStatus: "running",
      effects: [
        {
          kind: "fork_snapshots",
          fromSnapshotId: snapshotId,
          edgeId: outFork.edgeId,
          branches: outFork.branches.map(toForkEffectBranch),
        },
      ],
    };
  }
  const outNext = idx.nextEdges.filter((e) => e.fromNodeId === completedNodeId);
  if (outNext.length === 0) {
    const shouldAutoPromote =
      idx.autoPromoteOnVerify ||
      (idx.forkEdges.length === 0 && idx.nodeById.get(completedNodeId)?.kind === "verify_gate");
    const effects: WorkflowEffect[] =
      snapshotId && shouldAutoPromote
        ? [
            { kind: "promote_snapshot", snapshotId, branchKey },
            { kind: "complete_run", winningSnapshotId: snapshotId },
          ]
        : [{ kind: "complete_run", winningSnapshotId: snapshotId }];
    return { nextRunStatus: "completed", effects };
  }
  const effects: WorkflowEffect[] = [];
  outNext.forEach((edge) => {
    const effect = scheduleNode(idx.nodeById.get(edge.toNodeId), "next", branchKey, snapshotId);
    if (effect.kind === "evaluate_join") {
      if (!isBranchSettledAtJoin(idx, nextStates, effect.nodeId)) return;
      upsertNodeState(nextStates, effect.nodeId, effect.branchKey, { status: "running" }, nowIso);
    } else if (effect.kind !== "fail_run") {
      upsertNodeState(
        nextStates,
        edge.toNodeId,
        branchKey,
        { status: "pending", snapshotId },
        nowIso,
      );
    }
    effects.push(effect);
  });
  return { nextRunStatus: "running", effects };
}

function handleFailureOrBounce(
  idx: IndexedBlueprint,
  nextStates: Record<string, WorkflowNodeRuntimeState>,
  nextBounces: Record<string, number>,
  params: {
    completedNodeId: string;
    branchKey: string;
    snapshotId: string | null;
    reason: string;
    loopCondition: "gate_failed" | "review_rejected" | null;
    silentDrop: boolean;
    nowIso: string;
  },
): WorkflowAdvanceResult {
  const { completedNodeId, branchKey, snapshotId, reason, loopCondition, silentDrop, nowIso } =
    params;
  if (silentDrop) {
    return {
      nodeStates: nextStates,
      edgeBounces: nextBounces,
      nextRunStatus: "dropped",
      effects: [{ kind: "silent_drop_run", reason }],
    };
  }
  const loopEdge = loopCondition
    ? idx.loopEdges.find(
        (e) =>
          e.fromNodeId === completedNodeId && (!e.onCondition || e.onCondition === loopCondition),
      )
    : undefined;
  if (loopEdge) {
    const bKey = makeBounceKey(loopEdge.edgeId, branchKey);
    const count = nextBounces[bKey] ?? 0;
    if (count < loopEdge.maxBounces) {
      nextBounces[bKey] = count + 1;
      upsertNodeState(nextStates, completedNodeId, branchKey, { bounceCount: count + 1 }, nowIso);
      upsertNodeState(
        nextStates,
        loopEdge.toNodeId,
        branchKey,
        { status: "pending", snapshotId },
        nowIso,
      );
      const effect = scheduleNode(
        idx.nodeById.get(loopEdge.toNodeId),
        "loop",
        branchKey,
        snapshotId,
        reason,
      );
      return {
        nodeStates: nextStates,
        edgeBounces: nextBounces,
        nextRunStatus: "running",
        effects: [effect],
      };
    }
  }
  const downstreamJoin = [...collectReachable([completedNodeId], idx.fwdAdj)]
    .map((nid) => idx.nodeById.get(nid))
    .find((n): n is Extract<WorkflowNode, { kind: "join" }> => n?.kind === "join");
  if (downstreamJoin && !loopEdge) {
    if (downstreamJoin.joinMode === "silent_drop_if_unverified" && idx.forkEdges.length === 0) {
      return {
        nodeStates: nextStates,
        edgeBounces: nextBounces,
        nextRunStatus: "dropped",
        effects: [{ kind: "silent_drop_run", reason }],
      };
    }
    collectReachable([completedNodeId], idx.fwdAdj, new Set([downstreamJoin.nodeId])).forEach(
      (nid) => {
        if (nid !== completedNodeId && nid !== downstreamJoin.nodeId) {
          upsertNodeState(
            nextStates,
            nid,
            branchKey,
            { status: "skipped", endedAt: nowIso },
            nowIso,
          );
        }
      },
    );
    const effects: WorkflowEffect[] = isBranchSettledAtJoin(idx, nextStates, downstreamJoin.nodeId)
      ? [scheduleNode(downstreamJoin, "next", branchKey, snapshotId)]
      : [];
    return { nodeStates: nextStates, edgeBounces: nextBounces, nextRunStatus: "running", effects };
  }
  const summary = loopEdge ? `Loop bounce limit reached: ${reason}` : reason;
  return {
    nodeStates: nextStates,
    edgeBounces: nextBounces,
    nextRunStatus: "failed",
    effects: [
      { kind: "create_attention", attentionType: "STALLED_OR_ERROR", summary },
      { kind: "fail_run", reason: summary },
    ],
  };
}

export function advanceAfterNode(input: WorkflowAdvanceInput): WorkflowAdvanceResult {
  const { blueprint, completedNodeId, branchKey, outcome, nowIso } = input;
  const idx = indexBlueprint(blueprint);
  const nextStates: Record<string, WorkflowNodeRuntimeState> = { ...input.nodeStates };
  const nextBounces: Record<string, number> = { ...input.edgeBounces };

  if (outcome.kind === "task_completed" && outcome.reviewRejected) {
    const reason = outcome.feedback ?? "Review rejected.";
    upsertNodeState(
      nextStates,
      completedNodeId,
      branchKey,
      { status: "failed", snapshotId: outcome.snapshotId, errorMessage: reason, endedAt: nowIso },
      nowIso,
    );
    return handleFailureOrBounce(idx, nextStates, nextBounces, {
      completedNodeId,
      branchKey,
      snapshotId: outcome.snapshotId,
      reason,
      loopCondition: "review_rejected",
      silentDrop: false,
      nowIso,
    });
  }

  if (outcome.kind === "task_failed") {
    upsertNodeState(
      nextStates,
      completedNodeId,
      branchKey,
      {
        status: "failed",
        snapshotId: outcome.snapshotId,
        errorMessage: outcome.errorMessage,
        endedAt: nowIso,
      },
      nowIso,
    );
    return handleFailureOrBounce(idx, nextStates, nextBounces, {
      completedNodeId,
      branchKey,
      snapshotId: outcome.snapshotId,
      reason: outcome.errorMessage,
      loopCondition: null,
      silentDrop: false,
      nowIso,
    });
  }

  if (outcome.kind === "verify_failed") {
    const node = idx.nodeById.get(completedNodeId);
    const silentDrop = node?.kind === "verify_gate" && node.onFail === "silent_drop";
    upsertNodeState(
      nextStates,
      completedNodeId,
      branchKey,
      {
        status: silentDrop ? "dropped" : "failed",
        snapshotId: outcome.snapshotId,
        verifyReceiptId: outcome.receiptId ?? null,
        verifyStdout: outcome.stdout ?? "",
        verifyStderr: outcome.stderr ?? "",
        errorMessage: outcome.reason,
        endedAt: nowIso,
      },
      nowIso,
    );
    return handleFailureOrBounce(idx, nextStates, nextBounces, {
      completedNodeId,
      branchKey,
      snapshotId: outcome.snapshotId,
      reason: outcome.reason,
      loopCondition: "gate_failed",
      silentDrop,
      nowIso,
    });
  }

  if (outcome.kind === "verify_passed") {
    upsertNodeState(
      nextStates,
      completedNodeId,
      branchKey,
      {
        status: "passed",
        snapshotId: outcome.snapshotId,
        verifyReceiptId: outcome.receiptId,
        verifySummary: outcome.summary,
        verifyStdout: outcome.stdout ?? "",
        verifyStderr: outcome.stderr ?? "",
        errorMessage: null,
        endedAt: nowIso,
      },
      nowIso,
    );
    const fwd = advanceForwardEdges(
      idx,
      nextStates,
      completedNodeId,
      branchKey,
      outcome.snapshotId,
      nowIso,
    );
    return { nodeStates: nextStates, edgeBounces: nextBounces, ...fwd };
  }

  const nextSnap = outcome.kind === "join_settled" ? outcome.mergedSnapshotId : outcome.snapshotId;
  upsertNodeState(
    nextStates,
    completedNodeId,
    branchKey,
    { status: "passed", snapshotId: nextSnap, errorMessage: null, endedAt: nowIso },
    nowIso,
  );
  const fwd = advanceForwardEdges(idx, nextStates, completedNodeId, branchKey, nextSnap, nowIso);
  return { nodeStates: nextStates, edgeBounces: nextBounces, ...fwd };
}
