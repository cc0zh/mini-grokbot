import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";
import type { WorkerReceipt } from "../../shared/session-protocol.js";
import {
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  MAX_WORKFLOW_NODES,
  type WorkflowBlueprint,
  type WorkflowEdge,
  type WorkflowForkBranch,
  type WorkflowForkEdge,
  type WorkflowJoinNode,
  type WorkflowLoopEdge,
  type WorkflowNextEdge,
  type WorkflowNode,
  type WorkflowNodeRuntimeState,
  type WorkflowPresetId,
  type WorkflowPresetSource,
  type WorkflowRunStatus,
  type WorkflowTaskNode,
  type WorkflowVerifyGateNode,
  type WorkflowVerifyGatePredicate,
  workflowBlueprintSchema,
  workflowNodeRuntimeStateSchema,
  workflowPresetIdSchema,
  workflowPresetSourceSchema,
  workflowRunStatusSchema,
  workflowTriggerSourceSchema,
} from "../../shared/workflow-protocol.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type { CheckpointFileChange } from "../../shared/workspace-protocol.js";
import { AGENT_TYPE_IDS, TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import { canonicalizeExecArgv } from "../infra/exec-argv.js";
import { escapeXmlAttr } from "../infra/prompt-xml.js";
import type { SnapshotReadSet, WorkspaceManifest } from "../infra/workspace-manifest.js";
import { evaluateVerifyGate, SnapshotMergePolicy } from "../workspace/snapshots.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));

const workflowBuiltinPresetIdSchema = z.enum([
  "arena-compare",
  "tdd-critic-loop",
  "parallel-research",
  "shadow-self-heal",
]);
type WorkflowBuiltinPresetId = z.infer<typeof workflowBuiltinPresetIdSchema>;

export const workflowRunRecordSchema = z.strictObject({
  id,
  topicId: id,
  rootSnapshotId: id,
  originSessionId: id.nullable().default(null),
  originMessageId: id.nullable().default(null),
  presetId: workflowPresetIdSchema.nullable().default(null),
  presetSource: workflowPresetSourceSchema.default("builtin"),
  triggerSource: workflowTriggerSourceSchema.default("manual"),
  scheduleId: id.nullable().default(null),
  stoppedByUser: z.boolean().default(false),
  title: nonblankText,
  blueprint: workflowBlueprintSchema,
  nodeStates: z.record(z.string().min(1), workflowNodeRuntimeStateSchema).default({}),
  slotThreads: z.record(z.string().min(1), id).default({}),
  edgeBounces: z.record(z.string().min(1), z.int().nonnegative()).default({}),
  status: workflowRunStatusSchema,
  mergedCheckpointId: id.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type WorkflowRunRecord = z.infer<typeof workflowRunRecordSchema>;

type WorkflowValidationErrorCode =
  | "empty_nodes"
  | "too_many_nodes"
  | "duplicate_node_id"
  | "duplicate_edge_id"
  | "missing_entry_node"
  | "dangling_edge_node"
  | "invalid_fork_branches"
  | "duplicate_branch_key"
  | "unbounded_cycle"
  | "loop_crosses_fork_join"
  | "concurrent_session_slot_conflict"
  | "capability_pack_not_allowed"
  | "invalid_verify_command"
  | "invalid_verify_path"
  | "invalid_agent_type"
  | "incompatible_agent_sandbox"
  | "invalid_blueprint_syntax";

export interface WorkflowValidationError {
  readonly code: WorkflowValidationErrorCode;
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
}

type WorkflowValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly WorkflowValidationError[] };

export type WorkflowNodeOutcome =
  | {
      readonly kind: "task_completed";
      readonly workerReceipt: WorkerReceipt | null;
      readonly snapshotId: string | null;
      readonly reviewRejected?: boolean;
      readonly feedback?: string;
    }
  | {
      readonly kind: "task_failed";
      readonly errorMessage: string;
      readonly snapshotId: string | null;
    }
  | {
      readonly kind: "verify_passed";
      readonly receiptId: string | null;
      readonly summary: string;
      readonly snapshotId: string | null;
      readonly stdout?: string;
      readonly stderr?: string;
    }
  | {
      readonly kind: "verify_failed";
      readonly reason: string;
      readonly receiptId?: string | null;
      readonly snapshotId: string | null;
      readonly stdout?: string;
      readonly stderr?: string;
    }
  | {
      readonly kind: "join_settled";
      readonly mergedSnapshotId: string | null;
    };

export type WorkflowEffect =
  | {
      readonly kind: "fork_snapshots";
      readonly fromSnapshotId: string | null;
      readonly edgeId: string;
      readonly branches: readonly {
        readonly branchKey: string;
        readonly label: string;
        readonly targetNodeId: string;
        readonly promptOverride?: string;
      }[];
    }
  | {
      readonly kind: "dispatch_task_node";
      readonly nodeId: string;
      readonly branchKey: string;
      readonly snapshotId: string | null;
      readonly promptFeedback?: string;
      readonly promptOverride?: string;
    }
  | {
      readonly kind: "run_host_verify";
      readonly nodeId: string;
      readonly branchKey: string;
      readonly snapshotId: string | null;
    }
  | {
      readonly kind: "evaluate_join";
      readonly nodeId: string;
      readonly branchKey: string;
    }
  | {
      readonly kind: "promote_snapshot";
      readonly snapshotId: string;
      readonly branchKey: string;
    }
  | {
      readonly kind: "create_attention";
      readonly attentionType: "READY_FOR_REVIEW" | "NEED_DECISION" | "STALLED_OR_ERROR";
      readonly summary: string;
      readonly branchKeys?: readonly string[];
    }
  | {
      readonly kind: "silent_drop_run";
      readonly reason: string;
    }
  | {
      readonly kind: "fail_run";
      readonly reason: string;
    }
  | {
      readonly kind: "complete_run";
      readonly winningSnapshotId?: string | null;
    };

interface WorkflowAdvanceInput {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly edgeBounces: Readonly<Record<string, number>>;
  readonly completedNodeId: string;
  readonly branchKey: string;
  readonly outcome: WorkflowNodeOutcome;
  readonly nowIso: string;
}

interface WorkflowAdvanceResult {
  readonly nodeStates: Record<string, WorkflowNodeRuntimeState>;
  readonly edgeBounces: Record<string, number>;
  readonly nextRunStatus: WorkflowRunStatus;
  readonly effects: readonly WorkflowEffect[];
}

export interface WorkflowJoinBranchResult {
  readonly branchKey: string;
  readonly label: string;
  readonly snapshotId: string;
  readonly verified: boolean;
  readonly headManifest: Readonly<WorkspaceManifest>;
  readonly readSet: Readonly<SnapshotReadSet>;
  readonly writeSet?: readonly CheckpointFileChange[];
}

interface WorkflowEvaluateJoinInput {
  readonly joinNode: WorkflowJoinNode;
  readonly branchResults: readonly WorkflowJoinBranchResult[];
  readonly baseManifest: Readonly<WorkspaceManifest>;
  readonly liveManifest: Readonly<WorkspaceManifest>;
  readonly hasDownstreamEdge: boolean;
}

export type WorkflowEvaluateJoinResult =
  | {
      readonly decision: "promote_directly";
      readonly winningSnapshotIds: readonly string[];
      readonly mergedManifest: WorkspaceManifest;
      readonly mergedWriteSet: readonly CheckpointFileChange[];
    }
  | {
      readonly decision: "materialize_merged_snapshot";
      readonly sourceSnapshotIds: readonly string[];
      readonly mergedManifest: WorkspaceManifest;
      readonly mergedWriteSet: readonly CheckpointFileChange[];
      readonly mergedReadSet: SnapshotReadSet;
    }
  | {
      readonly decision: "suspend_human_compare";
      readonly attentionType: "READY_FOR_REVIEW" | "NEED_DECISION";
      readonly candidateBranchKeys: readonly string[];
      readonly reason: string;
      readonly conflictingPaths?: readonly string[];
    }
  | {
      readonly decision: "silent_drop";
      readonly reason: string;
    };

export interface WorkflowPresetBuildArgs {
  readonly title?: string;
  readonly prompt?: string;
  readonly verifyCommand?: string;
  readonly branches?: readonly string[];
  readonly maxBounces?: number;
  readonly capabilityPacks?: readonly CapabilityPackId[];
  readonly args?: Readonly<Record<string, unknown>>;
  readonly agentType?: AgentType;
  readonly skills?: readonly string[];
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

/* -------------------------------------------------------------------------- */
/* Declarative YAML / JSON Parser & Blueprint Arg Substitution (Private)      */
/* -------------------------------------------------------------------------- */

const VALID_AGENT_TYPES = new Set<string>(AGENT_TYPE_IDS);
const READONLY_AGENT_TYPES = new Set<AgentType>(["scout", "reviewer"]);
const HUMAN_GATE_JOIN_MODES = new Set<string>(["human_compare_pick", "single_review_promote"]);
const SCALAR_LITERALS = new Map<string, unknown>([
  ["", null],
  ["null", null],
  ["~", null],
  ["true", true],
  ["false", false],
]);
const IGNORED_DIRECTIVES = new Set<string>(["", "---", "..."]);
const SEQ_ITEM_RE = /^-(?:\s|$)/;
const QUOTED_WRAP_RE = /^(['"])(.*)\1$/;

interface PreparedNodeLine {
  readonly indent: number;
  readonly text: string;
  readonly blockValue?: string;
}

function advanceQuotedIndex(
  raw: string,
  index: number,
  quote: '"' | "'" | null,
): { nextIndex: number; nextQuote: '"' | "'" | null } {
  const ch = raw[index];
  if (quote) {
    if (quote === '"' && ch === "\\") return { nextIndex: index + 1, nextQuote: quote };
    return { nextIndex: index, nextQuote: ch === quote ? null : quote };
  }
  if (ch === '"' || ch === "'") return { nextIndex: index, nextQuote: ch };
  return { nextIndex: index, nextQuote: null };
}

function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const prevQuote = quote;
    const step = advanceQuotedIndex(raw, i, quote);
    i = step.nextIndex;
    quote = step.nextQuote;
    if (!prevQuote && !quote && raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1] ?? ""))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function splitFlowItems(inner: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const prevQuote = quote;
    const step = advanceQuotedIndex(inner, i, quote);
    i = step.nextIndex;
    quote = step.nextQuote;
    if (prevQuote || quote) continue;
    const ch = inner[i];
    if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function splitKeyValue(line: string): { key: string; rest: string } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const prevQuote = quote;
    const step = advanceQuotedIndex(line, i, quote);
    i = step.nextIndex;
    quote = step.nextQuote;
    if (prevQuote || quote) continue;
    if (line[i] === ":" && (i + 1 === line.length || /\s/.test(line[i + 1] ?? ""))) {
      const rawKey = line.slice(0, i).trim();
      const unquoted = QUOTED_WRAP_RE.exec(rawKey);
      const key = unquoted ? (unquoted[2] as string) : rawKey;
      return key ? { key, rest: line.slice(i + 1).trim() } : null;
    }
  }
  return null;
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (SCALAR_LITERALS.has(trimmed)) return SCALAR_LITERALS.get(trimmed);
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map(parseScalar) : [];
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    for (const part of inner ? splitFlowItems(inner) : []) {
      const kv = splitKeyValue(part);
      if (!kv) throw new Error(`Invalid flow mapping entry: ${part}`);
      obj[kv.key] = parseScalar(kv.rest);
    }
    return obj;
  }
  return trimmed;
}

function tokenizeYamlLines(source: string): Array<{ indent: number; raw: string }> {
  return source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const expanded = line.replace(/^\t+/, (t) => "  ".repeat(t.length));
      const indent = expanded.length - expanded.trimStart().length;
      return { indent, raw: expanded.trimStart() };
    });
}

function consumeBlockScalar(
  rawLines: ReadonlyArray<{ indent: number; raw: string }>,
  startIdx: number,
  parentIndent: number,
  folded: boolean,
): { value: string; nextIdx: number } {
  const collected: string[] = [];
  let blockIndent: number | null = null;
  let idx = startIdx;
  while (idx < rawLines.length) {
    const entry = rawLines[idx] as { indent: number; raw: string };
    if (entry.raw.length === 0) {
      collected.push("");
      idx += 1;
      continue;
    }
    if (entry.indent <= parentIndent) break;
    blockIndent ??= entry.indent;
    const pad = " ".repeat(Math.max(0, entry.indent - blockIndent));
    collected.push(`${pad}${entry.raw}`);
    idx += 1;
  }
  while (collected.at(-1) === "") collected.pop();
  const value = folded ? collected.join(" ").replace(/ {2,}/g, "\n") : collected.join("\n");
  return { value, nextIdx: idx };
}

function prepareYamlLines(source: string): PreparedNodeLine[] {
  const rawLines = tokenizeYamlLines(source);
  const out: PreparedNodeLine[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const cur = rawLines[i] as { indent: number; raw: string };
    const cleaned = stripInlineComment(cur.raw);
    if (IGNORED_DIRECTIVES.has(cleaned)) {
      i += 1;
      continue;
    }
    if (/[|>][-+]?$/.test(cleaned)) {
      const prefix = cleaned.replace(/[|>][-+]?$/, "").trimEnd();
      const consumed = consumeBlockScalar(rawLines, i + 1, cur.indent, cleaned.includes(">"));
      out.push({
        indent: cur.indent,
        text: prefix,
        blockValue: consumed.value,
      });
      i = consumed.nextIdx;
      continue;
    }
    out.push({ indent: cur.indent, text: cleaned });
    i += 1;
  }
  return out;
}

function parseYamlBlock(
  lines: readonly PreparedNodeLine[],
  startIdx: number,
  minIndent: number,
): { value: unknown; nextIdx: number } {
  const first = lines[startIdx];
  if (!first || first.indent < minIndent) return { value: {}, nextIdx: startIdx };
  if (SEQ_ITEM_RE.test(first.text)) {
    return parseYamlSequence(lines, startIdx, first.indent);
  }
  return parseYamlMapping(lines, startIdx, first.indent);
}

function parseYamlSequence(
  lines: readonly PreparedNodeLine[],
  startIdx: number,
  seqIndent: number,
): { value: unknown[]; nextIdx: number } {
  const arr: unknown[] = [];
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx] as PreparedNodeLine;
    if (line.indent !== seqIndent || !SEQ_ITEM_RE.test(line.text)) break;
    const itemRest = line.text.slice(1).trim();
    if (!itemRest) {
      if (line.blockValue !== undefined) {
        arr.push(line.blockValue);
        idx += 1;
      } else {
        const nested = parseYamlBlock(lines, idx + 1, seqIndent + 1);
        arr.push(nested.value);
        idx = nested.nextIdx;
      }
      continue;
    }
    if (splitKeyValue(itemRest)) {
      const synthetic: PreparedNodeLine = {
        indent: seqIndent + 2,
        text: itemRest,
        ...(line.blockValue !== undefined ? { blockValue: line.blockValue } : {}),
      };
      const parsedObj = parseYamlMapping([synthetic, ...lines.slice(idx + 1)], 0, seqIndent + 2);
      arr.push(parsedObj.value);
      idx += parsedObj.nextIdx;
    } else {
      arr.push(parseScalar(itemRest));
      idx += 1;
    }
  }
  return { value: arr, nextIdx: idx };
}

function parseYamlMapping(
  lines: readonly PreparedNodeLine[],
  startIdx: number,
  mapIndent: number,
): { value: Record<string, unknown>; nextIdx: number } {
  const obj: Record<string, unknown> = {};
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx] as PreparedNodeLine;
    if (line.indent !== mapIndent || SEQ_ITEM_RE.test(line.text)) break;
    const kv = splitKeyValue(line.text);
    if (!kv) throw new Error(`Invalid YAML mapping line: ${line.text}`);
    if (line.blockValue !== undefined) {
      obj[kv.key] = line.blockValue;
      idx += 1;
    } else if (kv.rest.length > 0) {
      obj[kv.key] = parseScalar(kv.rest);
      idx += 1;
    } else if ((lines[idx + 1]?.indent ?? -1) > mapIndent) {
      const nested = parseYamlBlock(lines, idx + 1, mapIndent + 1);
      obj[kv.key] = nested.value;
      idx = nested.nextIdx;
    } else {
      obj[kv.key] = null;
      idx += 1;
    }
  }
  return { value: obj, nextIdx: idx };
}

function parseDeclarativeWorkflowDocument(rawText: string): unknown {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("Empty workflow blueprint file");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  const prepared = prepareYamlLines(trimmed);
  if (prepared.length === 0) throw new Error("Empty YAML workflow blueprint");
  return parseYamlBlock(prepared, 0, 0).value;
}

const EXACT_PLACEHOLDER_RE = /^(?:\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}|\$\{\s*([a-zA-Z0-9_.-]+)\s*\})$/;
const INLINE_PLACEHOLDER_RE =
  /\{\{\s*([a-zA-Z0-9_.-]+)(?:\|([^}]*))?\s*\}\}|\$\{\s*([a-zA-Z0-9_.-]+)(?:\|([^}]*))?\s*\}/g;

function substituteBlueprintArgs(
  value: unknown,
  args: Readonly<Record<string, unknown>> = {},
): unknown {
  if (typeof value === "string") {
    const exact = EXACT_PLACEHOLDER_RE.exec(value.trim());
    const exactKey = exact?.[1] || exact?.[2];
    if (exactKey && args[exactKey] !== undefined) return args[exactKey];
    return value.replace(
      INLINE_PLACEHOLDER_RE,
      (_m, k1?: string, d1?: string, k2?: string, d2?: string) => {
        const resolved = args[(k1 || k2 || "").trim()];
        return resolved !== undefined && resolved !== null ? String(resolved) : (d1 ?? d2 ?? "");
      },
    );
  }
  if (Array.isArray(value)) return value.map((item) => substituteBlueprintArgs(item, args));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        substituteBlueprintArgs(v, args),
      ]),
    );
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* DAG Topology Indexing & Static Blueprint Validation (Private)              */
/* -------------------------------------------------------------------------- */

function validateBlueprintAgentAndSandboxConstraints(
  blueprint: WorkflowBlueprint,
  errors: WorkflowValidationError[],
): void {
  let hasVerifyGate = false;
  let hasHumanGate = false;
  for (const node of blueprint.nodes) {
    if (node.kind === "verify_gate") {
      hasVerifyGate = true;
      continue;
    }
    if (node.kind === "join") {
      hasHumanGate ||= HUMAN_GATE_JOIN_MODES.has(node.joinMode);
      continue;
    }
    const agentType = node.agentType ?? "worker";
    if (!VALID_AGENT_TYPES.has(agentType)) {
      errors.push({
        code: "invalid_agent_type",
        message: `Task node "${node.nodeId}" uses unsupported agentType "${String(agentType)}".`,
        nodeId: node.nodeId,
      });
      continue;
    }
    if (!READONLY_AGENT_TYPES.has(agentType)) continue;
    if (node.sandboxMode === "cow_isolated") {
      errors.push({
        code: "incompatible_agent_sandbox",
        message: `Read-only agentType "${node.agentType}" on node "${node.nodeId}" cannot use writable cow_isolated sandbox.`,
        nodeId: node.nodeId,
      });
    }
    if ((node.writeScope?.length ?? 0) > 0) {
      errors.push({
        code: "incompatible_agent_sandbox",
        message: `Read-only agentType "${node.agentType}" on node "${node.nodeId}" cannot declare writeScope.`,
        nodeId: node.nodeId,
      });
    }
  }
  if (!blueprint.autoPromoteOnVerify) return;
  if (!hasVerifyGate) {
    errors.push({
      code: "incompatible_agent_sandbox",
      message: "autoPromoteOnVerify=true requires at least one verify_gate node in the blueprint.",
    });
  }
  if (hasHumanGate) {
    errors.push({
      code: "incompatible_agent_sandbox",
      message: "autoPromoteOnVerify=true cannot be combined with a HumanGate join node.",
    });
  }
}

function pushAdj(map: Map<string, string[]>, from: string, to: string): void {
  const list = map.get(from);
  if (list) list.push(to);
  else map.set(from, [to]);
}

function collectReachable(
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

interface IndexedBlueprint {
  readonly autoPromoteOnVerify: boolean;
  readonly nodeById: Map<string, WorkflowNode>;
  readonly fwdAdj: Map<string, string[]>;
  readonly revAdj: Map<string, string[]>;
  readonly nextEdges: WorkflowNextEdge[];
  readonly forkEdges: WorkflowForkEdge[];
  readonly loopEdges: WorkflowLoopEdge[];
}

function indexBlueprint(blueprint: WorkflowBlueprint): IndexedBlueprint {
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
      errors.push({
        code: "invalid_verify_command",
        message: parsed.message,
        nodeId: node.nodeId,
      });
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
    errors.push({
      code: "empty_nodes",
      message: "Blueprint must contain at least one node.",
    });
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
  if (!nodeById.has(blueprint.entryNodeId)) {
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
    if (!nodeById.has(br.targetNodeId)) {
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
    if (!nodeById.has(edge.toNodeId)) {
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

function validateBlueprint(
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

/* -------------------------------------------------------------------------- */
/* Pure Predecessor Lineage & Handoff XML Formatting                          */
/* -------------------------------------------------------------------------- */

const UPSTREAM_HANDOFF_MAX_CHARS = 3_200;
const MAX_HANDOFF_SUMMARY_CHARS = 360;
const MAX_HANDOFF_FILES_PER_NODE = 16;
const MAX_HANDOFF_RECEIPTS_PER_NODE = 8;
const MAX_ANCHOR_ARG_CHARS = 48;
const HANDOFF_OPEN =
  '<upstream-workflow-handoff note="以下为上游已完成工序节点的实证回执摘要，可按需调用 inspect_receipt 查看 #r_... 存根详情">';
const HANDOFF_CLOSE = "</upstream-workflow-handoff>";

function makeNodeStateKey(nodeId: string, branchKey = "main"): string {
  return branchKey === "main" ? nodeId : `${branchKey}:${nodeId}`;
}

function makeBounceKey(edgeId: string, branchKey = "main"): string {
  return branchKey === "main" ? edgeId : `${branchKey}:${edgeId}`;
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
      pushAdj(outgoing, edge.fromNodeId, edge.toNodeId);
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
      (bk) => Boolean(nodeStates[makeNodeStateKey(prevNodeId, bk)]) || Boolean(forkKeys?.has(bk)),
    );
    return matched.length > 0 ? matched : ["main"];
  }
  if (
    nodeStates[makeNodeStateKey(prevNodeId, preferredBranchKey)] ||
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
  const isJoin = nodeById.get(curNodeId)?.kind === "join";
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

function resolveCompletedTaskPredecessors(input: {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly slotThreads?: Readonly<Record<string, string>>;
  readonly targetNodeId: string;
  readonly targetBranchKey?: string;
  readonly targetThreadId?: string | null;
}): ResolvedWorkflowTaskPredecessor[] {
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
  const targetThreadId =
    input.targetThreadId ||
    (targetNode.sessionSlot ? (input.slotThreads?.[targetNode.sessionSlot] ?? null) : null) ||
    (input.nodeStates[makeNodeStateKey(targetNode.nodeId, targetBranchKey)]?.workerSessionId ??
      null);
  const branchOrder = collectDeclaredBranchOrder(input.blueprint, input.nodeStates);
  const forkBranchIndex = buildForkBranchIndex(input.blueprint, nodeById);
  const branchRank = new Map<string, number>(branchOrder.map((bk, idx) => [bk, idx]));

  const startKey = makeNodeStateKey(targetNode.nodeId, targetBranchKey);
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
      const stateKey = makeNodeStateKey(prev.nodeId, prev.branchKey);
      if (visited.has(stateKey)) continue;
      visited.add(stateKey);
      const prevNode = nodeById.get(prev.nodeId);
      if (!prevNode) continue;
      if (prevNode.kind !== "task") {
        queue.push({
          nodeId: prev.nodeId,
          branchKey: prev.branchKey,
          distance: cur.distance,
        });
        continue;
      }
      const st = input.nodeStates[stateKey];
      const sharesSession =
        (targetSlot !== null && (prevNode as WorkflowTaskNode).sessionSlot === targetSlot) ||
        (targetThreadId !== null && st?.workerSessionId === targetThreadId);
      if (sharesSession) continue;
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
      queue.push({
        nodeId: prev.nodeId,
        branchKey: prev.branchKey,
        distance: cur.distance + 1,
      });
    }
  }

  return found.sort((a, b) => {
    if (b.distance !== a.distance) return b.distance - a.distance;
    const ordDiff = (nodeOrder.get(a.nodeId) ?? 0) - (nodeOrder.get(b.nodeId) ?? 0);
    if (ordDiff !== 0) return ordDiff;
    return (branchRank.get(a.branchKey) ?? 0) - (branchRank.get(b.branchKey) ?? 0);
  });
}

function isUpstreamWorkflowThread(input: {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly actorThreadId: string;
  readonly ownerThreadId: string;
  readonly actorNodeId?: string | null;
}): boolean {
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

  const visited = new Set<string>(starts.map((s) => makeNodeStateKey(s.nodeId, s.branchKey)));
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
      const key = makeNodeStateKey(prev.nodeId, prev.branchKey);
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
  const anchors = item.receiptAnchors.slice(-MAX_HANDOFF_RECEIPTS_PER_NODE).map((anchor) => {
    const cleanId = anchor.receiptId.trim().replace(/^#+/, "");
    const argText = anchor.argsSummary
      ? sanitizeHandoffText(anchor.argsSummary, MAX_ANCHOR_ARG_CHARS)
      : "";
    return `#${cleanId} (${argText ? `${anchor.toolName} ${argText}` : anchor.toolName})`;
  });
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

function formatUpstreamWorkflowHandoffBlock(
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

/* -------------------------------------------------------------------------- */
/* Pure WorkflowKernel State Machine & Join Evaluation                        */
/* -------------------------------------------------------------------------- */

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
      ? {
          decision: "silent_drop",
          reason: "No verified branch; silently dropping shadow run.",
        }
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
      effects.push({
        kind: "dispatch_task_node",
        nodeId: target.nodeId,
        branchKey,
        snapshotId,
      });
    } else if (target.kind === "verify_gate") {
      upsertNodeState(
        nextStates,
        target.nodeId,
        branchKey,
        { status: "pending", snapshotId },
        nowIso,
      );
      effects.push({
        kind: "run_host_verify",
        nodeId: target.nodeId,
        branchKey,
        snapshotId,
      });
    } else if (isBranchSettledAtJoin(idx, nextStates, target.nodeId)) {
      upsertNodeState(nextStates, target.nodeId, "main", { status: "running" }, nowIso);
      effects.push({
        kind: "evaluate_join",
        nodeId: target.nodeId,
        branchKey: "main",
      });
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
          ? {
              kind: "run_host_verify",
              nodeId: loopEdge.toNodeId,
              branchKey,
              snapshotId,
            }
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
      ? [
          {
            kind: "evaluate_join",
            nodeId: downstreamJoin.nodeId,
            branchKey: "main",
          },
        ]
      : [];
    return {
      nodeStates: nextStates,
      edgeBounces: nextBounces,
      nextRunStatus: "running",
      effects,
    };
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
  const nextStates: Record<string, WorkflowNodeRuntimeState> = {
    ...input.nodeStates,
  };
  const nextBounces: Record<string, number> = { ...input.edgeBounces };

  if (outcome.kind === "task_completed" && outcome.reviewRejected) {
    const reason = outcome.feedback ?? "Review rejected.";
    upsertNodeState(
      nextStates,
      completedNodeId,
      branchKey,
      {
        status: "failed",
        snapshotId: outcome.snapshotId,
        errorMessage: reason,
        endedAt: nowIso,
      },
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
    {
      status: "passed",
      snapshotId: nextSnap,
      errorMessage: null,
      endedAt: nowIso,
    },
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

/* -------------------------------------------------------------------------- */
/* Builtin & Filesystem Workflow Presets                                      */
/* -------------------------------------------------------------------------- */

const WORKFLOW_FILE_EXTS = [".yaml", ".yml", ".json"] as const;

type ExternalWorkflowPresetInput =
  | {
      readonly presetSource: "project" | "global";
      readonly filePath?: string;
      readonly rawText: string;
      readonly readError?: undefined;
    }
  | {
      readonly presetSource: "project" | "global";
      readonly filePath?: string;
      readonly readError: string;
      readonly rawText?: undefined;
    };

type ResolvedWorkflowPresetResult =
  | {
      readonly ok: true;
      readonly presetId: WorkflowPresetId;
      readonly presetSource: WorkflowPresetSource;
      readonly blueprint: WorkflowBlueprint;
    }
  | {
      readonly ok: false;
      readonly code: "preset_not_found" | "invalid_blueprint";
      readonly errors: readonly WorkflowValidationError[];
    };

function resolveGlobalWorkflowsDir(
  overrideDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = overrideDir?.trim() || env.DESK_GLOBAL_WORKFLOWS_DIR?.trim();
  return custom || path.join(os.homedir(), ".grokbot", "workflows");
}

function findPresetFileInDir(dir: string | null, presetId: WorkflowPresetId): string | null {
  if (!dir || !existsSync(dir)) return null;
  for (const ext of WORKFLOW_FILE_EXTS) {
    const candidate = path.join(dir, `${presetId}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function readCandidatePresetFile(
  filePath: string,
  presetSource: "project" | "global",
): ExternalWorkflowPresetInput {
  try {
    return {
      presetSource,
      filePath,
      rawText: readFileSync(filePath, "utf8"),
    };
  } catch (error) {
    return {
      presetSource,
      filePath,
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

function readExternalWorkflowPresetFile(options: {
  readonly presetId: string;
  readonly workspacePath?: string | null;
  readonly globalWorkflowsDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): ExternalWorkflowPresetInput | null {
  const idCheck = workflowPresetIdSchema.safeParse(options.presetId);
  if (!idCheck.success) return null;
  const presetId = idCheck.data;

  const projectDir = options.workspacePath
    ? path.join(options.workspacePath, ".grokbot", "workflows")
    : null;
  const projectFile = findPresetFileInDir(projectDir, presetId);
  if (projectFile) return readCandidatePresetFile(projectFile, "project");

  const globalDir = resolveGlobalWorkflowsDir(options.globalWorkflowsDir, options.env);
  const globalFile = findPresetFileInDir(globalDir, presetId);
  if (globalFile) return readCandidatePresetFile(globalFile, "global");

  return null;
}

function listAvailableWorkflowPresetIds(options?: {
  readonly workspacePath?: string | null;
  readonly globalWorkflowsDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Array<{ presetId: WorkflowPresetId; presetSource: WorkflowPresetSource }> {
  const seen = new Map<WorkflowPresetId, WorkflowPresetSource>();
  const scanDir = (dir: string | null, source: "project" | "global") => {
    if (!dir || !existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      const ext = WORKFLOW_FILE_EXTS.find((e) => entry.endsWith(e));
      if (!ext) continue;
      const slug = entry.slice(0, -ext.length);
      const parsed = workflowPresetIdSchema.safeParse(slug);
      if (parsed.success && !seen.has(parsed.data)) {
        seen.set(parsed.data, source);
      }
    }
  };
  scanDir(
    options?.workspacePath ? path.join(options.workspacePath, ".grokbot", "workflows") : null,
    "project",
  );
  scanDir(resolveGlobalWorkflowsDir(options?.globalWorkflowsDir, options?.env), "global");
  for (const builtinId of workflowBuiltinPresetIdSchema.options) {
    if (!seen.has(builtinId)) seen.set(builtinId, "builtin");
  }
  return [...seen.entries()].map(([presetId, presetSource]) => ({
    presetId,
    presetSource,
  }));
}

function clampNodeTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replaceAll("\0", "").trim();
  const chars = [...cleaned];
  if (chars.length < 2) return fallback;
  return chars.slice(0, 16).join("");
}

function clampBlueprintTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replaceAll("\0", "").trim();
  const chars = [...cleaned];
  if (chars.length === 0) return fallback;
  return chars.slice(0, 80).join("");
}

function resolveBounceLimit(maxBounces: number | undefined, fallback = 3): number {
  if (maxBounces === undefined || !Number.isInteger(maxBounces)) return fallback;
  return Math.min(MAX_LOOP_BOUNCES, Math.max(1, maxBounces));
}

function resolveVerifyGatePredicate(verifyCommand?: string): WorkflowVerifyGatePredicate {
  const trimmed = verifyCommand?.trim();
  if (trimmed && trimmed.length > 0) {
    return { kind: "script_exit_zero", command: trimmed };
  }
  return { kind: "receipt_status" };
}

function normalizeBranchLabels(
  branches: readonly string[] | undefined,
  defaults: readonly string[],
): string[] {
  const source = branches && branches.length >= 2 ? branches : defaults;
  return source
    .slice(0, MAX_FORK_BRANCHES)
    .map((item, idx) => clampNodeTitle(item, `分支${idx + 1}`));
}

function optionalPacks(
  packs?: readonly CapabilityPackId[],
): { capabilityPacks: CapabilityPackId[] } | Record<string, never> {
  return packs && packs.length > 0 ? { capabilityPacks: [...packs] } : {};
}

function buildArenaCompareBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "多方案并行实测赛马");
  const goal = args.prompt?.trim() || "请独立实现并验证当前任务需求。";
  const labels = normalizeBranchLabels(args.branches, ["方案一", "方案二"]);
  const gate = resolveVerifyGatePredicate(args.verifyCommand);
  const packs = optionalPacks(args.capabilityPacks);

  const nodes: WorkflowNode[] = [
    {
      kind: "task",
      nodeId: "prepare",
      title: "方案拆解",
      agentType: "scout",
      promptTemplate:
        "只读审阅当前工作区根目录并输出统一的根目录文件路径与测试接口契约。" +
        "严禁编写任何实现代码，严禁诱导下游分支创建 branchA/、branchB/ 等隔离子目录（所有分支均已在各自独立沙箱根目录运行）：\n" +
        goal,
      sandboxMode: "readonly_shared",
      ...packs,
    },
  ];
  const edges: WorkflowEdge[] = [];
  const forkBranches: WorkflowForkBranch[] = [];

  for (let i = 0; i < labels.length; i += 1) {
    const num = i + 1;
    const branchKey = `branch_${num}`;
    const label = labels[i] as string;
    const implId = `impl_${branchKey}`;
    const verifyId = `verify_${branchKey}`;

    forkBranches.push({
      branchKey,
      label,
      targetNodeId: implId,
      promptOverride:
        `你正在执行并行赛马分支「${label}」（位于独立拷贝沙箱根目录）。请严格按上游统一契约直接在沙箱根目录实现并运行实证验证（禁止创建分支子目录）：\n` +
        goal,
    });
    nodes.push(
      {
        kind: "task",
        nodeId: implId,
        title: clampNodeTitle(label, `方案${num}`),
        agentType: "worker",
        promptTemplate:
          `直接在当前隔离沙箱根目录内完成「${label}」方案实现并验证结果（禁止新建分支子目录）：\n` +
          goal,
        sandboxMode: "cow_isolated",
        ...packs,
      },
      {
        kind: "verify_gate",
        nodeId: verifyId,
        title: clampNodeTitle(`验证${label}`, `验证${num}`),
        gate,
        onFail: "escalate",
      },
    );
    edges.push(
      {
        kind: "next",
        edgeId: `edge_${implId}_to_${verifyId}`,
        fromNodeId: implId,
        toNodeId: verifyId,
      },
      {
        kind: "next",
        edgeId: `edge_${verifyId}_to_join`,
        fromNodeId: verifyId,
        toNodeId: "join_arena",
      },
    );
  }

  nodes.push({
    kind: "join",
    nodeId: "join_arena",
    title: "实证对比裁决",
    joinMode: "human_compare_pick",
    waitPolicy: "all_settled",
  });
  edges.unshift({
    kind: "fork",
    edgeId: "edge_fork_arena",
    fromNodeId: "prepare",
    branches: forkBranches,
  });

  return {
    id: "arena-compare",
    title,
    entryNodeId: "prepare",
    autoPromoteOnVerify: false,
    nodes,
    edges,
  };
}

function buildTddCriticLoopBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "测试先行与挑刺闭环");
  const goal = args.prompt?.trim() || "请先编写可复现的失败测试，再实现并通过复核。";
  const maxBounces = resolveBounceLimit(args.maxBounces, 3);
  const gate = resolveVerifyGatePredicate(args.verifyCommand);
  const packs = optionalPacks(args.capabilityPacks);

  return {
    id: "tdd-critic-loop",
    title,
    entryNodeId: "write_tests",
    autoPromoteOnVerify: false,
    nodes: [
      {
        kind: "task",
        nodeId: "write_tests",
        title: "先写测试与约束",
        agentType: "tester",
        writeScope: [...TESTER_DEFAULT_WRITE_SCOPE],
        promptTemplate: `以严格评审与测试作者视角，仅在测试目录/测试文件内先编写覆盖目标需求与边界条件的测试或验收用例：\n${goal}`,
        sandboxMode: "cow_isolated",
        sessionSlot: "critic",
        ...packs,
      },
      {
        kind: "task",
        nodeId: "implement",
        title: "编写功能实现",
        agentType: "worker",
        promptTemplate: `根据已建立的测试与验收要求完成最小清晰实现，并确保全部测试通过：\n${goal}`,
        sandboxMode: "cow_isolated",
        ...packs,
      },
      {
        kind: "verify_gate",
        nodeId: "verify_tests",
        title: "测试实证门禁",
        gate,
        onFail: "loop",
      },
      {
        kind: "task",
        nodeId: "critic_review",
        title: "同人只读复核",
        agentType: "reviewer",
        promptTemplate: `以同一审查上下文只读复核实现改动、测试真实性与潜在回归问题：\n${goal}\n\n[强制裁决格式] 回复末尾必须单独一行输出严格封闭标签 <verdict>PASS</verdict>（仅在完全通过时）或 <verdict>REJECT</verdict>（存在缺陷或未充分验证时）。缺失或非法标签将被按 Fail-Closed 规则判为 REJECT 打回。`,
        sandboxMode: "readonly_shared",
        sessionSlot: "critic",
        ...packs,
      },
      {
        kind: "join",
        nodeId: "join_review",
        title: "人工验收晋升",
        joinMode: "single_review_promote",
        waitPolicy: "all_settled",
      },
    ],
    edges: [
      {
        kind: "next",
        edgeId: "edge_tests_to_impl",
        fromNodeId: "write_tests",
        toNodeId: "implement",
      },
      {
        kind: "next",
        edgeId: "edge_impl_to_verify",
        fromNodeId: "implement",
        toNodeId: "verify_tests",
      },
      {
        kind: "loop",
        edgeId: "edge_verify_bounce",
        fromNodeId: "verify_tests",
        toNodeId: "implement",
        maxBounces,
        onCondition: "gate_failed",
      },
      {
        kind: "next",
        edgeId: "edge_verify_to_review",
        fromNodeId: "verify_tests",
        toNodeId: "critic_review",
      },
      {
        kind: "loop",
        edgeId: "edge_review_bounce",
        fromNodeId: "critic_review",
        toNodeId: "implement",
        maxBounces,
        onCondition: "review_rejected",
      },
      {
        kind: "next",
        edgeId: "edge_review_to_join",
        fromNodeId: "critic_review",
        toNodeId: "join_review",
      },
    ],
  };
}

function buildParallelResearchBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "多路并行调研汇总");
  const goal = args.prompt?.trim() || "请并行调研多个子议题并汇总成带溯源的报告。";
  const labels = normalizeBranchLabels(args.branches, ["子题调研一", "子题调研二"]);
  const packs = optionalPacks(args.capabilityPacks);
  const researchPacks: CapabilityPackId[] =
    args.capabilityPacks && !args.capabilityPacks.includes("web_search_fetch")
      ? [...args.capabilityPacks]
      : ["web_search_fetch"];

  const nodes: WorkflowNode[] = [
    {
      kind: "task",
      nodeId: "scope_research",
      title: "拆解调研子题",
      agentType: "scout",
      promptTemplate: `明确各并行子议题的检索范围与引用要求：\n${goal}`,
      sandboxMode: "readonly_shared",
      ...packs,
    },
  ];
  const edges: WorkflowEdge[] = [];
  const forkBranches: WorkflowForkBranch[] = [];

  for (let i = 0; i < labels.length; i += 1) {
    const num = i + 1;
    const branchKey = `research_${num}`;
    const label = labels[i] as string;
    const nodeId = `collect_${branchKey}`;

    forkBranches.push({
      branchKey,
      label,
      targetNodeId: nodeId,
      promptOverride: `仅针对子议题「${label}」开展只读联网检索与事实核验，保留来源链接：\n${goal}`,
    });
    nodes.push({
      kind: "task",
      nodeId,
      title: clampNodeTitle(label, `调研${num}`),
      agentType: "scout",
      promptTemplate: `只读检索子议题「${label}」并输出带来源的要点摘要：\n${goal}`,
      sandboxMode: "readonly_shared",
      capabilityPacks: researchPacks,
    });
    edges.push({
      kind: "next",
      edgeId: `edge_${nodeId}_to_join`,
      fromNodeId: nodeId,
      toNodeId: "join_research",
    });
  }

  nodes.push(
    {
      kind: "join",
      nodeId: "join_research",
      title: "汇流调研存根",
      joinMode: "auto_disjoint_merge",
      waitPolicy: "all_settled",
    },
    {
      kind: "task",
      nodeId: "synthesize",
      title: "汇总成文",
      agentType: "worker",
      promptTemplate: `综合各并行调研分支的实证材料与出处，撰写完整结构化报告：\n${goal}`,
      sandboxMode: "cow_isolated",
      ...packs,
    },
  );
  edges.unshift({
    kind: "fork",
    edgeId: "edge_fork_research",
    fromNodeId: "scope_research",
    branches: forkBranches,
  });
  edges.push({
    kind: "next",
    edgeId: "edge_join_to_synthesize",
    fromNodeId: "join_research",
    toNodeId: "synthesize",
  });

  return {
    id: "parallel-research",
    title,
    entryNodeId: "scope_research",
    autoPromoteOnVerify: false,
    nodes,
    edges,
  };
}

function buildShadowSelfHealBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "后台静默影子自愈");
  const goal = args.prompt?.trim() || "请在隔离沙箱中复现并尝试修复问题，仅在实测通过后提交审查。";
  const gate = resolveVerifyGatePredicate(args.verifyCommand);
  const packs = optionalPacks(args.capabilityPacks);

  return {
    id: "shadow-self-heal",
    title,
    entryNodeId: "shadow_fix",
    autoPromoteOnVerify: false,
    nodes: [
      {
        kind: "task",
        nodeId: "shadow_fix",
        title: "影子复现试修",
        agentType: "worker",
        promptTemplate: `在隔离沙箱内定位根因并做最小化修复，严禁改动无关文件：\n${goal}`,
        sandboxMode: "cow_isolated",
        ...packs,
      },
      {
        kind: "verify_gate",
        nodeId: "verify_heal",
        title: "实测验证门禁",
        gate,
        onFail: "silent_drop",
      },
      {
        kind: "join",
        nodeId: "join_heal",
        title: "静默过滤推送",
        joinMode: "silent_drop_if_unverified",
        waitPolicy: "all_settled",
      },
    ],
    edges: [
      {
        kind: "next",
        edgeId: "edge_fix_to_verify",
        fromNodeId: "shadow_fix",
        toNodeId: "verify_heal",
      },
      {
        kind: "next",
        edgeId: "edge_verify_to_join",
        fromNodeId: "verify_heal",
        toNodeId: "join_heal",
      },
    ],
  };
}

const PRESET_BUILDERS: Readonly<
  Record<WorkflowBuiltinPresetId, (args?: WorkflowPresetBuildArgs) => WorkflowBlueprint>
> = Object.freeze({
  "arena-compare": buildArenaCompareBlueprint,
  "tdd-critic-loop": buildTddCriticLoopBlueprint,
  "parallel-research": buildParallelResearchBlueprint,
  "shadow-self-heal": buildShadowSelfHealBlueprint,
});

function buildPresetBlueprint(
  presetId: WorkflowBuiltinPresetId,
  args?: WorkflowPresetBuildArgs,
): WorkflowBlueprint {
  return PRESET_BUILDERS[presetId](args);
}

function parseAndValidateExternalDocument(params: {
  externalPreset: ExternalWorkflowPresetInput;
  presetId: WorkflowPresetId;
  mergedArgs: Readonly<Record<string, unknown>>;
  titleOverride?: string | undefined;
  topicCapabilityPacks?: readonly CapabilityPackId[] | undefined;
}): ResolvedWorkflowPresetResult {
  if ("readError" in params.externalPreset && typeof params.externalPreset.readError === "string") {
    return {
      ok: false,
      code: "invalid_blueprint",
      errors: [
        {
          code: "invalid_blueprint_syntax",
          message: params.externalPreset.readError,
        },
      ],
    };
  }

  let parsedDoc: unknown;
  try {
    parsedDoc = parseDeclarativeWorkflowDocument(params.externalPreset.rawText);
  } catch (error) {
    return {
      ok: false,
      code: "invalid_blueprint",
      errors: [
        {
          code: "invalid_blueprint_syntax",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }

  const substituted = substituteBlueprintArgs(parsedDoc, params.mergedArgs);
  const candidateObj =
    substituted && typeof substituted === "object" && !Array.isArray(substituted)
      ? {
          id: params.presetId,
          ...(substituted as Record<string, unknown>),
          ...(params.titleOverride ? { title: params.titleOverride } : {}),
        }
      : substituted;

  const schemaRes = workflowBlueprintSchema.safeParse(candidateObj);
  if (!schemaRes.success) {
    return {
      ok: false,
      code: "invalid_blueprint",
      errors: schemaRes.error.issues.map((iss) => ({
        code: "invalid_blueprint_syntax" as const,
        message: `${iss.path.join(".") || "blueprint"}: ${iss.message}`,
      })),
    };
  }

  const dagCheck = validateBlueprint(schemaRes.data, params.topicCapabilityPacks);
  if (!dagCheck.ok) {
    return { ok: false, code: "invalid_blueprint", errors: dagCheck.errors };
  }
  return {
    ok: true,
    presetId: params.presetId,
    presetSource: params.externalPreset.presetSource,
    blueprint: schemaRes.data,
  };
}

function resolveWorkflowPreset(input: {
  readonly presetId: string;
  readonly externalPreset?: ExternalWorkflowPresetInput | null;
  readonly workspacePath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly presetArgs?: WorkflowPresetBuildArgs;
  readonly topicCapabilityPacks?: readonly CapabilityPackId[];
}): ResolvedWorkflowPresetResult {
  const idCheck = workflowPresetIdSchema.safeParse(input.presetId);
  if (!idCheck.success) {
    return {
      ok: false,
      code: "preset_not_found",
      errors: [
        {
          code: "invalid_blueprint_syntax",
          message: `Invalid presetId "${input.presetId}".`,
        },
      ],
    };
  }
  const presetId = idCheck.data;
  const mergedArgs: Record<string, unknown> = {
    ...(input.args ?? {}),
    ...(input.presetArgs?.title ? { title: input.presetArgs.title } : {}),
    ...(input.presetArgs?.prompt ? { prompt: input.presetArgs.prompt } : {}),
    ...(input.presetArgs?.verifyCommand ? { verifyCommand: input.presetArgs.verifyCommand } : {}),
    ...(input.presetArgs?.maxBounces !== undefined
      ? { maxBounces: input.presetArgs.maxBounces }
      : {}),
  };

  const effectiveExternal =
    input.externalPreset !== undefined
      ? input.externalPreset
      : input.workspacePath !== undefined || input.env !== undefined
        ? readExternalWorkflowPresetFile({
            presetId,
            ...(input.workspacePath !== undefined ? { workspacePath: input.workspacePath } : {}),
            ...(input.env !== undefined ? { env: input.env } : {}),
          })
        : null;

  if (effectiveExternal) {
    return parseAndValidateExternalDocument({
      externalPreset: effectiveExternal,
      presetId,
      mergedArgs,
      titleOverride: input.presetArgs?.title,
      topicCapabilityPacks: input.topicCapabilityPacks,
    });
  }

  const builtinCheck = workflowBuiltinPresetIdSchema.safeParse(presetId);
  if (builtinCheck.success) {
    const blueprint = buildPresetBlueprint(builtinCheck.data, input.presetArgs);
    const dagCheck = validateBlueprint(blueprint, input.topicCapabilityPacks);
    if (!dagCheck.ok) {
      return { ok: false, code: "invalid_blueprint", errors: dagCheck.errors };
    }
    return {
      ok: true,
      presetId,
      presetSource: "builtin",
      blueprint,
    };
  }

  return {
    ok: false,
    code: "preset_not_found",
    errors: [
      {
        code: "invalid_blueprint_syntax",
        message: `Workflow preset "${presetId}" not found in project (.grokbot/workflows), global (~/.grokbot/workflows), or builtin presets.`,
      },
    ],
  };
}

type CriticVerdictReason =
  | "explicit_pass"
  | "explicit_reject"
  | "missing_tag"
  | "invalid_value"
  | "conflicting_tags";

const VERDICT_TAG_RE = /<verdict>([\s\S]*?)<\/verdict>/g;

function parseCriticVerdict(rawText: string): {
  readonly verdict: "PASS" | "REJECT";
  readonly reason: CriticVerdictReason;
} {
  if (!rawText) return { verdict: "REJECT", reason: "missing_tag" };
  const values: string[] = [];
  VERDICT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null = VERDICT_TAG_RE.exec(rawText);
  while (match) {
    values.push((match[1] ?? "").trim());
    match = VERDICT_TAG_RE.exec(rawText);
  }
  if (values.length === 0) return { verdict: "REJECT", reason: "missing_tag" };
  for (const v of values) {
    if (v !== "PASS" && v !== "REJECT") return { verdict: "REJECT", reason: "invalid_value" };
  }
  const hasPass = values.includes("PASS");
  const hasReject = values.includes("REJECT");
  if (hasPass && hasReject) return { verdict: "REJECT", reason: "conflicting_tags" };
  return hasPass
    ? { verdict: "PASS", reason: "explicit_pass" }
    : { verdict: "REJECT", reason: "explicit_reject" };
}

export const WORKFLOW_PRESETS = Object.freeze({
  "arena-compare": buildArenaCompareBlueprint,
  "tdd-critic-loop": buildTddCriticLoopBlueprint,
  "parallel-research": buildParallelResearchBlueprint,
  "shadow-self-heal": buildShadowSelfHealBlueprint,
  build: buildPresetBlueprint,
  resolve: resolveWorkflowPreset,
  parseCriticVerdict,
  readExternalFile: readExternalWorkflowPresetFile,
  listAvailableIds: listAvailableWorkflowPresetIds,
  resolveGlobalDir: resolveGlobalWorkflowsDir,
  ids: workflowBuiltinPresetIdSchema.options,
});
