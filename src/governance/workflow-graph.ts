import {
  type CapabilityPackId,
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  MAX_WORKFLOW_NODES,
  normalizeWorkspaceRelPath,
  type WorkflowBlueprint,
  type WorkflowForkEdge,
  type WorkflowLoopEdge,
  type WorkflowNextEdge,
  type WorkflowNode,
  type WorkflowValidationError,
  type WorkflowValidationResult,
  type WorkflowVerifyGateNode,
} from "../contracts/index.js";
import { canonicalizeExecArgv } from "./exec-argv.js";
import { canSchedule } from "./workflow-scheduling.js";
import { validateBlueprintAgentAndSandboxConstraints } from "./workflow-yaml.js";

function pushAdj(map: Map<string, string[]>, from: string, to: string): void {
  const list = map.get(from);
  if (list) {
    list.push(to);
  } else {
    map.set(from, [to]);
  }
}

export function collectReachable(
  starts: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
  stopIds?: ReadonlySet<string>,
): Set<string> {
  const visited = new Set<string>(starts);
  const queue = [...visited];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head] as string;
    head += 1;
    if (stopIds?.has(cur)) continue;
    const targets = adj.get(cur);
    targets?.forEach((next) => {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    });
  }
  return visited;
}

export interface IndexedBlueprint {
  readonly autoPromoteOnVerify: boolean;
  readonly nodeById: Map<string, WorkflowNode>;
  readonly fwdAdj: Map<string, string[]>;
  readonly revAdj: Map<string, string[]>;
  readonly nextEdges: WorkflowNextEdge[];
  readonly forkEdges: WorkflowForkEdge[];
  readonly loopEdges: WorkflowLoopEdge[];
}

export function indexBlueprint(blueprint: WorkflowBlueprint): IndexedBlueprint {
  const nodeById = new Map<string, WorkflowNode>();
  const fwdAdj = new Map<string, string[]>();
  const revAdj = new Map<string, string[]>();
  const nextEdges: WorkflowNextEdge[] = [];
  const forkEdges: WorkflowForkEdge[] = [];
  const loopEdges: WorkflowLoopEdge[] = [];

  blueprint.nodes.forEach((node) => {
    if (!nodeById.has(node.nodeId)) nodeById.set(node.nodeId, node);
  });
  blueprint.edges.forEach((edge) => {
    if (edge.kind === "next") {
      nextEdges.push(edge);
      pushAdj(fwdAdj, edge.fromNodeId, edge.toNodeId);
      pushAdj(revAdj, edge.toNodeId, edge.fromNodeId);
    } else if (edge.kind === "fork") {
      forkEdges.push(edge);
      edge.branches.forEach((br) => {
        pushAdj(fwdAdj, edge.fromNodeId, br.targetNodeId);
        pushAdj(revAdj, br.targetNodeId, edge.fromNodeId);
      });
    } else {
      loopEdges.push(edge);
    }
  });
  return {
    autoPromoteOnVerify: Boolean(blueprint.autoPromoteOnVerify),
    nodeById,
    fwdAdj,
    revAdj,
    nextEdges,
    forkEdges,
    loopEdges,
  };
}

function validateVerifyGateNode(
  node: WorkflowVerifyGateNode,
  errors: WorkflowValidationError[],
): void {
  if (node.gate.kind === "script_exit_zero") {
    const parsed = canonicalizeExecArgv(node.gate.command, node.gate.args);
    if (!parsed.ok) {
      errors.push({ code: "invalid_verify_command", message: parsed.message, nodeId: node.nodeId });
    }
    return;
  }
  if (node.gate.kind === "files_exist") {
    node.gate.paths.forEach((rel) => {
      const norm = normalizeWorkspaceRelPath(rel);
      if (!norm.ok) {
        errors.push({
          code: "invalid_verify_path",
          message: `Invalid verify_gate path "${rel}": ${norm.code}`,
          nodeId: node.nodeId,
        });
      }
    });
  }
}

function validateStructure(
  blueprint: WorkflowBlueprint,
  topicPacks: ReadonlySet<CapabilityPackId> | null,
  errors: WorkflowValidationError[],
): Map<string, WorkflowNode> {
  const nodeById = new Map<string, WorkflowNode>();
  if (blueprint.nodes.length === 0) {
    errors.push({ code: "empty_nodes", message: "Blueprint must contain at least one node." });
  }
  if (blueprint.nodes.length > MAX_WORKFLOW_NODES) {
    errors.push({
      code: "too_many_nodes",
      message: `Blueprint exceeds MAX_WORKFLOW_NODES (${MAX_WORKFLOW_NODES}).`,
    });
  }
  blueprint.nodes.forEach((node) => {
    if (nodeById.has(node.nodeId)) {
      errors.push({
        code: "duplicate_node_id",
        message: `Duplicate nodeId "${node.nodeId}".`,
        nodeId: node.nodeId,
      });
    } else {
      nodeById.set(node.nodeId, node);
    }
    if (node.kind === "verify_gate") validateVerifyGateNode(node, errors);
    if (node.kind === "task" && topicPacks) {
      node.capabilityPacks?.forEach((pack) => {
        if (!topicPacks.has(pack)) {
          errors.push({
            code: "capability_pack_not_allowed",
            message: `Node "${node.nodeId}" requests disallowed capability pack "${pack}".`,
            nodeId: node.nodeId,
          });
        }
      });
    }
  });
  const entry = nodeById.get(blueprint.entryNodeId);
  if (entry && !canSchedule(entry, "entry")) {
    errors.push({
      code: "invalid_blueprint_syntax",
      nodeId: entry.nodeId,
      message: `Entry node "${entry.nodeId}" cannot be scheduled without predecessors.`,
    });
  }
  if (!entry) {
    errors.push({
      code: "missing_entry_node",
      message: `entryNodeId "${blueprint.entryNodeId}" does not exist.`,
      nodeId: blueprint.entryNodeId,
    });
  }
  return nodeById;
}

function validateForkEdge(
  edge: WorkflowForkEdge,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  errors: WorkflowValidationError[],
): void {
  if (edge.branches.length < 2 || edge.branches.length > MAX_FORK_BRANCHES) {
    errors.push({
      code: "invalid_fork_branches",
      message: `Fork edge "${edge.edgeId}" must declare 2..${MAX_FORK_BRANCHES} branches.`,
      edgeId: edge.edgeId,
    });
  }
  const seenKeys = new Set<string>();
  edge.branches.forEach((br) => {
    if (seenKeys.has(br.branchKey)) {
      errors.push({
        code: "duplicate_branch_key",
        message: `Duplicate branchKey "${br.branchKey}" on fork edge "${edge.edgeId}".`,
        edgeId: edge.edgeId,
      });
    }
    seenKeys.add(br.branchKey);
    const target = nodeById.get(br.targetNodeId);
    if (target && !canSchedule(target, "fork")) {
      errors.push({
        code: "invalid_fork_branches",
        edgeId: edge.edgeId,
        nodeId: target.nodeId,
        message: `Fork branch "${br.branchKey}" requires a task target.`,
      });
    }
    if (!target) {
      errors.push({
        code: "dangling_edge_node",
        message: `Fork branch "${br.branchKey}" targets missing node "${br.targetNodeId}".`,
        edgeId: edge.edgeId,
      });
    }
  });
}

function validateEdges(
  blueprint: WorkflowBlueprint,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  errors: WorkflowValidationError[],
): void {
  const edgeIds = new Set<string>();
  blueprint.edges.forEach((edge) => {
    if (edgeIds.has(edge.edgeId)) {
      errors.push({
        code: "duplicate_edge_id",
        message: `Duplicate edgeId "${edge.edgeId}".`,
        edgeId: edge.edgeId,
      });
    }
    edgeIds.add(edge.edgeId);
    if (!nodeById.has(edge.fromNodeId)) {
      errors.push({
        code: "dangling_edge_node",
        message: `Edge "${edge.edgeId}" references missing fromNodeId "${edge.fromNodeId}".`,
        edgeId: edge.edgeId,
      });
    }
    if (edge.kind === "fork") {
      validateForkEdge(edge, nodeById, errors);
      return;
    }
    const target = nodeById.get(edge.toNodeId);
    if (target && !canSchedule(target, edge.kind)) {
      errors.push({
        code: "invalid_blueprint_syntax",
        edgeId: edge.edgeId,
        nodeId: target.nodeId,
        message: `Invalid ${edge.kind} target "${target.nodeId}".`,
      });
    }
    if (!target) {
      errors.push({
        code: "dangling_edge_node",
        message: `Edge "${edge.edgeId}" targets missing node "${edge.toNodeId}".`,
        edgeId: edge.edgeId,
      });
    }
    if (
      edge.kind === "loop" &&
      ![
        Number.isInteger(edge.maxBounces),
        edge.maxBounces >= 1,
        edge.maxBounces <= MAX_LOOP_BOUNCES,
      ].every(Boolean)
    ) {
      errors.push({
        code: "unbounded_cycle",
        message: `Loop edge "${edge.edgeId}" maxBounces must be in 1..${MAX_LOOP_BOUNCES}.`,
        edgeId: edge.edgeId,
      });
    }
  });
}

function hasForwardCycle(idx: IndexedBlueprint): boolean {
  const inDegree = new Map<string, number>();
  idx.nodeById.forEach((_node, nodeId) => {
    inDegree.set(nodeId, 0);
  });
  idx.fwdAdj.forEach((targets) => {
    targets.forEach((target) => {
      if (inDegree.has(target)) inDegree.set(target, (inDegree.get(target) as number) + 1);
    });
  });
  const queue: string[] = [];
  inDegree.forEach((deg, nodeId) => {
    if (deg === 0) queue.push(nodeId);
  });
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head] as string;
    head += 1;
    idx.fwdAdj.get(cur)?.forEach((target) => {
      const nextDeg = (inDegree.get(target) as number) - 1;
      inDegree.set(target, nextDeg);
      if (nextDeg === 0) queue.push(target);
    });
  }
  return head < idx.nodeById.size;
}

function validateForkJoinTopology(idx: IndexedBlueprint, errors: WorkflowValidationError[]): void {
  const branchAdj = new Map<string, string[]>();
  idx.fwdAdj.forEach((targets, from) => {
    branchAdj.set(from, [...targets]);
  });
  idx.loopEdges.forEach((loop) => {
    pushAdj(branchAdj, loop.fromNodeId, loop.toNodeId);
  });
  const joinIds = new Set<string>(
    [...idx.nodeById.values()].filter((n) => n.kind === "join").map((n) => n.nodeId),
  );

  idx.forkEdges.forEach((fork) => {
    const forkAncestors = collectReachable([fork.fromNodeId], idx.revAdj);
    const forkDescendants = collectReachable(
      fork.branches.map((b) => b.targetNodeId),
      idx.fwdAdj,
    );
    forkDescendants.forEach((joinId) => {
      if (!joinIds.has(joinId)) return;
      const joinDownstream = collectReachable([joinId], idx.fwdAdj);
      const forbiddenTargets = collectReachable([joinId], idx.revAdj);
      forbiddenTargets.delete(joinId);
      forkAncestors.forEach((a) => {
        forbiddenTargets.add(a);
      });
      idx.loopEdges.forEach((loop) => {
        if (joinDownstream.has(loop.fromNodeId) && forbiddenTargets.has(loop.toNodeId)) {
          errors.push({
            code: "loop_crosses_fork_join",
            message: `Loop edge "${loop.edgeId}" crosses join "${joinId}" back across fork "${fork.edgeId}".`,
            edgeId: loop.edgeId,
            nodeId: loop.toNodeId,
          });
        }
      });
    });

    const slotOwners = new Map<string, string>();
    fork.branches.forEach((branch) => {
      const subNodes = collectReachable([branch.targetNodeId], branchAdj, joinIds);
      const branchSlots = new Set<string>();
      subNodes.forEach((nid) => {
        const node = idx.nodeById.get(nid);
        if (node?.kind === "task" && node.sessionSlot) branchSlots.add(node.sessionSlot);
      });
      branchSlots.forEach((slot) => {
        const owner = slotOwners.get(slot);
        if (owner && owner !== branch.branchKey) {
          errors.push({
            code: "concurrent_session_slot_conflict",
            message: `Concurrent branches "${owner}" and "${branch.branchKey}" share sessionSlot "${slot}".`,
            edgeId: fork.edgeId,
          });
        } else {
          slotOwners.set(slot, branch.branchKey);
        }
      });
    });
  });
}

export function validateBlueprint(
  blueprint: WorkflowBlueprint,
  topicCapabilityPacks?: readonly CapabilityPackId[],
): WorkflowValidationResult {
  const errors: WorkflowValidationError[] = [];
  const topicPacks = topicCapabilityPacks ? new Set(topicCapabilityPacks) : null;
  const nodeById = validateStructure(blueprint, topicPacks, errors);
  validateBlueprintAgentAndSandboxConstraints(blueprint, errors);
  validateEdges(blueprint, nodeById, errors);
  const idx = indexBlueprint(blueprint);
  if (hasForwardCycle(idx)) {
    errors.push({
      code: "unbounded_cycle",
      message: "Blueprint contains a directed cycle in non-loop edges.",
    });
  }
  validateForkJoinTopology(idx, errors);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
