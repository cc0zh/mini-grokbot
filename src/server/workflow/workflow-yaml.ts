import type { AgentType } from "../../shared/agent-primitives.js";
import type { WorkflowBlueprint } from "../../shared/workflow-protocol.js";
import { AGENT_TYPE_IDS } from "../infra/agent-catalog.js";
import type { WorkflowValidationError } from "./workflow-types.js";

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
): {
  nextIndex: number;
  nextQuote: '"' | "'" | null;
} {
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
      out.push({ indent: cur.indent, text: prefix, blockValue: consumed.value });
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

export function parseDeclarativeWorkflowDocument(rawText: string): unknown {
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

export function substituteBlueprintArgs(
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

export function validateBlueprintAgentAndSandboxConstraints(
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
