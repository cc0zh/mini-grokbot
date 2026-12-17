import type {
  WorkflowBlueprint,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowNodeStatus,
} from "../../contracts/workflow-schemas.js";

export interface WorkflowRuntimeLike {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly edgeBounces: Readonly<Record<string, number>>;
}

export interface WorkflowNodeBox {
  readonly nodeId: string;
  readonly node: WorkflowNode;
  readonly col: number;
  readonly lane: number;
  readonly laneCount: number;
  readonly branchHint: string | null;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WorkflowForwardPath {
  readonly key: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly branchLabel: string | null;
  readonly d: string;
}

export interface WorkflowLoopArc {
  readonly edgeId: string;
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly maxBounces: number;
  readonly conditionLabel: string;
  readonly d: string;
  readonly badgeX: number;
  readonly badgeY: number;
}

export interface WorkflowTopologyLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly WorkflowNodeBox[];
  readonly forwardPaths: readonly WorkflowForwardPath[];
  readonly loopArcs: readonly WorkflowLoopArc[];
}

const NODE_WIDTH = 126;
const NODE_HEIGHT = 48;
const COL_GAP = 28;
const LANE_GAP = 16;
const PAD_X = 12;
const PAD_TOP = 18;
const LOOP_PAD_BOTTOM = 34;

function buildForwardAdjacency(blueprint: WorkflowBlueprint): {
  readonly adj: Map<string, string[]>;
  readonly branchHintByNode: Map<string, string>;
} {
  const adj = new Map<string, string[]>();
  const branchHintByNode = new Map<string, string>();
  for (const n of blueprint.nodes) adj.set(n.nodeId, []);

  for (const edge of blueprint.edges) {
    if (edge.kind === "next") {
      adj.get(edge.fromNodeId)?.push(edge.toNodeId);
    } else if (edge.kind === "fork") {
      const list = adj.get(edge.fromNodeId);
      for (const br of edge.branches) {
        list?.push(br.targetNodeId);
        branchHintByNode.set(br.targetNodeId, br.label || br.branchKey);
      }
    }
  }
  return { adj, branchHintByNode };
}

function propagateBranchHints(
  blueprint: WorkflowBlueprint,
  adj: ReadonlyMap<string, readonly string[]>,
  hints: Map<string, string>,
): void {
  const nodeMap = new Map(blueprint.nodes.map((n) => [n.nodeId, n]));
  for (let pass = 0; pass < blueprint.nodes.length; pass += 1) {
    for (const [fromId, targets] of adj.entries()) {
      const hint = hints.get(fromId);
      if (!hint) continue;
      for (const toId of targets) {
        const targetNode = nodeMap.get(toId);
        if (targetNode && targetNode.kind !== "join" && !hints.has(toId)) {
          hints.set(toId, hint);
        }
      }
    }
  }
}

function computeTopologicalColumns(
  blueprint: WorkflowBlueprint,
  adj: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const colById = new Map<string, number>();
  for (const n of blueprint.nodes) colById.set(n.nodeId, 0);
  const entryCol = colById.get(blueprint.entryNodeId) ?? 0;
  colById.set(blueprint.entryNodeId, entryCol);

  for (let pass = 0; pass < blueprint.nodes.length; pass += 1) {
    for (const [fromId, targets] of adj.entries()) {
      const base = colById.get(fromId) ?? 0;
      for (const toId of targets) {
        const prev = colById.get(toId) ?? 0;
        if (base + 1 > prev) colById.set(toId, base + 1);
      }
    }
  }
  return colById;
}

function buildForwardBezier(from: WorkflowNodeBox, to: WorkflowNodeBox): string {
  const x1 = from.x + from.width;
  const y1 = from.y + from.height / 2;
  const x2 = to.x;
  const y2 = to.y + to.height / 2;
  const cpx = Math.round((x1 + x2) / 2);
  return `M ${x1} ${y1} C ${cpx} ${y1}, ${cpx} ${y2}, ${x2} ${y2}`;
}

export function computeWorkflowLayout(blueprint: WorkflowBlueprint): WorkflowTopologyLayout {
  if (blueprint.nodes.length === 0) {
    return {
      width: 584,
      height: 96,
      nodes: [],
      forwardPaths: [],
      loopArcs: [],
    };
  }

  const { adj, branchHintByNode } = buildForwardAdjacency(blueprint);
  propagateBranchHints(blueprint, adj, branchHintByNode);
  const colById = computeTopologicalColumns(blueprint, adj);

  const byCol = new Map<number, WorkflowNode[]>();
  let maxCol = 0;
  for (const node of blueprint.nodes) {
    const col = colById.get(node.nodeId) ?? 0;
    if (col > maxCol) maxCol = col;
    const bucket = byCol.get(col) ?? [];
    bucket.push(node);
    byCol.set(col, bucket);
  }

  let maxLanes = 1;
  for (const bucket of byCol.values()) {
    if (bucket.length > maxLanes) maxLanes = bucket.length;
  }

  const loopEdges = blueprint.edges.filter((e) => e.kind === "loop");
  const contentHeight = maxLanes * NODE_HEIGHT + Math.max(0, maxLanes - 1) * LANE_GAP;
  const totalHeight = PAD_TOP * 2 + contentHeight + (loopEdges.length > 0 ? LOOP_PAD_BOTTOM : 0);
  const naturalWidth = PAD_X * 2 + (maxCol + 1) * NODE_WIDTH + maxCol * COL_GAP;
  const totalWidth = Math.max(548, naturalWidth);

  const nodes: WorkflowNodeBox[] = [];
  const boxById = new Map<string, WorkflowNodeBox>();

  for (let col = 0; col <= maxCol; col += 1) {
    const bucket = byCol.get(col) ?? [];
    const colHeight = bucket.length * NODE_HEIGHT + Math.max(0, bucket.length - 1) * LANE_GAP;
    const startY = PAD_TOP + (contentHeight - colHeight) / 2;
    const x = PAD_X + col * (NODE_WIDTH + COL_GAP);

    bucket.forEach((node, lane) => {
      const box: WorkflowNodeBox = {
        nodeId: node.nodeId,
        node,
        col,
        lane,
        laneCount: bucket.length,
        branchHint: branchHintByNode.get(node.nodeId) ?? null,
        x: Math.round(x),
        y: Math.round(startY + lane * (NODE_HEIGHT + LANE_GAP)),
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      };
      nodes.push(box);
      boxById.set(node.nodeId, box);
    });
  }

  const forwardPaths: WorkflowForwardPath[] = [];
  for (const edge of blueprint.edges) {
    if (edge.kind === "next") {
      const from = boxById.get(edge.fromNodeId);
      const to = boxById.get(edge.toNodeId);
      if (from && to) {
        forwardPaths.push({
          key: edge.edgeId,
          fromNodeId: from.nodeId,
          toNodeId: to.nodeId,
          branchLabel: null,
          d: buildForwardBezier(from, to),
        });
      }
    } else if (edge.kind === "fork") {
      const from = boxById.get(edge.fromNodeId);
      for (const br of edge.branches) {
        const to = boxById.get(br.targetNodeId);
        if (from && to) {
          forwardPaths.push({
            key: `${edge.edgeId}:${br.branchKey}`,
            fromNodeId: from.nodeId,
            toNodeId: to.nodeId,
            branchLabel: br.label || br.branchKey,
            d: buildForwardBezier(from, to),
          });
        }
      }
    }
  }

  const loopArcs: WorkflowLoopArc[] = loopEdges.flatMap((edge, idx) => {
    if (edge.kind !== "loop") return [];
    const from = boxById.get(edge.fromNodeId);
    const to = boxById.get(edge.toNodeId);
    if (!from || !to) return [];
    const bottomY = Math.max(from.y + from.height, to.y + to.height) + 20 + idx * 10;
    const x1 = from.x + from.width / 2;
    const y1 = from.y + from.height;
    const x2 = to.x + to.width / 2;
    const y2 = to.y + to.height;
    const d = `M ${x1} ${y1} C ${x1} ${bottomY}, ${x2} ${bottomY}, ${x2} ${y2}`;
    return [
      {
        edgeId: edge.edgeId,
        fromNodeId: from.nodeId,
        toNodeId: to.nodeId,
        maxBounces: edge.maxBounces,
        conditionLabel: edge.onCondition === "review_rejected" ? "挑刺打回" : "门禁打回",
        d,
        badgeX: Math.round((x1 + x2) / 2),
        badgeY: Math.round(bottomY - 4),
      },
    ];
  });

  return {
    width: totalWidth,
    height: Math.round(totalHeight),
    nodes,
    forwardPaths,
    loopArcs,
  };
}

export function extractNodeStatesForNode(
  run: WorkflowRuntimeLike,
  nodeId: string,
): WorkflowNodeRuntimeState[] {
  return Object.values(run.nodeStates).filter((st) => st.nodeId === nodeId);
}

const STATUS_PRIORITY: Readonly<Record<WorkflowNodeStatus, number>> = {
  running: 7,
  waiting_human: 6,
  failed: 5,
  passed: 4,
  pending: 3,
  skipped: 2,
  cancelled: 1,
  dropped: 0,
};

export function aggregateNodeDisplayStatus(
  states: readonly WorkflowNodeRuntimeState[],
): WorkflowNodeStatus {
  if (states.length === 0) return "pending";
  let best: WorkflowNodeStatus = "pending";
  let bestRank = -1;
  for (const st of states) {
    const rank = STATUS_PRIORITY[st.status];
    if (rank > bestRank) {
      bestRank = rank;
      best = st.status;
    }
  }
  return best;
}

export function computeBounceSumForEdge(run: WorkflowRuntimeLike, edgeId: string): number {
  let sum = 0;
  for (const [key, count] of Object.entries(run.edgeBounces)) {
    if (key === edgeId || key.startsWith(`${edgeId}__`)) sum += count;
  }
  return sum;
}

export function computeNodeDurationText(
  state: WorkflowNodeRuntimeState | undefined,
): string | null {
  if (!state?.startedAt) return null;
  const startMs = Date.parse(state.startedAt);
  const endMs = state.endedAt ? Date.parse(state.endedAt) : Date.now();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return null;
  const delta = endMs - startMs;
  if (delta < 1000) return `${Math.max(1, Math.round(delta))}ms`;
  return `${(delta / 1000).toFixed(1)}s`;
}
