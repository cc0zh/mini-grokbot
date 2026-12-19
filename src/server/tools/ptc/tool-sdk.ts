import type { DefinedTool } from "../tool-core.js";
import type { PtcTool } from "./contracts.js";

export const PTC_DIRECT_ONLY = Object.freeze([
  "run_code",
  "ask",
  "spawn_subagent",
  "activate_skill",
  "todo_write",
  "memory_rule_write",
]);
const reserved = new Set(["__proto__", "prototype", "constructor"]);
type Schema = Record<string, unknown>;
type Signature = Pick<DefinedTool, "parameters" | "descriptor">;
const isRecord = (value: unknown): value is Schema =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const quote = (value: string) => JSON.stringify(value);
const literal = (value: unknown) =>
  value === null || ["boolean", "string", "number"].includes(typeof value)
    ? JSON.stringify(value)
    : "unknown";
const identifier = (name: string) => (/^[A-Za-z_$][\w$]*$/u.test(name) ? name : quote(name));
const singleLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const signature =
  "type ToolResult<T = Record<string, unknown> | undefined> = { status: 'succeeded' | 'failed'; isError: boolean; output?: string; data?: T; truncation?: { truncated: boolean | 'unknown' }; error?: { code: string; message: string; toolCallId?: string; raw?: unknown } };";

export function isPtcChild(tool: Signature) {
  const { descriptor: d } = tool;
  return (
    !PTC_DIRECT_ONLY.includes(d.id) &&
    !reserved.has(d.id) &&
    d.controlPlaneGroup !== "control" &&
    d.risk !== "control" &&
    (d.workerBuiltIn === true || d.capabilityPack !== undefined)
  );
}

function resolve(root: unknown, ref: string) {
  if (!/^#\/(?:\$defs|definitions)\//u.test(ref)) return undefined;
  let node = root;
  for (const segment of ref.slice(2).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

// Each unguarded alias dependency is an edge. Object members and array
// elements guard recursion, unions and intersections do not.
function compile(tool: Signature, names: Set<string>) {
  const name = tool.descriptor.id;
  const root: unknown = tool.parameters;
  const aliases = new Map<string, { name: string; expression: string }>();
  const graph = new Map<string, Set<string>>();
  function reaches(from: string, to: string) {
    const visit = [from];
    const seen = new Set<string>();
    while (visit.length) {
      const next = visit.pop();
      if (next === undefined || seen.has(next)) continue;
      if (next === to) return true;
      seen.add(next);
      for (const dep of graph.get(next) ?? []) visit.push(dep);
    }
    return false;
  }
  function reference(ref: unknown, depth: number, owner?: string) {
    if (typeof ref !== "string") return "unknown";
    const target = resolve(root, ref);
    if (target === undefined) return "unknown";
    if (owner !== undefined) {
      if (reaches(ref, owner)) return "unknown";
      graph.get(owner)?.add(ref);
    }
    const known = aliases.get(ref);
    if (known) return known.name;
    const tail = ref
      .slice(ref.lastIndexOf("/") + 1)
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
    const base = `T_${name}_${tail || "Ref"}`.replace(/[^\w$]/gu, "_");
    let aliasName = base;
    for (let i = 2; names.has(aliasName); i++) aliasName = `${base}_${i}`;
    names.add(aliasName);
    const alias = { name: aliasName, expression: "unknown" };
    aliases.set(ref, alias);
    graph.set(ref, new Set());
    alias.expression = render(target, depth + 1, ref);
    return aliasName;
  }
  function members(node: Schema, depth: number, top: boolean) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const result: string[] = [];
    if (isRecord(node.properties)) {
      for (const [key, value] of Object.entries(node.properties)) {
        const note =
          top && isRecord(value) && typeof value.description === "string"
            ? singleLine(value.description)
            : "";
        result.push(
          `${identifier(key)}${required.has(key) ? "" : "?"}: ${render(value, depth + 1)};${note ? ` // ${note}` : ""}`,
        );
      }
    }
    if (result.length && node.additionalProperties !== false)
      result.push("[key: string]: unknown;");
    return result;
  }
  function render(node: unknown, depth: number, owner?: string): string {
    if (depth > 12) return "unknown";
    if (node === false) return "never";
    if (!isRecord(node)) return "unknown";
    if ("$ref" in node) return reference(node.$ref, depth, owner);
    if ("const" in node) return literal(node.const);
    if (Array.isArray(node.enum)) return node.enum.map(literal).join(" | ") || "never";
    for (const pair of ["oneOf", "anyOf", "allOf"]) {
      const part = node[pair];
      if (Array.isArray(part))
        return (
          part
            .map((v) => `(${render(v, depth + 1, owner)})`)
            .join(pair === "allOf" ? " & " : " | ") || (pair === "allOf" ? "unknown" : "never")
        );
    }
    if (Array.isArray(node.type))
      return (
        node.type.map((type) => render({ ...node, type }, depth + 1, owner)).join(" | ") || "never"
      );
    switch (node.type) {
      case "string":
      case "null":
      case "boolean":
        return node.type;
      case "integer":
      case "number":
        return "number";
      case "array":
        return `Array<${render(node.items, depth + 1)}>`;
      case "object": {
        const fields = members(node, depth, depth === 0);
        if (!fields.length)
          return `Record<string, ${render(node.additionalProperties, depth + 1)}>`;
        return depth === 0 ? `{\n    ${fields.join("\n    ")}\n  }` : `{ ${fields.join(" ")} }`;
      }
      default:
        return "unknown";
    }
  }
  const line = `  ${identifier(name)}(args: ${render(root, 0)}): Promise<ToolResult>;`;
  return { line, aliases: [...aliases.values()].map((a) => `type ${a.name} = ${a.expression};`) };
}

export function renderPtcToolSdk(tools: readonly Signature[]) {
  const used = new Set<string>();
  const signatures = tools
    .filter(isPtcChild)
    .sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id))
    .map((tool) => compile(tool, used));
  return [
    signature,
    ...signatures.flatMap((s) => s.aliases),
    "declare const tools: {",
    ...signatures.map((s) => s.line),
    "};",
  ].join("\n");
}

export function ptcCatalog(all: readonly Signature[], allowed: ReadonlySet<string>) {
  const children = all.filter(isPtcChild);
  const tools: PtcTool[] = children.map(({ descriptor: d }) => ({
    name: d.id,
    ...(allowed.has(d.id) ? {} : { hidden: true }),
    executionMode:
      d.risk === "read" &&
      d.fileAccess !== "write" &&
      !d.scriptExecution &&
      d.executionMode === "parallel"
        ? "parallel"
        : "sequential",
  }));
  const excluded = new Set(PTC_DIRECT_ONLY);
  for (const tool of all) if (!isPtcChild(tool)) excluded.add(tool.descriptor.id);
  return {
    tools,
    directOnly: [...excluded].sort(),
    sdk: renderPtcToolSdk(children.filter((t) => allowed.has(t.descriptor.id))),
  };
}
