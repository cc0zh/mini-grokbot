import {
  normalizeWorkspaceRelPath,
  TREE_HASH_EXEC_TOOL_SET,
  type WorkflowEvaluateJoinInput,
  type WorkflowEvaluateJoinResult,
  type WorkflowVerifyGateEvalInput,
  type WorkflowVerifyGateEvalResult,
  type WorkflowVerifyGatePredicate,
  type WorkflowVerifyGateReceiptInput,
} from "../contracts/index.js";
import { canonicalizeExecArgv } from "./exec-argv.js";
import { SnapshotMergePolicy } from "./snapshot-policy.js";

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

export function evaluateVerifyGate(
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

export function evaluateJoin(input: WorkflowEvaluateJoinInput): WorkflowEvaluateJoinResult {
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
