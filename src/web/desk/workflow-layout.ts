import type {
  WorkflowBranchCompareItem,
  WorkflowEdge,
  WorkflowForkBranch,
  WorkflowLoopEdge,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowNodeStatus,
  WorkflowRunSummary,
} from "../../contracts/index.js";

export interface BranchFileDiffSelection {
  topicId: string;
  snapshotId: string;
  branchKey: string;
  branchLabel: string;
  path: string;
}

export type VerifyBadgeStatus = "passed" | "failed" | "running" | "pending";

export interface WorkflowLoopBadge {
  readonly edgeId: string;
  readonly bounces: number;
  readonly maxBounces: number;
}

export interface WorkflowLayoutNode {
  readonly node: WorkflowNode;
  readonly nodeId: string;
  readonly branchKey: string;
  readonly column: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly status: WorkflowNodeStatus;
  readonly state: WorkflowNodeRuntimeState | null;
  readonly verifyStatus: VerifyBadgeStatus | null;
  readonly loopBadge: WorkflowLoopBadge | null;
  readonly subagentCount: number;
}

export interface WorkflowLaneLayout {
  readonly branchKey: string;
  readonly label: string;
  readonly laneIndex: number;
  readonly isForkBranch: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly WorkflowLayoutNode[];
  readonly compareItem: WorkflowBranchCompareItem | null;
}

export interface WorkflowLayoutEdge {
  readonly id: string;
  readonly kind: WorkflowEdge["kind"];
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly branchKey: string;
  readonly path: string;
  readonly active: boolean;
  readonly passed: boolean;
  readonly bounceCount: number;
  readonly maxBounces: number | null;
  readonly labelX: number | null;
  readonly labelY: number | null;
}

export interface WorkflowTopologyLayout {
  readonly width: number;
  readonly height: number;
  readonly columnCount: number;
  readonly hasFork: boolean;
  readonly lanes: readonly WorkflowLaneLayout[];
  readonly trunkNodes: readonly WorkflowLayoutNode[];
  readonly edges: readonly WorkflowLayoutEdge[];
  readonly primaryJoinNodeId: string | null;
}

const NODE_W = 180;
const NODE_H = 78;
const COL_GAP = 54;
const COL_STEP = NODE_W + COL_GAP;
const LANE_HEADER_H = 26;
const LANE_PAD_X = 12;
const LANE_PAD_BOTTOM = 10;
const LANE_GAP = 16;
const LANE_H = LANE_HEADER_H + NODE_H + LANE_PAD_BOTTOM;
const ROW_STEP = LANE_H + LANE_GAP;
const PAD_X = 18;
const PAD_Y = 14;
const LOOP_TRACK_GAP = 24;

function pushAdjacency(map: Map<string, string[]>, from: string, to: string): void {
  const list = map.get(from);
  if (list) list.push(to);
  else map.set(from, [to]);
}

function buildForwardGraph(run: WorkflowRunSummary): {
  fwdAdj: Map<string, string[]>;
  forkBranches: WorkflowForkBranch[];
  loopEdges: WorkflowLoopEdge[];
  joinIds: Set<string>;
} {
  const fwdAdj = new Map<string, string[]>();
  const forkBranches: WorkflowForkBranch[] = [];
  const seenBranch = new Set<string>();
  const loopEdges: WorkflowLoopEdge[] = [];
  const joinIds = new Set<string>();

  for (const node of run.blueprint.nodes) {
    if (node.kind === "join") joinIds.add(node.nodeId);
  }
  for (const edge of run.blueprint.edges) {
    if (edge.kind === "next") {
      pushAdjacency(fwdAdj, edge.fromNodeId, edge.toNodeId);
    } else if (edge.kind === "fork") {
      for (const br of edge.branches) {
        pushAdjacency(fwdAdj, edge.fromNodeId, br.targetNodeId);
        if (!seenBranch.has(br.branchKey)) {
          seenBranch.add(br.branchKey);
          forkBranches.push(br);
        }
      }
    } else {
      loopEdges.push(edge);
    }
  }
  return { fwdAdj, forkBranches, loopEdges, joinIds };
}

function computeColumns(
  nodes: readonly WorkflowNode[],
  entryNodeId: string,
  fwdAdj: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const inDegree = new Map<string, number>();
  const col = new Map<string, number>();
  for (const node of nodes) {
    inDegree.set(node.nodeId, 0);
    col.set(node.nodeId, 0);
  }
  for (const targets of fwdAdj.values()) {
    for (const target of targets) {
      if (inDegree.has(target)) {
        inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
      }
    }
  }
  const queue: string[] = [];
  if (inDegree.get(entryNodeId) === 0) queue.push(entryNodeId);
  for (const [nodeId, deg] of inDegree.entries()) {
    if (deg === 0 && nodeId !== entryNodeId) queue.push(nodeId);
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head] as string;
    head += 1;
    const curCol = col.get(cur) ?? 0;
    for (const next of fwdAdj.get(cur) ?? []) {
      const nextCol = Math.max(col.get(next) ?? 0, curCol + 1);
      col.set(next, nextCol);
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  return col;
}

function assignNodeBranches(
  forkBranches: readonly WorkflowForkBranch[],
  fwdAdj: ReadonlyMap<string, readonly string[]>,
  joinIds: ReadonlySet<string>,
): Map<string, string> {
  const claims = new Map<string, Set<string>>();
  for (const branch of forkBranches) {
    const visited = new Set<string>();
    const queue: string[] = [branch.targetNodeId];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head] as string;
      head += 1;
      if (visited.has(cur) || joinIds.has(cur)) continue;
      visited.add(cur);
      const owners = claims.get(cur) ?? new Set<string>();
      owners.add(branch.branchKey);
      claims.set(cur, owners);
      for (const next of fwdAdj.get(cur) ?? []) {
        if (!visited.has(next) && !joinIds.has(next)) queue.push(next);
      }
    }
  }
  const nodeBranch = new Map<string, string>();
  for (const [nodeId, owners] of claims.entries()) {
    if (owners.size === 1) {
      const [only] = owners;
      if (only) nodeBranch.set(nodeId, only);
    }
  }
  return nodeBranch;
}

function resolveNodeRuntimeState(
  nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>,
  nodeId: string,
  branchKey: string,
): WorkflowNodeRuntimeState | null {
  if (branchKey !== "main") {
    const scoped = nodeStates[`${branchKey}:${nodeId}`];
    if (scoped) return scoped;
  }
  const direct = nodeStates[nodeId];
  if (direct && (branchKey === "main" || direct.branchKey === branchKey)) return direct;
  for (const state of Object.values(nodeStates)) {
    if (state.nodeId === nodeId && state.branchKey === branchKey) return state;
  }
  return direct ?? null;
}

function resolveVerifyBadgeStatus(
  node: WorkflowNode,
  state: WorkflowNodeRuntimeState | null,
  compareItem: WorkflowBranchCompareItem | null,
): VerifyBadgeStatus | null {
  if (node.kind !== "verify_gate") return null;
  const status = state?.status;
  if (status === "passed") return "passed";
  if (status === "failed" || status === "dropped") return "failed";
  if (status === "running") return "running";
  if (compareItem?.verifyStatus === "passed") return "passed";
  if (compareItem?.verifyStatus === "failed") return "failed";
  return "pending";
}

function resolveBounceCount(
  edgeBounces: Readonly<Record<string, number>>,
  edgeId: string,
  branchKey: string,
): number {
  if (branchKey !== "main") {
    const scoped = edgeBounces[`${branchKey}:${edgeId}`];
    if (typeof scoped === "number") return scoped;
  }
  return edgeBounces[edgeId] ?? 0;
}

function resolveLoopBadge(
  nodeId: string,
  branchKey: string,
  state: WorkflowNodeRuntimeState | null,
  loopEdges: readonly WorkflowLoopEdge[],
  edgeBounces: Readonly<Record<string, number>>,
): WorkflowLoopBadge | null {
  const outgoing = loopEdges.find((e) => e.fromNodeId === nodeId);
  if (outgoing) {
    const bounces = Math.max(
      resolveBounceCount(edgeBounces, outgoing.edgeId, branchKey),
      state?.bounceCount ?? 0,
    );
    return { edgeId: outgoing.edgeId, bounces, maxBounces: outgoing.maxBounces };
  }
  if ((state?.bounceCount ?? 0) > 0) {
    const incoming = loopEdges.find((e) => e.toNodeId === nodeId);
    const bounces = state?.bounceCount ?? 0;
    return {
      edgeId: incoming?.edgeId ?? nodeId,
      bounces,
      maxBounces: incoming?.maxBounces ?? bounces,
    };
  }
  return null;
}

function makeLayoutNode(
  node: WorkflowNode,
  branchKey: string,
  column: number,
  x: number,
  y: number,
  run: WorkflowRunSummary,
  loopEdges: readonly WorkflowLoopEdge[],
  compareByBranch: ReadonlyMap<string, WorkflowBranchCompareItem>,
): WorkflowLayoutNode {
  const state = resolveNodeRuntimeState(run.nodeStates, node.nodeId, branchKey);
  const compareItem = compareByBranch.get(branchKey) ?? null;
  return {
    node,
    nodeId: node.nodeId,
    branchKey,
    column,
    x,
    y,
    width: NODE_W,
    height: NODE_H,
    status: state?.status ?? "pending",
    state,
    verifyStatus: resolveVerifyBadgeStatus(node, state, compareItem),
    loopBadge: resolveLoopBadge(node.nodeId, branchKey, state, loopEdges, run.edgeBounces),
    subagentCount: state?.subagentCount ?? 0,
  };
}

function buildForwardPath(src: WorkflowLayoutNode, dst: WorkflowLayoutNode): string {
  const x1 = src.x + src.width;
  const y1 = src.y + src.height / 2;
  const x2 = dst.x;
  const y2 = dst.y + dst.height / 2;
  const dx = Math.max(24, Math.abs(x2 - x1) * 0.52);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function buildLoopPath(
  src: WorkflowLayoutNode,
  dst: WorkflowLayoutNode,
  railY: number,
): { path: string; labelX: number; labelY: number } {
  const x1 = src.x + src.width / 2;
  const y1 = src.y + src.height;
  const x2 = dst.x + dst.width / 2;
  const y2 = dst.y + dst.height + 4;
  const r = 10;
  const dir = x2 <= x1 ? -1 : 1;
  const path = [
    `M ${x1} ${y1}`,
    `L ${x1} ${railY - r}`,
    `Q ${x1} ${railY} ${x1 + dir * r} ${railY}`,
    `L ${x2 - dir * r} ${railY}`,
    `Q ${x2} ${railY} ${x2} ${railY - r}`,
    `L ${x2} ${y2}`,
  ].join(" ");
  return { path, labelX: (x1 + x2) / 2, labelY: railY - 5 };
}

function buildLayoutEdges(
  run: WorkflowRunSummary,
  nodeMap: ReadonlyMap<string, WorkflowLayoutNode>,
  contentBottom: number,
): WorkflowLayoutEdge[] {
  const result: WorkflowLayoutEdge[] = [];
  let loopIdx = 0;

  for (const edge of run.blueprint.edges) {
    if (edge.kind === "fork") {
      const src = nodeMap.get(edge.fromNodeId);
      if (!src) continue;
      for (const br of edge.branches) {
        const dst = nodeMap.get(br.targetNodeId);
        if (!dst) continue;
        result.push({
          id: `${edge.edgeId}:${br.branchKey}`,
          kind: "fork",
          fromNodeId: src.nodeId,
          toNodeId: dst.nodeId,
          branchKey: br.branchKey,
          path: buildForwardPath(src, dst),
          active: dst.status === "running",
          passed: src.status === "passed" && dst.status !== "pending",
          bounceCount: 0,
          maxBounces: null,
          labelX: null,
          labelY: null,
        });
      }
    } else if (edge.kind === "next") {
      const src = nodeMap.get(edge.fromNodeId);
      const dst = nodeMap.get(edge.toNodeId);
      if (!src || !dst) continue;
      result.push({
        id: edge.edgeId,
        kind: "next",
        fromNodeId: src.nodeId,
        toNodeId: dst.nodeId,
        branchKey: src.branchKey,
        path: buildForwardPath(src, dst),
        active: dst.status === "running",
        passed: src.status === "passed",
        bounceCount: 0,
        maxBounces: null,
        labelX: null,
        labelY: null,
      });
    } else {
      const src = nodeMap.get(edge.fromNodeId);
      const dst = nodeMap.get(edge.toNodeId);
      if (!src || !dst) continue;
      const railY = contentBottom + 18 + loopIdx * LOOP_TRACK_GAP;
      loopIdx += 1;
      const loopGeom = buildLoopPath(src, dst, railY);
      const bounceCount = resolveBounceCount(run.edgeBounces, edge.edgeId, src.branchKey);
      result.push({
        id: edge.edgeId,
        kind: "loop",
        fromNodeId: src.nodeId,
        toNodeId: dst.nodeId,
        branchKey: src.branchKey,
        path: loopGeom.path,
        active: bounceCount > 0,
        passed: false,
        bounceCount,
        maxBounces: edge.maxBounces,
        labelX: loopGeom.labelX,
        labelY: loopGeom.labelY,
      });
    }
  }
  return result;
}

function buildForkLanesAndTrunk(
  run: WorkflowRunSummary,
  forkBranches: readonly WorkflowForkBranch[],
  colByNode: ReadonlyMap<string, number>,
  nodeBranch: ReadonlyMap<string, string>,
  loopEdges: readonly WorkflowLoopEdge[],
  compareByBranch: ReadonlyMap<string, WorkflowBranchCompareItem>,
): {
  lanes: WorkflowLaneLayout[];
  trunkNodes: WorkflowLayoutNode[];
  nodeMap: Map<string, WorkflowLayoutNode>;
  contentBottom: number;
} {
  const nodeMap = new Map<string, WorkflowLayoutNode>();
  const forkNodeCols: number[] = [];
  for (const node of run.blueprint.nodes) {
    if (nodeBranch.has(node.nodeId)) {
      forkNodeCols.push(colByNode.get(node.nodeId) ?? 1);
    }
  }
  const minForkCol = forkNodeCols.length > 0 ? Math.min(...forkNodeCols) : 1;
  const maxForkCol = forkNodeCols.length > 0 ? Math.max(...forkNodeCols) : 1;
  const laneX = PAD_X + minForkCol * COL_STEP - LANE_PAD_X;
  const laneWidth = (maxForkCol - minForkCol) * COL_STEP + NODE_W + LANE_PAD_X * 2;

  const lanes: WorkflowLaneLayout[] = forkBranches.map((br, idx) => {
    const laneY = PAD_Y + idx * ROW_STEP;
    const laneNodes: WorkflowLayoutNode[] = [];
    for (const node of run.blueprint.nodes) {
      if (nodeBranch.get(node.nodeId) !== br.branchKey) continue;
      const col = colByNode.get(node.nodeId) ?? minForkCol;
      const item = makeLayoutNode(
        node,
        br.branchKey,
        col,
        PAD_X + col * COL_STEP,
        laneY + LANE_HEADER_H,
        run,
        loopEdges,
        compareByBranch,
      );
      laneNodes.push(item);
      nodeMap.set(node.nodeId, item);
    }
    laneNodes.sort((a, b) => a.column - b.column);
    return {
      branchKey: br.branchKey,
      label: br.label,
      laneIndex: idx,
      isForkBranch: true,
      x: laneX,
      y: laneY,
      width: laneWidth,
      height: LANE_H,
      nodes: laneNodes,
      compareItem: compareByBranch.get(br.branchKey) ?? null,
    };
  });

  const trunkY = Math.round(PAD_Y + LANE_HEADER_H + ((forkBranches.length - 1) * ROW_STEP) / 2);
  const trunkNodes: WorkflowLayoutNode[] = [];
  for (const node of run.blueprint.nodes) {
    if (nodeBranch.has(node.nodeId)) continue;
    const col = colByNode.get(node.nodeId) ?? 0;
    const item = makeLayoutNode(
      node,
      "main",
      col,
      PAD_X + col * COL_STEP,
      trunkY,
      run,
      loopEdges,
      compareByBranch,
    );
    trunkNodes.push(item);
    nodeMap.set(node.nodeId, item);
  }
  trunkNodes.sort((a, b) => a.column - b.column);
  const contentBottom = PAD_Y + (forkBranches.length - 1) * ROW_STEP + LANE_H;
  return { lanes, trunkNodes, nodeMap, contentBottom };
}

function buildLinearMainLane(
  run: WorkflowRunSummary,
  colByNode: ReadonlyMap<string, number>,
  columnCount: number,
  loopEdges: readonly WorkflowLoopEdge[],
  compareByBranch: ReadonlyMap<string, WorkflowBranchCompareItem>,
): {
  lanes: WorkflowLaneLayout[];
  trunkNodes: WorkflowLayoutNode[];
  nodeMap: Map<string, WorkflowLayoutNode>;
  contentBottom: number;
} {
  const nodeMap = new Map<string, WorkflowLayoutNode>();
  const laneNodes: WorkflowLayoutNode[] = [];
  const laneY = PAD_Y;
  for (const node of run.blueprint.nodes) {
    const col = colByNode.get(node.nodeId) ?? 0;
    const item = makeLayoutNode(
      node,
      "main",
      col,
      PAD_X + col * COL_STEP,
      laneY + 10,
      run,
      loopEdges,
      compareByBranch,
    );
    laneNodes.push(item);
    nodeMap.set(node.nodeId, item);
  }
  laneNodes.sort((a, b) => a.column - b.column);
  const laneHeight = NODE_H + 20;
  const lane: WorkflowLaneLayout = {
    branchKey: "main",
    label: "主流程",
    laneIndex: 0,
    isForkBranch: false,
    x: PAD_X - 8,
    y: laneY,
    width: Math.max(0, columnCount - 1) * COL_STEP + NODE_W + 16,
    height: laneHeight,
    nodes: laneNodes,
    compareItem: compareByBranch.get("main") ?? run.branches[0] ?? null,
  };
  return {
    lanes: [lane],
    trunkNodes: [],
    nodeMap,
    contentBottom: laneY + laneHeight,
  };
}

export function computeWorkflowLayout(run: WorkflowRunSummary): WorkflowTopologyLayout {
  const { fwdAdj, forkBranches, loopEdges, joinIds } = buildForwardGraph(run);
  const colByNode = computeColumns(run.blueprint.nodes, run.blueprint.entryNodeId, fwdAdj);
  const maxCol = Math.max(0, ...colByNode.values());
  const columnCount = maxCol + 1;
  const compareByBranch = new Map<string, WorkflowBranchCompareItem>(
    run.branches.map((br) => [br.branchKey, br]),
  );

  const hasFork = forkBranches.length > 0;
  const placed = hasFork
    ? buildForkLanesAndTrunk(
        run,
        forkBranches,
        colByNode,
        assignNodeBranches(forkBranches, fwdAdj, joinIds),
        loopEdges,
        compareByBranch,
      )
    : buildLinearMainLane(run, colByNode, columnCount, loopEdges, compareByBranch);

  const edges = buildLayoutEdges(run, placed.nodeMap, placed.contentBottom);
  const loopExtra = loopEdges.length > 0 ? 22 + loopEdges.length * LOOP_TRACK_GAP : PAD_Y;
  const width = PAD_X * 2 + Math.max(0, columnCount - 1) * COL_STEP + NODE_W;
  const height = placed.contentBottom + loopExtra;
  const primaryJoin = run.blueprint.nodes.find((n) => n.kind === "join")?.nodeId ?? null;

  return {
    width,
    height,
    columnCount,
    hasFork,
    lanes: placed.lanes,
    trunkNodes: placed.trunkNodes,
    edges,
    primaryJoinNodeId: primaryJoin,
  };
}

export function formatDurationMs(durationMs: number): string {
  const safe = Math.max(0, Math.round(durationMs));
  if (safe < 1000) return `${safe} ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)} s`;
  const mins = Math.floor(safe / 60_000);
  const secs = Math.round((safe % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function extractVerifyExitLabel(
  verifyStatus: WorkflowBranchCompareItem["verifyStatus"],
  verifySummary: string,
  verifyReceiptId: string | null,
): string {
  const match = /(?:exit(?:[\s_-]*code)?|退出码)\s*[:=]?\s*(-?\d+)/i.exec(verifySummary);
  if (match?.[1]) return `exit ${match[1]}`;
  if (verifyStatus === "passed") return verifyReceiptId ? "exit 0" : "已通过";
  if (verifyStatus === "failed") return "exit != 0";
  if (verifyStatus === "skipped") return "已跳过";
  return "待实证";
}
