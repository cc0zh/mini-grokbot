import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import type { SessionKind } from "../../shared/session-protocol.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";
import type {
  DataTurnRuntimeHooks,
  ToolHandlerInputMap,
  TypedToolHandlerMap,
} from "../session/driver-port.js";
import type { EditProjectFileInput } from "../workspace/workspace-edit-types.js";
import type { TopicCapabilityRegistry, WorkerToolResolutionOptions } from "./capabilities.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  truncateToolOutputText,
} from "./tool-output.js";
import { createToolPolicyRegistryView, type ToolDescriptor } from "./tool-spec.js";

export const MAX_PROJECT_FILE_EDITS = 24;

export interface DeskToolImageEnvelope {
  readonly __deskToolImage: { readonly mimeType: string; readonly data: string };
  readonly meta: Record<string, unknown>;
}

export function isDeskToolImageEnvelope(val: unknown): val is DeskToolImageEnvelope {
  if (!val || typeof val !== "object") return false;
  const rec = val as { __deskToolImage?: unknown; meta?: unknown };
  if (!rec.__deskToolImage || typeof rec.__deskToolImage !== "object") return false;
  if (!rec.meta || typeof rec.meta !== "object") return false;
  const img = rec.__deskToolImage as { mimeType?: unknown; data?: unknown };
  return typeof img.mimeType === "string" && typeof img.data === "string";
}

export interface ProjectToolRuntimeContext
  extends Pick<
    DataTurnRuntimeHooks,
    "listSnapshotFiles" | "readSnapshotFile" | "onExecStart" | "onExecEnd"
  > {
  executionRootDir?: string | null;
  readonlyMounts?: readonly CowReadonlyMount[];
  supportsVision?: boolean;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  listProjectFiles?(): unknown;
  readProjectFile?(
    path: string,
    options?: { offset?: number; limit?: number; supportsVision?: boolean },
  ): unknown;
  writeProjectFile?(path: string, content: string): unknown;
  editProjectFile?(input: EditProjectFileInput): unknown;
  grepProjectFiles?(input: {
    pattern: string;
    path?: string;
    glob?: string;
    caseSensitive?: boolean;
    maxResults?: number;
  }): unknown;
  findProjectFiles?(input: { pattern?: string; path?: string; maxResults?: number }): unknown;
  runProjectScript?(input: {
    command: string;
    args?: string[];
    cwd?: string;
    timeoutMs?: number;
    executionRootDir?: string | null;
    readonlyMounts?: readonly CowReadonlyMount[];
    activatedGlobalSkillDirs?: readonly string[];
  }): Promise<unknown> | unknown;
}

export interface ToolContext extends ProjectToolRuntimeContext {
  toolHandlers?: TypedToolHandlerMap;
  webSearch?(query: string): Promise<unknown> | unknown;
  webFetch?(url: string): Promise<unknown> | unknown;
}

export type ToolExecResult = Awaited<ReturnType<AgentTool["execute"]>>;

export interface DefinedTool<TSchema extends z.ZodType = z.ZodType> {
  readonly descriptor: ToolDescriptor;
  readonly description: string;
  readonly schema: TSchema;
  readonly parameters: AgentTool["parameters"];
  readonly prepareArguments?: ((args: unknown) => unknown) | undefined;
  execute(context: ToolContext, args: unknown): Promise<ToolExecResult> | ToolExecResult;
}

/** Derive the gate and advertised tools from exactly the definitions that can execute. */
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

export function formatJsonToolResult(result: unknown): ToolExecResult {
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

function spillOversizedToolText(
  toolName: string,
  executionRootDir: string | null | undefined,
  text: string,
): string | undefined {
  if (
    !executionRootDir ||
    !existsSync(executionRootDir) ||
    !statSync(executionRootDir).isDirectory()
  ) {
    return undefined;
  }
  try {
    const fileName = `${toolName}-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
    const spillAbs = path.join(executionRootDir, TOOL_OUTPUT_SPILL_REL_DIR, fileName);
    mkdirSync(path.dirname(spillAbs), { recursive: true });
    writeFileSync(spillAbs, text, "utf8");
    return `${TOOL_OUTPUT_SPILL_REL_DIR}/${fileName}`;
  } catch {
    return undefined;
  }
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
    const spillRelPath = spillOversizedToolText(
      tool.descriptor.id,
      context.executionRootDir,
      part.text,
    );
    const bounded = spillRelPath
      ? truncateToolOutputText(part.text, { ...baseOpts, spillRelPath })
      : probe;
    return { ...part, text: bounded.text };
  });
  return modified ? { ...result, content: boundedContent } : result;
}

export function instantiateTool(tool: DefinedTool, context: ToolContext): AgentTool {
  const { descriptor } = tool;
  return {
    name: descriptor.id,
    label: descriptor.label,
    description: tool.description,
    parameters: structuredClone(tool.parameters),
    ...(descriptor.executionMode ? { executionMode: descriptor.executionMode } : {}),
    ...(tool.prepareArguments ? { prepareArguments: tool.prepareArguments } : {}),
    execute: (_callId, args) => executeWithWriteTimeBounds(tool, context, args),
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

export function bindToolsForRole(
  tools: readonly DefinedTool[],
  role: SessionKind,
  ids: readonly string[],
  context: ToolContext,
): AgentTool[] {
  const byId = new Map(tools.map((t) => [t.descriptor.id, t]));
  return ids.map((id) => {
    const tool = byId.get(id);
    if (!tool) throw new Error(`Unknown tool binding requested: ${id}`);
    if (role === "secretary" && tool.descriptor.controlPlaneGroup === undefined) {
      throw new Error(`Secretary cannot bind forbidden tool: ${id}`);
    }
    if (role !== "secretary" && tool.descriptor.controlPlaneGroup === "control") {
      throw new Error(`Data-plane role (${role}) cannot bind secretary control tool: ${id}`);
    }
    return instantiateTool(tool, context);
  });
}

export function bindWorkerToolsForTopic(
  tools: readonly DefinedTool[],
  topicId: string,
  registry: TopicCapabilityRegistry,
  context: ToolContext,
  options?: WorkerToolResolutionOptions,
): AgentTool[] {
  const byId = new Map(tools.map((t) => [t.descriptor.id, t]));
  const allowed = [...registry.resolveAllowedWorkerTools(topicId, options)]
    .filter((id) => byId.has(id))
    .sort((a, b) => a.localeCompare(b));
  return bindToolsForRole(tools, "coworker", allowed, context);
}

export function getToolSchemaMeta(tool: DefinedTool) {
  return {
    name: tool.descriptor.id,
    label: tool.descriptor.label,
    description: tool.description,
    parameters: tool.parameters,
  };
}
