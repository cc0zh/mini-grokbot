import type { AgentType } from "../contracts/agent-primitives.js";
import { escapeXmlAttr } from "../contracts/domain.js";
import type {
  WorkflowBlueprint,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowTaskNode,
} from "../contracts/workflow-schemas.js";

export const UPSTREAM_HANDOFF_MAX_CHARS = 3_200;
const MAX_HANDOFF_SUMMARY_CHARS = 360;
const MAX_HANDOFF_FILES_PER_NODE = 16;
const MAX_HANDOFF_RECEIPTS_PER_NODE = 8;
const MAX_ANCHOR_ARG_CHARS = 48;

const HANDOFF_OPEN =
  '<upstream-workflow-handoff note="以下为上游已完成工序节点的实证回执摘要，可按需调用 inspect_receipt 查看 #r_... 存根详情">';
const HANDOFF_CLOSE = "</upstream-workflow-handoff>";

export interface WorkflowPredecessorResolveInput {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly slotThreads?: Readonly<Record<string, string>>;
  readonly targetNodeId: string;
  readonly targetBranchKey?: string;
  readonly targetThreadId?: string | null;
}

export interface ResolvedWorkflowTaskPredecessor {
  readonly stateKey: string;
  readonly nodeId: string;
  readonly branchKey: string;
  readonly title: string;
  readonly agentType: AgentType;
  readonly sessionSlot: string | null;
  readonly workerSessionId: string | null;
  readonly snapshotId: string | null;
  readonly distance: number;
  readonly endedAt: string | null;
  readonly updatedAt: string;
}

export interface WorkflowThreadLineageInput {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly actorThreadId: string;
  readonly ownerThreadId: string;
  readonly actorNodeId?: string | null;
}

export interface WorkflowPredecessorHandoffItem {
  readonly nodeId: string;
  readonly branchKey: string;
  readonly title: string;
  readonly agentType: AgentType;
  readonly summary: string;
  readonly changedFiles: readonly string[];
  readonly verification?: string | null;
  readonly receiptAnchors: readonly {
    readonly receiptId: string;
    readonly toolName: string;
    readonly argsSummary?: string;
  }[];
}

function makeStateKey(nodeId: string, branchKey = "main"): string {
  return branchKey === "main" ? nodeId : `${branchKey}:${nodeId}`;
}

interface ReverseCursor {
  readonly nodeId: string;
  readonly branchKey: string;
}

function collectDeclaredBranchOrder(
  blueprint: WorkflowBlueprint,
  nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>,
): string[] {
  const seen = new Set<string>(["main"]);
  for (const edge of blueprint.edges) {
    if (edge.kind === "fork") {
      for (const br of edge.branches) seen.add(br.branchKey);
    }
  }
  for (const st of Object.values(nodeStates)) {
    seen.add(st.branchKey);
  }
  return [...seen];
}

function buildForkBranchIndex(
  blueprint: WorkflowBlueprint,
  nodeById: ReadonlyMap<string, WorkflowNode>,
): Map<string, Set<string>> {
  const outgoing = new Map<string, string[]>();
  for (const edge of blueprint.edges) {
    if (edge.kind === "next" || edge.kind === "loop") {
      const list = outgoing.get(edge.fromNodeId);
      if (list) list.push(edge.toNodeId);
      else outgoing.set(edge.fromNodeId, [edge.toNodeId]);
    }
  }
  const index = new Map<string, Set<string>>();
  for (const edge of blueprint.edges) {
    if (edge.kind !== "fork") continue;
    for (const br of edge.branches) {
      const seen = new Set<string>();
      const queue = [br.targetNodeId];
      while (queue.length > 0) {
        const nid = queue.shift() as string;
        if (seen.has(nid)) continue;
        seen.add(nid);
        const node = nodeById.get(nid);
        if (!node || node.kind === "join") continue;
        let set = index.get(nid);
        if (!set) {
          set = new Set<string>();
          index.set(nid, set);
        }
        set.add(br.branchKey);
        for (const nextId of outgoing.get(nid) ?? []) {
          queue.push(nextId);
        }
      }
    }
  }
  return index;
}

function resolvePrevBranchKeysForNode(
  prevNodeId: string,
  preferredBranchKey: string,
  nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>,
  branchOrder: readonly string[],
  forkBranchIndex: ReadonlyMap<string, ReadonlySet<string>>,
  expandAllBranches: boolean,
): string[] {
  const forkKeys = forkBranchIndex.get(prevNodeId);
  if (expandAllBranches || (preferredBranchKey === "main" && !nodeStates[prevNodeId])) {
    const matched = branchOrder.filter(
      (bk) => Boolean(nodeStates[makeStateKey(prevNodeId, bk)]) || Boolean(forkKeys?.has(bk)),
    );
    return matched.length > 0 ? matched : ["main"];
  }
  if (
    nodeStates[makeStateKey(prevNodeId, preferredBranchKey)] ||
    forkKeys?.has(preferredBranchKey)
  ) {
    return [preferredBranchKey];
  }
  if (preferredBranchKey !== "main" && nodeStates[prevNodeId]) {
    return ["main"];
  }
  return [preferredBranchKey];
}

function listIncomingCursors(params: {
  blueprint: WorkflowBlueprint;
  nodeById: ReadonlyMap<string, WorkflowNode>;
  nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  branchOrder: readonly string[];
  forkBranchIndex: ReadonlyMap<string, ReadonlySet<string>>;
  curNodeId: string;
  curBranchKey: string;
  includeLoopEdges: boolean;
}): ReverseCursor[] {
  const { blueprint, nodeById, nodeStates, branchOrder, forkBranchIndex, curNodeId, curBranchKey } =
    params;
  const curNode = nodeById.get(curNodeId);
  const isJoin = curNode?.kind === "join";
  const out: ReverseCursor[] = [];

  for (const edge of blueprint.edges) {
    if (edge.kind === "next" && edge.toNodeId === curNodeId) {
      for (const bk of resolvePrevBranchKeysForNode(
        edge.fromNodeId,
        curBranchKey,
        nodeStates,
        branchOrder,
        forkBranchIndex,
        isJoin,
      )) {
        out.push({ nodeId: edge.fromNodeId, branchKey: bk });
      }
    } else if (edge.kind === "fork") {
      const hit = edge.branches.some(
        (br) =>
          br.targetNodeId === curNodeId &&
          (br.branchKey === curBranchKey || curBranchKey === "main"),
      );
      if (!hit) continue;
      for (const bk of resolvePrevBranchKeysForNode(
        edge.fromNodeId,
        "main",
        nodeStates,
        branchOrder,
        forkBranchIndex,
        false,
      )) {
        out.push({ nodeId: edge.fromNodeId, branchKey: bk });
      }
    } else if (params.includeLoopEdges && edge.kind === "loop" && edge.toNodeId === curNodeId) {
      for (const bk of resolvePrevBranchKeysForNode(
        edge.fromNodeId,
        curBranchKey,
        nodeStates,
        branchOrder,
        forkBranchIndex,
        false,
      )) {
        out.push({ nodeId: edge.fromNodeId, branchKey: bk });
      }
    }
  }
  return out;
}

function resolveEffectiveTargetThreadId(
  input: WorkflowPredecessorResolveInput,
  targetNode: WorkflowTaskNode,
  targetBranchKey: string,
): string | null {
  if (input.targetThreadId) return input.targetThreadId;
  const slot = targetNode.sessionSlot;
  if (slot && input.slotThreads?.[slot]) return input.slotThreads[slot] ?? null;
  const prev = input.nodeStates[makeStateKey(targetNode.nodeId, targetBranchKey)];
  return prev?.workerSessionId ?? null;
}

function sharesExecutionSession(
  candNode: WorkflowTaskNode,
  candState: WorkflowNodeRuntimeState | undefined,
  targetSlot: string | null,
  targetThreadId: string | null,
): boolean {
  if (targetSlot !== null && candNode.sessionSlot === targetSlot) return true;
  if (targetThreadId !== null && candState?.workerSessionId === targetThreadId) return true;
  return false;
}

export function resolveCompletedTaskPredecessors(
  input: WorkflowPredecessorResolveInput,
): ResolvedWorkflowTaskPredecessor[] {
  const nodeById = new Map<string, WorkflowNode>();
  const nodeOrder = new Map<string, number>();
  input.blueprint.nodes.forEach((n, idx) => {
    if (!nodeById.has(n.nodeId)) {
      nodeById.set(n.nodeId, n);
      nodeOrder.set(n.nodeId, idx);
    }
  });

  const targetNode = nodeById.get(input.targetNodeId);
  if (targetNode?.kind !== "task") return [];

  const targetBranchKey = input.targetBranchKey ?? "main";
  const targetSlot = targetNode.sessionSlot ?? null;
  const targetThreadId = resolveEffectiveTargetThreadId(input, targetNode, targetBranchKey);
  const branchOrder = collectDeclaredBranchOrder(input.blueprint, input.nodeStates);
  const forkBranchIndex = buildForkBranchIndex(input.blueprint, nodeById);
  const branchRank = new Map<string, number>(branchOrder.map((bk, idx) => [bk, idx]));

  const startKey = makeStateKey(targetNode.nodeId, targetBranchKey);
  const visited = new Set<string>([startKey]);
  const queue: Array<{ nodeId: string; branchKey: string; distance: number }> = [
    { nodeId: targetNode.nodeId, branchKey: targetBranchKey, distance: 1 },
  ];
  const found: ResolvedWorkflowTaskPredecessor[] = [];

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head] as (typeof queue)[number];
    head += 1;
    const incoming = listIncomingCursors({
      blueprint: input.blueprint,
      nodeById,
      nodeStates: input.nodeStates,
      branchOrder,
      forkBranchIndex,
      curNodeId: cur.nodeId,
      curBranchKey: cur.branchKey,
      includeLoopEdges: false,
    });
    for (const prev of incoming) {
      const stateKey = makeStateKey(prev.nodeId, prev.branchKey);
      if (visited.has(stateKey)) continue;
      visited.add(stateKey);
      const prevNode = nodeById.get(prev.nodeId);
      if (!prevNode) continue;
      if (prevNode.kind !== "task") {
        queue.push({ nodeId: prev.nodeId, branchKey: prev.branchKey, distance: cur.distance });
        continue;
      }
      const st = input.nodeStates[stateKey];
      if (sharesExecutionSession(prevNode, st, targetSlot, targetThreadId)) {
        continue;
      }
      if (st?.status === "passed") {
        found.push({
          stateKey,
          nodeId: prevNode.nodeId,
          branchKey: prev.branchKey,
          title: prevNode.title,
          agentType: prevNode.agentType ?? "worker",
          sessionSlot: prevNode.sessionSlot ?? null,
          workerSessionId: st.workerSessionId,
          snapshotId: st.snapshotId,
          distance: cur.distance,
          endedAt: st.endedAt,
          updatedAt: st.updatedAt,
        });
      }
      queue.push({ nodeId: prev.nodeId, branchKey: prev.branchKey, distance: cur.distance + 1 });
    }
  }

  return found.sort((a, b) => {
    if (b.distance !== a.distance) return b.distance - a.distance;
    const ordDiff = (nodeOrder.get(a.nodeId) ?? 0) - (nodeOrder.get(b.nodeId) ?? 0);
    if (ordDiff !== 0) return ordDiff;
    return (branchRank.get(a.branchKey) ?? 0) - (branchRank.get(b.branchKey) ?? 0);
  });
}

export function isUpstreamWorkflowThread(input: WorkflowThreadLineageInput): boolean {
  if (!input.actorThreadId || !input.ownerThreadId) return false;
  if (input.actorThreadId === input.ownerThreadId) return true;

  const nodeById = new Map<string, WorkflowNode>();
  for (const n of input.blueprint.nodes) {
    if (!nodeById.has(n.nodeId)) nodeById.set(n.nodeId, n);
  }
  const branchOrder = collectDeclaredBranchOrder(input.blueprint, input.nodeStates);
  const forkBranchIndex = buildForkBranchIndex(input.blueprint, nodeById);
  const starts: ReverseCursor[] = Object.values(input.nodeStates)
    .filter((ns) => ns.workerSessionId === input.actorThreadId)
    .map((ns) => ({ nodeId: ns.nodeId, branchKey: ns.branchKey }));
  if (starts.length === 0 && input.actorNodeId && nodeById.has(input.actorNodeId)) {
    starts.push({ nodeId: input.actorNodeId, branchKey: "main" });
  }
  if (starts.length === 0) return false;

  const visited = new Set<string>(starts.map((s) => makeStateKey(s.nodeId, s.branchKey)));
  const queue = [...starts];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head] as ReverseCursor;
    head += 1;
    const incoming = listIncomingCursors({
      blueprint: input.blueprint,
      nodeById,
      nodeStates: input.nodeStates,
      branchOrder,
      forkBranchIndex,
      curNodeId: cur.nodeId,
      curBranchKey: cur.branchKey,
      includeLoopEdges: true,
    });
    for (const prev of incoming) {
      const key = makeStateKey(prev.nodeId, prev.branchKey);
      if (visited.has(key)) continue;
      visited.add(key);
      const st = input.nodeStates[key];
      if (st?.workerSessionId === input.ownerThreadId && st.status !== "pending") {
        return true;
      }
      queue.push(prev);
    }
  }
  return false;
}

function sanitizeHandoffText(raw: string, maxLen: number): string {
  const single = raw
    .replaceAll("\0", "")
    .replace(
      /<\/?(?:upstream-workflow-handoff|upstream-node|desk-dispatch|desk-updates)\b[^>]*>/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...single];
  return chars.length <= maxLen ? single : `${chars.slice(0, Math.max(1, maxLen - 1)).join("")}…`;
}

function formatReceiptAnchorItem(anchor: {
  readonly receiptId: string;
  readonly toolName: string;
  readonly argsSummary?: string;
}): string {
  const cleanId = anchor.receiptId.trim().replace(/^#+/, "");
  const argText = anchor.argsSummary
    ? sanitizeHandoffText(anchor.argsSummary, MAX_ANCHOR_ARG_CHARS)
    : "";
  const detail = argText ? `${anchor.toolName} ${argText}` : anchor.toolName;
  return `#${cleanId} (${detail})`;
}

function formatSingleHandoffEntry(item: WorkflowPredecessorHandoffItem): string {
  const summary = sanitizeHandoffText(
    item.summary || "已完成上游工序。",
    MAX_HANDOFF_SUMMARY_CHARS,
  );
  const files = item.changedFiles
    .slice(0, MAX_HANDOFF_FILES_PER_NODE)
    .map((f) => sanitizeHandoffText(f, 160))
    .filter(Boolean);
  const extraCount = Math.max(0, item.changedFiles.length - files.length);
  const filesText =
    files.length === 0
      ? "(无)"
      : extraCount > 0
        ? `${files.join(", ")} (+${extraCount})`
        : files.join(", ");
  const anchors = item.receiptAnchors
    .slice(-MAX_HANDOFF_RECEIPTS_PER_NODE)
    .map(formatReceiptAnchorItem);
  const anchorsText = anchors.length > 0 ? anchors.join(", ") : "(无)";
  const lines = [
    `<upstream-node id="${escapeXmlAttr(item.nodeId)}" branch="${escapeXmlAttr(item.branchKey)}" role="${escapeXmlAttr(item.agentType)}" title="${escapeXmlAttr(item.title)}">`,
    `摘要：${summary}`,
    `变更文件：${filesText}`,
  ];
  if (item.verification) {
    lines.push(`验证：${sanitizeHandoffText(item.verification, 180)}`);
  }
  lines.push(`存根锚点：${anchorsText}`, "</upstream-node>");
  return lines.join("\n");
}

export function formatUpstreamWorkflowHandoffBlock(
  items: readonly WorkflowPredecessorHandoffItem[],
  maxChars = UPSTREAM_HANDOFF_MAX_CHARS,
): string {
  if (items.length === 0 || maxChars <= 0) return "";
  const chosenNewestFirst: string[] = [];
  let usedLen = HANDOFF_OPEN.length + HANDOFF_CLOSE.length + 2;

  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    const entry = formatSingleHandoffEntry(item);
    if (usedLen + entry.length + 1 > maxChars) continue;
    chosenNewestFirst.push(entry);
    usedLen += entry.length + 1;
  }
  if (chosenNewestFirst.length === 0) return "";
  return [HANDOFF_OPEN, ...chosenNewestFirst.reverse(), HANDOFF_CLOSE].join("\n");
}
