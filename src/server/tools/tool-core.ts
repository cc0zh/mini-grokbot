import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import type {
  AgentType,
  CapabilityPackId,
  SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type { PtcStorePort, SessionKind } from "../../shared/session-protocol.js";
import { MAX_CALLER_DEPTH, TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import type { AttachmentCasStore } from "../infra/attachment-cas.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_REL_DIR,
} from "../infra/exec-argv.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";

import { SnapshotMergePolicy } from "../workspace/snapshots.js";
import { resolveSafeWorkspacePath } from "../workspace/workspace-fs.js";
import type { ControlToolInputs } from "./control-tools.js";
import type { ToolGate } from "./tool-gate.js";
import type { WebToolInputs } from "./web-tools.js";
import type { WorkerSessionToolInputs } from "./worker-session-tools.js";

export type ToolHandlerInputMap = ControlToolInputs & WorkerSessionToolInputs & WebToolInputs;

export type TypedToolHandlerMap = {
  readonly [K in keyof ToolHandlerInputMap]?: (
    input: ToolHandlerInputMap[K],
  ) => Promise<unknown> | unknown;
};

export interface ToolDescriptor {
  readonly id: string;
  readonly label: string;
  readonly progressPhrase: string;
  readonly risk: "read" | "control" | "write";
  readonly executionMode?: "sequential" | "parallel";
  readonly controlPlaneGroup?: "control" | "shared";
  readonly capabilityPack?: CapabilityPackId;
  readonly workerBuiltIn?: boolean;
  readonly coworkerOnly?: boolean;
  readonly workerScopePolicy?: "default" | "topic_only_write";
  readonly delegatedPolicy?: "allow" | "forbid" | "list_action_only" | "topic_scope_only";
  readonly maxCallerDepth?: number;
  readonly allowedAgentTypes?: readonly AgentType[];
  readonly fileAccess?: "read" | "write";
  readonly writeScopeGatedForAgentTypes?: readonly AgentType[];
  readonly detailField?: string;
  readonly detailFormat?: "text" | "hostname";
  readonly forbidInWorkflowNode?: boolean;
  readonly idempotentSessionState?: boolean;
  readonly scriptExecution?: boolean;
  readonly capturesTreeHash?: boolean;
  readonly multiFileRead?: boolean;
}

export interface ToolPolicyRegistryView {
  readonly descriptors: readonly ToolDescriptor[];
  readonly allToolIds: readonly string[];
  readonly secretaryControlToolIds: readonly string[];
  readonly secretaryToolIds: readonly string[];
  readonly secretaryToolSet: ReadonlySet<string>;
  readonly workerToolIds: readonly string[];
  readonly workerToolSet: ReadonlySet<string>;
  readonly get: (toolName: string) => ToolDescriptor | undefined;
  readonly isAllowedAtDepth: (toolName: string, depth: number) => boolean;
}

function validCallerDepth(depth: number): boolean {
  return Number.isInteger(depth) && depth >= 0 && depth <= MAX_CALLER_DEPTH;
}

function createToolPolicyRegistryView(
  descriptors: readonly ToolDescriptor[],
): ToolPolicyRegistryView {
  const byId = new Map<string, ToolDescriptor>();
  const secretaryControlToolIds: string[] = [];
  const secretaryToolIds: string[] = [];
  const workerToolIds: string[] = [];

  for (const raw of descriptors) {
    const entry = Object.freeze({ ...raw });
    if (byId.has(entry.id)) throw new Error(`Duplicate tool registration: ${entry.id}`);
    byId.set(entry.id, entry);
    if (entry.controlPlaneGroup === "control") secretaryControlToolIds.push(entry.id);
    if (entry.controlPlaneGroup !== undefined) secretaryToolIds.push(entry.id);
    if (entry.capabilityPack !== undefined || entry.workerBuiltIn === true) {
      workerToolIds.push(entry.id);
    }
  }

  return Object.freeze({
    descriptors: Object.freeze([...byId.values()]),
    allToolIds: Object.freeze([...byId.keys()]),
    secretaryControlToolIds: Object.freeze(secretaryControlToolIds),
    secretaryToolIds: Object.freeze(secretaryToolIds),
    secretaryToolSet: new Set(secretaryToolIds),
    workerToolIds: Object.freeze(workerToolIds),
    workerToolSet: new Set(workerToolIds),
    get: (toolName: string) => byId.get(toolName),
    isAllowedAtDepth: (toolName: string, depth: number) => {
      const entry = byId.get(toolName);
      if (!entry || !validCallerDepth(depth)) return false;
      return entry.maxCallerDepth === undefined || depth <= entry.maxCallerDepth;
    },
  });
}

const EMPTY_TOOL_POLICY_VIEW = createToolPolicyRegistryView([]);

export interface WorkerToolResolutionOptions {
  readonly writeScope?: readonly string[] | null | undefined;
  readonly sessionKind?: SessionKind | undefined;
  readonly sandboxMode?: SnapshotSandboxMode | undefined;
  readonly callerDepth?: number | undefined;
  readonly allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  readonly agentType?: AgentType | undefined;
  readonly workflowRunId?: string | null | undefined;
}

// Both discovery and execution apply these static constraints. Execution also
// checks live mounts, the target, write paths, trust, and mutation budgets.
export function toolRestriction(
  options: WorkerToolResolutionOptions,
  view: ToolPolicyRegistryView | undefined,
  name: string,
  risk?: ToolDescriptor["risk"],
) {
  const meta = view?.get(name);
  const { sessionKind = "coworker", agentType = "general", workflowRunId, callerDepth } = options;
  if (sessionKind !== "secretary") {
    if (meta?.coworkerOnly && sessionKind !== "coworker")
      return {
        code: "coworker_only_tool_forbidden",
        detail: `sessionKind=${sessionKind}`,
      } as const;
    if (workflowRunId && meta?.forbidInWorkflowNode)
      return {
        code: "workflow_nested_spawn_forbidden",
        detail: `workflowRunId=${workflowRunId}`,
      } as const;
    if (meta?.allowedAgentTypes && !meta.allowedAgentTypes.includes(agentType))
      return { code: "agent_type_tool_forbidden", detail: `agentType=${agentType}` } as const;
  }
  if (
    callerDepth !== undefined &&
    !(view ? view.isAllowedAtDepth(name, callerDepth) : validCallerDepth(callerDepth))
  )
    return { code: "caller_depth_forbidden", detail: `depth=${callerDepth}` } as const;
  if (options.sandboxMode === "readonly_shared" && (meta?.risk ?? risk) === "write")
    return { code: "readonly_sandbox_write_forbidden", detail: "readonly_shared" } as const;
  return null;
}

export function fileWriteScope(options: WorkerToolResolutionOptions, meta: ToolDescriptor) {
  return options.writeScope?.length
    ? options.writeScope
    : meta.writeScopeGatedForAgentTypes?.includes(options.agentType ?? "general")
      ? TESTER_DEFAULT_WRITE_SCOPE
      : null;
}

export function resolveWorkerPolicy(
  view: ToolPolicyRegistryView,
  mounted: readonly CapabilityPackId[],
  options: WorkerToolResolutionOptions = {},
) {
  const allowedPacks = mounted.filter(
    (pack) => options.allowedPacks == null || options.allowedPacks.includes(pack),
  );
  const tools = view.descriptors.filter(
    (meta) =>
      view.workerToolSet.has(meta.id) &&
      (!meta.capabilityPack || allowedPacks.includes(meta.capabilityPack)) &&
      !toolRestriction(options, view, meta.id),
  );
  return {
    ...options,
    allowedPacks,
    toolIds: new Set(tools.map((tool) => tool.id)) as ReadonlySet<string>,
    canRunProjectExec: tools.some((tool) => tool.scriptExecution),
  } as const;
}
export type WorkerPolicy = ReturnType<typeof resolveWorkerPolicy>;

export function createTopicCapabilityRegistry(
  getTopicPackIds: (topicId: string) => readonly CapabilityPackId[],
  policyView: ToolPolicyRegistryView = EMPTY_TOOL_POLICY_VIEW,
) {
  return {
    policyView,
    resolveTopicPacks: getTopicPackIds,
    resolveAllowedWorkerTools(topicId: string, options?: WorkerToolResolutionOptions) {
      return [...resolveWorkerPolicy(policyView, getTopicPackIds(topicId), options).toolIds];
    },
  };
}
export type TopicCapabilityRegistry = ReturnType<typeof createTopicCapabilityRegistry>;

const utf8ByteLength = (text: string): number => Buffer.byteLength(text, "utf8");

function sliceUtf8PrefixByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  }
  return text.slice(0, end);
}

function sliceUtf8SuffixByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (utf8ByteLength(text.slice(mid)) <= maxBytes) hi = mid;
    else lo = mid + 1;
  }
  let start = lo;
  if (start > 0 && start < text.length) {
    const prev = text.charCodeAt(start - 1);
    const cur = text.charCodeAt(start);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

function formatTruncationFooter(
  totalLines: number,
  totalBytes: number,
  spillRelPath?: string,
  options?: { readonly captureTruncated?: boolean; readonly spillFailed?: boolean },
): string {
  const captureTruncated = options?.captureTruncated === true;
  const spillFailed = options?.spillFailed === true;
  let pathHint = "";
  if (spillRelPath) {
    const inspectHint = `use read_project_file(path="${spillRelPath}", offset=1, limit=200) or grep_project_files(pattern="...", path="${spillRelPath}") to inspect`;
    pathHint = captureTruncated
      ? `; output incomplete (2 MiB capture limit reached); captured output saved to ${spillRelPath} — ${inspectHint}`
      : `; full output saved to ${spillRelPath} — ${inspectHint}`;
  } else if (spillFailed) {
    pathHint = captureTruncated
      ? "; output incomplete (2 MiB capture limit reached; spill to disk failed)"
      : "; output incomplete (spill to disk failed)";
  } else if (captureTruncated) {
    pathHint = "; output incomplete (2 MiB capture limit reached)";
  }
  return `\n...[truncated: ${totalLines} lines, ${totalBytes}B${pathHint}]`;
}

function takeHeadLines(lines: readonly string[], maxLines: number, maxBytes: number): string {
  if (maxLines <= 0 || maxBytes <= 0 || lines.length === 0) return "";
  const picked: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < lines.length && picked.length < maxLines; i += 1) {
    const line = lines[i] ?? "";
    const addBytes = utf8ByteLength(line) + (picked.length > 0 ? 1 : 0);
    if (usedBytes + addBytes > maxBytes) {
      if (picked.length === 0) return sliceUtf8PrefixByCodePoints(line, maxBytes);
      break;
    }
    picked.push(line);
    usedBytes += addBytes;
  }
  return picked.join("\n");
}

function takeTailLines(lines: readonly string[], maxLines: number, maxBytes: number): string {
  if (maxLines <= 0 || maxBytes <= 0 || lines.length === 0) return "";
  const pickedReversed: string[] = [];
  let usedBytes = 0;
  for (let i = lines.length - 1; i >= 0 && pickedReversed.length < maxLines; i -= 1) {
    const line = lines[i] ?? "";
    const addBytes = utf8ByteLength(line) + (pickedReversed.length > 0 ? 1 : 0);
    if (usedBytes + addBytes > maxBytes) {
      if (pickedReversed.length === 0) return sliceUtf8SuffixByCodePoints(line, maxBytes);
      break;
    }
    pickedReversed.push(line);
    usedBytes += addBytes;
  }
  return pickedReversed.reverse().join("\n");
}

export function truncateToolOutputText(
  text: string,
  options: {
    readonly mode: "head" | "head_tail";
    readonly maxLines?: number;
    readonly maxBytes?: number;
    readonly spillRelPath?: string;
    readonly captureTruncated?: boolean;
    readonly spillFailed?: boolean;
  },
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly totalBytes: number;
} {
  const maxLines = Math.max(10, Math.trunc(options.maxLines ?? TOOL_OUTPUT_MAX_LINES));
  const maxBytes = Math.max(512, Math.trunc(options.maxBytes ?? TOOL_OUTPUT_MAX_BYTES));
  const totalBytes = utf8ByteLength(text);
  const normalized = text.replace(/\r\n/g, "\n");
  const totalLines = normalized.length === 0 ? 0 : normalized.split("\n").length;

  if (totalLines <= maxLines && totalBytes <= maxBytes && !options.captureTruncated) {
    return { text, truncated: false, totalLines, totalBytes };
  }

  const footer = formatTruncationFooter(totalLines, totalBytes, options.spillRelPath, {
    ...(options.captureTruncated ? { captureTruncated: true } : {}),
    ...(options.spillFailed ? { spillFailed: true } : {}),
  });
  const bodyMaxBytes = Math.max(128, maxBytes - utf8ByteLength(footer));
  const bodyMaxLines = Math.max(2, maxLines - 1);
  const lines = normalized.split("\n");

  if (options.mode === "head") {
    return {
      text: `${takeHeadLines(lines, bodyMaxLines, bodyMaxBytes)}${footer}`,
      truncated: true,
      totalLines,
      totalBytes,
    };
  }

  const sep = "\n...[omitted middle]...\n";
  const sepBytes = utf8ByteLength(sep);
  const halfBytes = Math.max(64, Math.floor((bodyMaxBytes - sepBytes) / 2));
  const halfLines = Math.max(1, Math.floor((bodyMaxLines - 1) / 2));
  const head = takeHeadLines(lines, halfLines, halfBytes);
  const tail = takeTailLines(
    lines,
    Math.max(1, bodyMaxLines - 1 - halfLines),
    bodyMaxBytes - sepBytes - utf8ByteLength(head),
  );
  return {
    text: `${head}${sep}${tail}${footer}`,
    truncated: true,
    totalLines,
    totalBytes,
  };
}

export interface PtcChildCall {
  readonly childToolCallId: string;
  readonly parentToolCallId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly signal: AbortSignal;
  waitForApproval<T>(approval: Promise<T>): Promise<T>;
}

export interface PtcChildResult {
  readonly status: "succeeded" | "failed";
  readonly isError: boolean;
  readonly output?: string;
  readonly data?: unknown;
  readonly truncation?: { truncated: boolean | "unknown" };
  readonly error?: { code: string; message: string; toolCallId: string; raw: unknown };
}

export interface PtcHostPort {
  readonly store?: PtcStorePort;
  child?(id: string): PtcChildCall | undefined;
  dispatch(call: PtcChildCall): Promise<PtcChildResult>;
}

export interface ToolContext {
  ptc?: PtcHostPort;
  spillOutput?: SpillOutput;
  gate?: ToolGate;
  topicId?: string | null;
  workspacePath?: string | null;
  executionRootDir?: string | null;
  readonlyMounts?: readonly CowReadonlyMount[];
  supportsVision?: boolean;
  attachmentCas?: AttachmentCasStore;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  activatedGlobalSkillDirs?: ReadonlySet<string> | readonly string[];
  beforeToolExecution?: (toolName: string) => Promise<void>;
  isTurnStale?: () => boolean;
  guardFileMutation?: (relPath: string) => Record<string, unknown> | null;
  recordObservedFileChange?: (fallbackPath: string, result: unknown) => void;
  runTappedProjectScript?: (
    input: { command: string; args?: string[]; cwd?: string; timeoutMs?: number },
    liveExec: () => Promise<unknown>,
  ) => Promise<unknown>;
  recordObservedScriptRun?: (
    command: string,
    args: readonly string[] | undefined,
    result: unknown,
  ) => void;
  onExecStart?: () => void;
  onExecEnd?: () => void;
  listSnapshotFiles?: (snapshotId: string) => unknown;
  readSnapshotFile?: (input: {
    readonly snapshotId: string;
    readonly path: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  }) => unknown;
  toolHandlers?: TypedToolHandlerMap;
  webSearch?: (query: string) => Promise<unknown> | unknown;
  webFetch?: (url: string) => Promise<unknown> | unknown;
}

type ToolExecResult = Awaited<ReturnType<AgentTool["execute"]>>;

export interface DefinedTool<TSchema extends z.ZodType = z.ZodType> {
  readonly descriptor: ToolDescriptor;
  readonly description: string;
  readonly schema: TSchema;
  readonly parameters: AgentTool["parameters"];
  readonly prepareArguments?: ((args: unknown) => unknown) | undefined;
  readonly bindForWorker?:
    | ((allTools: readonly DefinedTool[], policy: WorkerPolicy, context: ToolContext) => AgentTool)
    | undefined;
  execute(
    context: ToolContext,
    args: unknown,
  ): Promise<Awaited<ReturnType<AgentTool["execute"]>>> | Awaited<ReturnType<AgentTool["execute"]>>;
}

export function defineToolSet(definitions: readonly DefinedTool[]) {
  const tools = Object.freeze([...definitions]);
  return { tools, policyView: createToolPolicyRegistryView(tools.map((tool) => tool.descriptor)) };
}

function isHandlerResultError(result: unknown): boolean {
  if (result === null) return true;
  if (typeof result !== "object") return false;
  const rec = result as { ok?: unknown; accepted?: unknown };
  return rec.ok === false || rec.accepted === false;
}

export function formatJsonToolResult(result: unknown): Awaited<ReturnType<AgentTool["execute"]>> {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: isHandlerResultError(result),
  };
}

export function defineTool<TSchema extends z.ZodType, Capabilities>(spec: {
  readonly descriptor: ToolDescriptor;
  readonly description: string;
  readonly schema: TSchema;
  readonly jsonSchemaSource?: z.ZodType;
  readonly omitPrepareArguments?: boolean;
  readonly prepareArguments?: (args: unknown) => unknown;
  select(context: ToolContext): Capabilities;
  execute(
    capabilities: Capabilities,
    parsed: z.output<TSchema>,
  ): Promise<ToolExecResult> | ToolExecResult;
}): DefinedTool<TSchema> {
  const descriptor = Object.freeze({ ...spec.descriptor });
  const parameters = z.toJSONSchema(spec.jsonSchemaSource ?? spec.schema, {
    io: "input",
  }) as AgentTool["parameters"];
  const prepareArgs = spec.omitPrepareArguments
    ? undefined
    : (spec.prepareArguments ?? ((raw: unknown) => spec.schema.parse(raw)));
  return Object.freeze({
    descriptor,
    description: spec.description,
    schema: spec.schema,
    parameters,
    ...(prepareArgs ? { prepareArguments: prepareArgs } : {}),
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.(descriptor.id);
      context.signal?.throwIfAborted();
      const parsed = spec.schema.parse(args === undefined ? {} : args);
      return spec.execute(spec.select(context), parsed);
    },
  });
}

export function defineHandlerTool<K extends keyof ToolHandlerInputMap, T>(
  spec: {
    readonly descriptor: ToolDescriptor & { readonly id: K };
    readonly description: string;
    readonly omitPrepareArguments?: boolean;
    readonly prepareArguments?: (args: unknown) => unknown;
    readonly unavailableResult?: unknown;
  } & (
    | { schema: z.ZodType<ToolHandlerInputMap[K]>; toHandlerInput?: never }
    | { schema: z.ZodType<T>; toHandlerInput: (parsed: T) => ToolHandlerInputMap[K] }
  ),
): DefinedTool {
  const id: K = spec.descriptor.id;
  const unavailable =
    "unavailableResult" in spec
      ? spec.unavailableResult
      : { ok: false, accepted: false, code: "unavailable" };
  const select = (context: ToolContext) => context.toolHandlers?.[id];
  async function invoke(
    handler: TypedToolHandlerMap[K] | undefined,
    input: ToolHandlerInputMap[K],
  ) {
    return formatJsonToolResult(handler ? await handler(input) : unavailable);
  }
  if (spec.toHandlerInput) {
    return defineTool({
      ...spec,
      select,
      execute: (handler, parsed) => invoke(handler, spec.toHandlerInput(parsed)),
    });
  }
  return defineTool({ ...spec, select, execute: invoke });
}

export type SpillOutput = (
  name: string,
  text: string,
  extension?: "log" | "json",
) => string | undefined;

export function createOutputSpill(
  root: string | null | undefined,
  canWrite?: (path: string) => boolean,
  gate?: ToolGate,
): SpillOutput {
  return (name, text, extension = "log") => {
    try {
      const rel = `${TOOL_OUTPUT_SPILL_REL_DIR}/${name}-${randomUUID()}.${extension}`;
      if (canWrite && !canWrite(rel)) return undefined;
      const admission = gate?.authorize("write_project_file", "write", { path: rel });
      if (admission && !admission.allowed) return undefined;
      const target = resolveSafeWorkspacePath(root, rel);
      if (!target.ok) return undefined;
      mkdirSync(path.dirname(target.absPath), { recursive: true });
      writeFileSync(target.absPath, text, { encoding: "utf8", flag: "wx" });
      if (admission) gate?.chargeMutation("write_project_file", "write", admission.idempotencyKey);
      return target.relPath;
    } catch {
      return undefined;
    }
  };
}

async function executeWithWriteTimeBounds(
  tool: DefinedTool,
  context: ToolContext,
  args: unknown,
): ReturnType<AgentTool["execute"]> {
  const result = await tool.execute(context, args);
  const baseOpts = {
    mode: (tool.descriptor.fileAccess === "read" ? "head" : "head_tail") as "head" | "head_tail",
    maxLines: TOOL_OUTPUT_MAX_LINES,
    maxBytes: TOOL_OUTPUT_MAX_BYTES,
  };
  let modified = false;
  const boundedContent = result.content.map((part) => {
    if (part.type !== "text") return part;
    const probe = truncateToolOutputText(part.text, baseOpts);
    if (!probe.truncated) return part;
    modified = true;
    const spillRelPath = context.spillOutput?.(tool.descriptor.id, part.text);
    const bounded = spillRelPath
      ? truncateToolOutputText(part.text, { ...baseOpts, spillRelPath })
      : probe;
    return { ...part, text: bounded.text };
  });
  return modified ? { ...result, content: boundedContent } : result;
}

function instantiateTool(tool: DefinedTool, context: ToolContext): AgentTool {
  const { descriptor } = tool;
  return {
    name: descriptor.id,
    label: descriptor.label,
    description: tool.description,
    parameters: structuredClone(tool.parameters),
    ...(descriptor.executionMode ? { executionMode: descriptor.executionMode } : {}),
    ...(tool.prepareArguments ? { prepareArguments: tool.prepareArguments } : {}),
    async execute(callId, args, signal) {
      const child = context.ptc?.child?.(callId);
      if (child && child.name === descriptor.id && signal === child.signal) {
        // Both paths are behind the same gate. Only the guest receives the
        // complete payload, with bridge limits in place of model display caps.
        const admission = context.beforeToolExecution;
        return tool.execute(
          {
            ...context,
            signal: child.signal,
            ...(admission
              ? { beforeToolExecution: (name: string) => child.waitForApproval(admission(name)) }
              : {}),
          },
          args,
        );
      }
      return executeWithWriteTimeBounds(tool, context, args);
    },
  };
}

export function bindSecretaryTools(
  tools: readonly DefinedTool[],
  context: ToolContext = {},
): AgentTool[] {
  return tools
    .filter((t) => t.descriptor.controlPlaneGroup !== undefined)
    .sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id))
    .map((t) => instantiateTool(t, context));
}

export function bindWorkerToolsForTopic(
  tools: readonly DefinedTool[],
  topicId: string,
  registry: TopicCapabilityRegistry,
  context: ToolContext,
  options?: WorkerToolResolutionOptions,
): AgentTool[] {
  const policy = resolveWorkerPolicy(
    registry.policyView,
    registry.resolveTopicPacks(topicId),
    options,
  );
  return bindWorkerTools(tools, policy, context, () =>
    registry.resolveTopicPacks(topicId).includes("project_fs"),
  );
}

export function bindWorkerTools(
  tools: readonly DefinedTool[],
  policy: WorkerPolicy,
  context: ToolContext = {},
  mounted?: () => boolean,
): AgentTool[] {
  const writer = tools.find((t) => t.descriptor.id === "write_project_file")?.descriptor;
  const scope = writer && fileWriteScope(policy, writer);
  const spillOutput = createOutputSpill(
    context.executionRootDir ?? context.workspacePath,
    (rel) =>
      !!writer &&
      policy.toolIds.has(writer.id) &&
      (!mounted || mounted()) &&
      (!scope || SnapshotMergePolicy.matchesWriteScope(rel, scope)) &&
      !context.signal?.aborted &&
      !context.isTurnStale?.() &&
      !context.guardFileMutation?.(rel),
    context.gate,
  );
  const boundContext = { ...context, spillOutput };
  return tools
    .filter((tool) => policy.toolIds.has(tool.descriptor.id))
    .sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id))
    .map((tool) => {
      if (tool.descriptor.controlPlaneGroup === "control") {
        throw new Error(
          `Data-plane role (coworker) cannot bind secretary control tool: ${tool.descriptor.id}`,
        );
      }
      return tool.bindForWorker
        ? tool.bindForWorker(tools, policy, boundContext)
        : instantiateTool(tool, boundContext);
    });
}
