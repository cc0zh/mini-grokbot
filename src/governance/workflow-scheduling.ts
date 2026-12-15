import type { WorkflowEffect, WorkflowNode } from "../contracts/index.js";

type Route = "entry" | "next" | "fork" | "loop" | "resume";

// A join needs its incoming barrier. A fork creates a worker for each branch.
export function canSchedule(node: WorkflowNode, route: Route): boolean {
  switch (node.kind) {
    case "task":
      return true;
    case "verify_gate":
      return route !== "fork";
    case "join":
      return route === "next";
  }
}

export function scheduleNode(
  node: WorkflowNode | undefined,
  route: Route,
  branchKey: string,
  snapshotId: string | null,
  prompt?: string,
): WorkflowEffect {
  if (!node || !canSchedule(node, route)) {
    return {
      kind: "fail_run",
      reason: `Unschedulable ${route} target: ${node?.nodeId ?? "missing"}`,
    };
  }
  const nodeId = node.nodeId;
  switch (node.kind) {
    case "task":
      return {
        kind: "dispatch_task_node",
        nodeId,
        branchKey,
        snapshotId,
        ...(prompt === undefined
          ? {}
          : route === "loop"
            ? { promptFeedback: prompt }
            : { promptOverride: prompt }),
      };
    case "verify_gate":
      return { kind: "run_host_verify", nodeId, branchKey, snapshotId };
    case "join":
      return { kind: "evaluate_join", nodeId, branchKey: "main" };
  }
}
