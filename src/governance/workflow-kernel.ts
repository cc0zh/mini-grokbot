import type { WorkflowEffect, WorkflowRunRecord } from "../contracts/index.js";
import { advanceAfterNode, makeBounceKey, makeNodeStateKey } from "./workflow-advance.js";
import { evaluateJoin, evaluateVerifyGate } from "./workflow-gates.js";
import { validateBlueprint } from "./workflow-graph.js";
import {
  formatUpstreamWorkflowHandoffBlock,
  isUpstreamWorkflowThread,
  resolveCompletedTaskPredecessors,
  UPSTREAM_HANDOFF_MAX_CHARS,
} from "./workflow-predecessors.js";
import { scheduleNode } from "./workflow-scheduling.js";

function interruptWorkflow(
  run: WorkflowRunRecord,
  reason: "stopped_by_user" | "service_restarted",
  updatedAt: string,
) {
  const stoppedByUser = reason === "stopped_by_user";
  const status = stoppedByUser ? ("cancelled" as const) : ("failed" as const);
  const nodeStates = { ...run.nodeStates };
  const retainedSnapshotIds = new Set<string>();
  for (const [key, state] of Object.entries(nodeStates)) {
    if (!stoppedByUser && state.status === "passed" && state.snapshotId)
      retainedSnapshotIds.add(state.snapshotId);
    if (
      state.status === "running" ||
      state.status === "pending" ||
      (stoppedByUser && state.status === "waiting_human")
    ) {
      nodeStates[key] = { ...state, status, errorMessage: reason, endedAt: updatedAt, updatedAt };
    }
  }
  return {
    patch: { runId: run.id, nodeStates, status, stoppedByUser, updatedAt },
    retainedSnapshotIds,
  };
}

// A pending edge records its input snapshot before effects run. Never replace it
// with the workflow root, or resume a subset of an interrupted parallel frontier.
function resumeWorkflow(run: WorkflowRunRecord, available: ReadonlySet<string>, updatedAt: string) {
  if (run.status !== "failed" || run.stoppedByUser) return null;
  const nodeStates = { ...run.nodeStates };
  const effects: WorkflowEffect[] = [];
  for (const [key, state] of Object.entries(nodeStates)) {
    if (state.status !== "failed") continue;
    const node = run.blueprint.nodes.find((n) => n.nodeId === state.nodeId);
    if (!state.snapshotId || !available.has(state.snapshotId)) return null;
    const effect = scheduleNode(node, "resume", state.branchKey, state.snapshotId);
    if (effect.kind === "fail_run") return null;
    nodeStates[key] = { ...state, status: "pending", errorMessage: null, endedAt: null, updatedAt };
    effects.push(effect);
  }
  if (!effects.length) return null;
  return {
    patch: {
      runId: run.id,
      status: "running" as const,
      stoppedByUser: false,
      nodeStates,
      updatedAt,
    },
    effects,
  };
}

export const WorkflowKernel = Object.freeze({
  interruptWorkflow,
  resumeWorkflow,
  scheduleNode,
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
