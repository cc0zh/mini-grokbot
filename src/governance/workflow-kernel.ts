import { TREE_HASH_EXEC_TOOL_SET } from "../contracts/tool-catalog.js";
import type {
  WorkflowAdvanceInput,
  WorkflowAdvanceResult,
  WorkflowEffect,
  WorkflowEvaluateJoinInput,
  WorkflowEvaluateJoinResult,
  WorkflowForkBranch,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowVerifyGateEvalInput,
  WorkflowVerifyGateEvalResult,
  WorkflowVerifyGatePredicate,
  WorkflowVerifyGateReceiptInput,
} from "../contracts/workflow-schemas.js";
import { normalizeWorkspaceRelPath } from "../contracts/workspace-path.js";
import { canonicalizeExecArgv } from "./exec-argv.js";
import { SnapshotMergePolicy } from "./snapshot-policy.js";
import {
  formatUpstreamWorkflowHandoffBlock,
  isUpstreamWorkflowThread,
  resolveCompletedTaskPredecessors,
  UPSTREAM_HANDOFF_MAX_CHARS,
} from "./workflow-predecessors.js";
import {
  collectReachable,
  type IndexedBlueprint,
  indexBlueprint,
  validateBlueprint,
} from "./workflow-validation.js";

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

function makeNodeStateKey(nodeId: string, branchKey = "main"): string {
  return branchKey === "main" ? nodeId : `${branchKey}:${nodeId}`;
}

function makeBounceKey(edgeId: string, branchKey = "main"): string {
  return branchKey === "main" ? edgeId : `${branchKey}:${edgeId}`;
}

function parseReceiptArgv(receipt: WorkflowVerifyGateReceiptInput): string[] | null {
  try {
    const parsed = JSON.parse(receipt.argsJson) as { command?: unknown; args?: unknown };
    if (typeof parsed?.command !== "string") return null;
    const explicitArgs = Array.isArray(parsed.args)
      ? parsed.args.filter((v): v is string => typeof v === "string")
      : undefined;
    const canon = canonicalizeExecArgv(parsed.command, explicitArgs);
    return canon.ok ? canon.argv : null;
  } catch {
    return null;
  }
}

interface WorkflowVerifyGateEvalExtendedInput extends WorkflowVerifyGateEvalInput {
  readonly hostRerunAttempted?: boolean;
  readonly hostRerunFailureReason?: string;
  readonly hostRerunReceiptId?: string | null;
  readonly hasPendingAsk?: boolean;
}

function evaluateScriptGate(
  gate: Extract<WorkflowVerifyGatePredicate, { kind: "script_exit_zero" }>,
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  const target = canonicalizeExecArgv(gate.command, gate.args);
  if (!target.ok) {
    return { status: "failed", reason: target.message, receiptId: null };
  }
  const treeHash = input.currentTreeSha256.trim();
  const targetJson = JSON.stringify(target.argv);
  const matched = [...input.receiptsInTurn]
    .reverse()
    .find((r) =>
      [
        treeHash.length > 0,
        r.ok,
        TREE_HASH_EXEC_TOOL_SET.has(r.toolName),
        r.fileSha256 === treeHash,
        JSON.stringify(parseReceiptArgv(r)) === targetJson,
      ].every(Boolean),
    );
  if (matched) {
    return {
      status: "passed",
      receiptId: matched.receiptId,
      summary: `Verified via receipt (${target.argv.join(" ")})`,
    };
  }
  if (input.hostRerunAttempted) {
    return {
      status: "failed",
      reason: input.hostRerunFailureReason ?? "Host verification script failed.",
      receiptId: input.hostRerunReceiptId ?? null,
    };
  }
  return {
    status: "needs_host_rerun",
    command: gate.command,
    args: gate.args ?? [],
    argv: target.argv,
    ...(gate.timeoutMs !== undefined ? { timeoutMs: gate.timeoutMs } : {}),
  };
}

function evaluateFilesExistGate(
  gate: Extract<WorkflowVerifyGatePredicate, { kind: "files_exist" }>,
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  const sizes = new Map<string, number>();
  Object.entries(input.existingFiles ?? {}).forEach(([k, v]) => {
    const norm = normalizeWorkspaceRelPath(k);
    sizes.set(norm.ok ? norm.relPath : k, v.size);
  });
  const missing = gate.paths.filter((rawPath) => {
    const norm = normalizeWorkspaceRelPath(rawPath);
    return !(norm.ok && Number(sizes.get(norm.relPath)) > 0);
  });
  return missing.length === 0
    ? { status: "passed", receiptId: null, summary: `Verified ${gate.paths.length} file(s)` }
    : {
        status: "failed",
        reason: `Missing or empty files: ${missing.join(", ")}`,
        receiptId: null,
      };
}

function evaluateReceiptStatusGate(
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  const wr = input.workerReceipt;
  const ok = [
    Boolean(wr),
    wr?.status === "done",
    wr?.verificationStatus !== "failed",
    !wr?.needs_user_input,
    !wr?.blocker,
    !input.hasPendingAsk,
  ].every(Boolean);
  if (ok) {
    return { status: "passed", receiptId: null, summary: "Worker receipt completed cleanly." };
  }
  return {
    status: "failed",
    reason: input.hasPendingAsk
      ? "Worker still has a pending ask."
      : wr?.verificationStatus === "failed"
        ? "Worker receipt verification failed."
        : `Worker receipt not done (status=${String(wr?.status ?? "missing")}).`,
    receiptId: null,
  };
}

function evaluateVerifyGate(
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  if (input.gate.kind === "script_exit_zero") return evaluateScriptGate(input.gate, input);
  if (input.gate.kind === "files_exist") return evaluateFilesExistGate(input.gate, input);
  return evaluateReceiptStatusGate(input);
}

function evaluateSingleBranchJoin(
  input: WorkflowEvaluateJoinInput,
  verified: WorkflowEvaluateJoinInput["branchResults"],
  shadow: boolean,
): WorkflowEvaluateJoinResult {
  const first = verified[0] as (typeof verified)[number];
  const promo = SnapshotMergePolicy.evaluateSinglePromotion({
    baseManifest: input.baseManifest,
    headManifest: first.headManifest,
    readSet: first.readSet,
    liveManifest: input.liveManifest,
    snapshotId: first.snapshotId,
  });
  const candidateBranchKeys = verified.map((b) => b.branchKey);
  if (promo.conflictFree) {
    return {
      decision: "suspend_human_compare",
      attentionType: "READY_FOR_REVIEW",
      candidateBranchKeys,
      reason: "Verified branch ready for human review and promotion.",
    };
  }
  return {
    decision: "suspend_human_compare",
    attentionType: shadow ? "READY_FOR_REVIEW" : "NEED_DECISION",
    candidateBranchKeys,
    reason: "Live workspace drift detected; human review required before promotion.",
    conflictingPaths: promo.conflictingPaths,
  };
}

function evaluateJoin(input: WorkflowEvaluateJoinInput): WorkflowEvaluateJoinResult {
  const { joinNode, branchResults, baseManifest, liveManifest, hasDownstreamEdge } = input;
  const verified = branchResults.filter((b) => b.verified);
  const allKeys = branchResults.map((b) => b.branchKey);

  if (joinNode.joinMode === "silent_drop_if_unverified") {
    return verified.length === 0
      ? { decision: "silent_drop", reason: "No verified branch; silently dropping shadow run." }
      : evaluateSingleBranchJoin(input, verified, true);
  }
  if (joinNode.joinMode === "human_compare_pick") {
    return {
      decision: "suspend_human_compare",
      attentionType: "NEED_DECISION",
      candidateBranchKeys: allKeys,
      reason: `Ready for human comparison across ${branchResults.length} branch(es) (${verified.length} verified).`,
    };
  }
  if (verified.length === 0) {
    return {
      decision: "suspend_human_compare",
      attentionType: "NEED_DECISION",
      candidateBranchKeys: allKeys,
      reason: "No verified branch available for merge or promotion.",
    };
  }
  if (joinNode.joinMode === "single_review_promote") {
    return evaluateSingleBranchJoin(input, verified, false);
  }
  if (verified.length < branchResults.length) {
    return {
      decision: "suspend_human_compare",
      attentionType: "NEED_DECISION",
      candidateBranchKeys: allKeys,
      reason: `Auto disjoint merge blocked (${verified.length}/${branchResults.length} branch(es) verified); downgraded to human compare.`,
    };
  }
  const merge = SnapshotMergePolicy.evaluateDisjointMerge({
    baseManifest,
    liveManifest,
    allowReadWriteOverlap: hasDownstreamEdge,
    branches: verified,
  });
  if (!merge.conflictFree) {
    return {
      decision: "suspend_human_compare",
      attentionType: "NEED_DECISION",
      candidateBranchKeys: allKeys,
      reason: `Auto disjoint merge blocked (${merge.reason}); downgraded to human compare.`,
      conflictingPaths: merge.conflictingPaths,
    };
  }
  const snapshotIds = verified.map((b) => b.snapshotId);
  return hasDownstreamEdge
    ? {
        decision: "materialize_merged_snapshot",
        sourceSnapshotIds: snapshotIds,
        mergedManifest: merge.mergedManifest,
        mergedWriteSet: merge.mergedWriteSet,
        mergedReadSet: merge.mergedReadSet,
      }
    : {
        decision: "promote_directly",
        winningSnapshotIds: snapshotIds,
        mergedManifest: merge.mergedManifest,
        mergedWriteSet: merge.mergedWriteSet,
      };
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
    const target = idx.nodeById.get(edge.toNodeId);
    if (!target) return;
    if (target.kind === "task") {
      upsertNodeState(
        nextStates,
        target.nodeId,
        branchKey,
        { status: "pending", snapshotId },
        nowIso,
      );
      effects.push({ kind: "dispatch_task_node", nodeId: target.nodeId, branchKey, snapshotId });
    } else if (target.kind === "verify_gate") {
      upsertNodeState(
        nextStates,
        target.nodeId,
        branchKey,
        { status: "pending", snapshotId },
        nowIso,
      );
      effects.push({ kind: "run_host_verify", nodeId: target.nodeId, branchKey, snapshotId });
    } else if (isBranchSettledAtJoin(idx, nextStates, target.nodeId)) {
      upsertNodeState(nextStates, target.nodeId, "main", { status: "running" }, nowIso);
      effects.push({ kind: "evaluate_join", nodeId: target.nodeId, branchKey: "main" });
    }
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
      const target = idx.nodeById.get(loopEdge.toNodeId);
      const effect: WorkflowEffect =
        target?.kind === "verify_gate"
          ? { kind: "run_host_verify", nodeId: loopEdge.toNodeId, branchKey, snapshotId }
          : {
              kind: "dispatch_task_node",
              nodeId: loopEdge.toNodeId,
              branchKey,
              snapshotId,
              promptFeedback: reason,
            };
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
      ? [{ kind: "evaluate_join", nodeId: downstreamJoin.nodeId, branchKey: "main" }]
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

function advanceAfterNode(input: WorkflowAdvanceInput): WorkflowAdvanceResult {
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

export const WorkflowKernel = Object.freeze({
  makeNodeStateKey,
  makeBounceKey,
  validateBlueprint,
  evaluateVerifyGate,
  evaluateJoin,
  advanceAfterNode,
  resolveCompletedTaskPredecessors,
  isUpstreamWorkflowThread,
  formatUpstreamWorkflowHandoffBlock,
  UPSTREAM_HANDOFF_MAX_CHARS,
});
