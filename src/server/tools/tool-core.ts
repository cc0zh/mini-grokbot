import { randomUUID } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  type AgentType,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
  type SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type { approvalDispatchPayloadSchema } from "../../shared/attention-protocol.js";
import type { ScheduleKind } from "../../shared/schedule-protocol.js";
import type {
  PtcStorePort,
  SessionKind,
  TaskLifecycleMode,
  TaskTodo,
  TranscriptPagingPort,
  WorkingStatePort,
} from "../../shared/session-protocol.js";
import type { ActivateSkillInput } from "../../shared/skill-protocol.js";
import type { WorkflowBlueprint, WorkflowPresetId } from "../../shared/workflow-protocol.js";
import { CAPABILITY_PACK_CATALOG, MAX_CALLER_DEPTH } from "../infra/agent-catalog.js";
import type { AttachmentCasStore } from "../infra/attachment-cas.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_REL_DIR,
} from "../infra/exec-argv.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";

export interface TodoWriteInput {
  todos: Array<{
    id?: string | undefined;
    text: string;
    status: "pending" | "in_progress" | "done" | "completed";
  }>;
}

export interface TodoWriteResult {
  readonly ok: boolean;
  readonly todos: readonly TaskTodo[];
  readonly summary: string;
  readonly code?: string | undefined;
  readonly error?: string | undefined;
}

export interface InspectReceiptInput {
  readonly receiptId: string;
  readonly offsetLine?: number;
  readonly limitLines?: number;
  readonly tailLines?: number;
  readonly grep?: string;
}

export interface WorkerAskInput {
  readonly question: string;
  readonly options?: readonly string[];
  readonly recommendedIndex?: number;
  readonly receiptIds?: readonly string[];
  readonly mustAskHuman?: boolean;
}

export interface ReplyWorkerAskInput {
  readonly workerSessionId: string;
  readonly askId?: string;
  readonly action: "answer" | "escalate_to_human";
  readonly answer?: string;
  readonly escalationNote?: string;
  readonly recommendedIndex?: number;
}

type SubagentMode = "scout" | "subworker";
export type AwaitedSubagentStatus = "completed" | "failed" | "cancelled";

export interface SpawnSubagentInput {
  readonly mode?: SubagentMode;
  readonly agentType?: AgentType;
  readonly brief: string;
  readonly prompt: string;
  readonly packs?: readonly CapabilityPackId[];
  readonly verifyCommand?: string;
  readonly writeScope?: readonly string[];
  readonly wait?: boolean;
}

export type SpawnSubagentResult =
  | {
      readonly accepted: true;
      readonly mode: SubagentMode;
      readonly agentType: Exclude<AgentType, "general">;
      readonly subagentSessionId: string;
      readonly snapshotId: string | null;
      readonly allowedPacks: readonly CapabilityPackId[];
      readonly waited?: boolean;
      readonly status?: AwaitedSubagentStatus;
      readonly report?: string;
      readonly verifiedFiles?: readonly string[];
    }
  | {
      readonly accepted: false;
      readonly code:
        | "unavailable"
        | "depth_limit_exceeded"
        | "capability_pack_escalation"
        | "invalid_command"
        | "desk_meta_forbidden"
        | "invalid_path"
        | "fanout_limit_reached"
        | "parent_not_found"
        | "snapshot_fork_failed"
        | "workflow_subagent_forbidden"
        | "agent_type_forbidden"
        | "readonly_sandbox_violation";
      readonly reason?: string;
    };

export interface NormalizedDispatchWorkerInput {
  readonly topicId: string;
  readonly brief?: string | undefined;
  readonly prompt?: string | undefined;
  readonly task: string;
  readonly requiresApproval?: boolean | undefined;
  readonly workerSessionId?: string | undefined;
  readonly agentType?: AgentType | undefined;
  readonly lifecycleMode?: TaskLifecycleMode | undefined;
  readonly stage?: string | undefined;
  readonly originSessionId?: string | undefined;
  readonly originMessageId?: string | undefined;
  readonly originText?: string | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly attachments?: readonly string[] | undefined;
  readonly extraPayload?: Partial<z.infer<typeof approvalDispatchPayloadSchema>> | undefined;
}

type NormalizedMemorySearchInput = {
  readonly query: string;
  readonly scope?: "all" | "global" | "topic";
  readonly topicId?: string;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
};

export interface ToolHandlerInputMap {
  readonly create_topic: {
    title: string;
    workspacePath?: string | undefined;
    autoDispatch?: boolean | undefined;
  };
  readonly dispatch_worker: NormalizedDispatchWorkerInput;
  readonly dispatch_workflow: {
    topicId?: string | undefined;
    baseSnapshotId?: string | undefined;
    presetId?: WorkflowPresetId | undefined;
    blueprint?: WorkflowBlueprint | undefined;
    title?: string | undefined;
    prompt?: string | undefined;
    verifyCommand?: string | undefined;
    branches?: string[] | undefined;
    maxBounces?: number | undefined;
    args?: Record<string, unknown> | undefined;
    skills?: string[] | undefined;
  };
  readonly cancel_workflow: { workflowRunId: string };
  readonly resume_workflow: { workflowRunId: string };
  readonly steer_worker: {
    workerSessionId: string;
    instruction: string;
    attachments?: string[] | undefined;
  };
  readonly stop_worker: { workerSessionId: string };
  readonly dismiss_coworker: { workerSessionId: string };
  readonly get_worker_receipt: { workerSessionId: string };
  readonly manage_schedule: {
    action: "create" | "pause" | "resume" | "delete" | "list";
    topicId?: string | undefined;
    scheduleId?: string | undefined;
    kind?: ScheduleKind | undefined;
    cronExpr?: string | undefined;
    runAt?: string | undefined;
    taskPrompt?: string | undefined;
    workflowPresetId?: WorkflowPresetId | undefined;
    workflowArgs?: Record<string, unknown> | undefined;
  };
  readonly list_topics: Record<string, never>;
  readonly memory_search: NormalizedMemorySearchInput;
  readonly memory_read: { id: string };
  readonly memory_rule_write: { summary: string; detail?: string | undefined };
  readonly web_search: { query: string };
  readonly web_fetch: { url: string };
  readonly inspect_receipt: InspectReceiptInput;
  readonly ask: WorkerAskInput;
  readonly spawn_subagent: SpawnSubagentInput;
  readonly session_stats: { threadId: string };
  readonly session_activity: { threadId: string; limit?: number | undefined };
  readonly session_read: {
    threadId: string;
    limit?: number | undefined;
    messageId?: string | undefined;
    offset?: number | undefined;
  };
  readonly reply_worker_ask: ReplyWorkerAskInput;
  readonly activate_skill: ActivateSkillInput;
  readonly todo_write: TodoWriteInput;
}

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
  readonly secretaryControlToolSet: ReadonlySet<string>;
  readonly secretaryToolIds: readonly string[];
  readonly secretaryToolSet: ReadonlySet<string>;
  readonly workerToolIds: readonly string[];
  readonly workerToolSet: ReadonlySet<string>;
  readonly workerBuiltInToolIds: readonly string[];
  readonly get: (toolName: string) => ToolDescriptor | undefined;
  readonly isAllowedAtDepth: (toolName: string, depth: number) => boolean;
}

function createToolPolicyRegistryView(
  descriptors: readonly ToolDescriptor[],
): ToolPolicyRegistryView {
  const byId = new Map<string, ToolDescriptor>();
  const allToolIds: string[] = [];
  const secretaryControlToolIds: string[] = [];
  const secretaryToolIds: string[] = [];
  const workerToolIds: string[] = [];
  const workerBuiltInToolIds: string[] = [];

  for (const raw of descriptors) {
    const entry = Object.freeze({ ...raw });
    byId.set(entry.id, entry);
    allToolIds.push(entry.id);
    if (entry.controlPlaneGroup === "control") secretaryControlToolIds.push(entry.id);
    if (entry.controlPlaneGroup !== undefined) secretaryToolIds.push(entry.id);
    if (entry.capabilityPack !== undefined || entry.workerBuiltIn === true) {
      workerToolIds.push(entry.id);
    }
    if (entry.workerBuiltIn === true) workerBuiltInToolIds.push(entry.id);
  }

  return Object.freeze({
    descriptors: Object.freeze([...byId.values()]),
    allToolIds: Object.freeze(allToolIds),
    secretaryControlToolIds: Object.freeze(secretaryControlToolIds),
    secretaryControlToolSet: new Set(secretaryControlToolIds),
    secretaryToolIds: Object.freeze(secretaryToolIds),
    secretaryToolSet: new Set(secretaryToolIds),
    workerToolIds: Object.freeze(workerToolIds),
    workerToolSet: new Set(workerToolIds),
    workerBuiltInToolIds: Object.freeze(workerBuiltInToolIds),
    get: (toolName: string) => byId.get(toolName),
    isAllowedAtDepth: (toolName: string, depth: number) => {
      if (!Number.isInteger(depth) || depth < 0 || depth > MAX_CALLER_DEPTH) return false;
      const entry = byId.get(toolName);
      if (!entry) return false;
      return entry.maxCallerDepth === undefined || depth <= entry.maxCallerDepth;
    },
  });
}

const EMPTY_TOOL_POLICY_VIEW = createToolPolicyRegistryView([]);

export interface WorkerToolResolutionOptions {
  readonly sessionKind?: SessionKind | undefined;
  readonly sandboxMode?: SnapshotSandboxMode | undefined;
  readonly callerDepth?: number | undefined;
  readonly allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  readonly agentType?: AgentType | undefined;
  readonly workflowRunId?: string | null | undefined;
}

type CapabilityPackEntry = {
  readonly id: CapabilityPackId;
  readonly description: string;
  readonly tools: readonly string[];
  readonly topicScoped: true;
};

export interface TopicCapabilityRegistry {
  readonly policyView: ToolPolicyRegistryView;
  listPacks(): readonly {
    readonly id: CapabilityPackId;
    readonly description: string;
    readonly tools: readonly string[];
    readonly topicScoped: true;
  }[];
  getPack(packId: CapabilityPackId): {
    readonly id: CapabilityPackId;
    readonly description: string;
    readonly tools: readonly string[];
    readonly topicScoped: true;
  };
  requiredPackForTool(toolName: string): CapabilityPackId | undefined;
  resolveTopicPacks(topicId: string): readonly CapabilityPackId[];
  resolveAllowedWorkerTools(
    topicId: string,
    options?: WorkerToolResolutionOptions,
  ): readonly string[];
  assertAccess(input: {
    actorTopicId: string;
    targetTopicId: string;
    requiredPack: CapabilityPackId;
    allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  }): { allowed: true } | { allowed: false; code: "cross_topic_denied" | "capability_not_mounted" };
}

function isToolPermittedByOptions(
  policyView: ToolPolicyRegistryView,
  entry: ToolDescriptor,
  opt?: WorkerToolResolutionOptions,
): boolean {
  if (entry.coworkerOnly && opt?.sessionKind !== undefined && opt.sessionKind !== "coworker") {
    return false;
  }
  if (opt?.callerDepth !== undefined && !policyView.isAllowedAtDepth(entry.id, opt.callerDepth)) {
    return false;
  }
  if (opt?.sandboxMode === "readonly_shared" && entry.risk === "write") return false;
  if (opt?.workflowRunId && entry.forbidInWorkflowNode) return false;
  if (
    opt?.agentType &&
    entry.allowedAgentTypes &&
    !entry.allowedAgentTypes.includes(opt.agentType)
  ) {
    return false;
  }
  return true;
}

export function createTopicCapabilityRegistry(
  getTopicPackIds: (topicId: string) => readonly CapabilityPackId[],
  policyView: ToolPolicyRegistryView = EMPTY_TOOL_POLICY_VIEW,
): TopicCapabilityRegistry {
  const packs = Object.freeze(
    Object.fromEntries(
      CAPABILITY_PACK_IDS.map((packId) => {
        const meta = CAPABILITY_PACK_CATALOG[packId];
        const tools = Object.freeze(
          policyView.descriptors
            .filter((entry) => entry.capabilityPack === packId)
            .map((entry) => entry.id),
        );
        return [
          packId,
          Object.freeze({
            id: meta.id,
            description: meta.description,
            tools,
            topicScoped: true as const,
          }),
        ];
      }),
    ) as Record<CapabilityPackId, CapabilityPackEntry>,
  );

  const toolPackMap = new Map<string, CapabilityPackId>();
  for (const entry of policyView.descriptors) {
    if (entry.capabilityPack !== undefined) {
      toolPackMap.set(entry.id, entry.capabilityPack);
    }
  }

  return {
    policyView,
    listPacks: () => Object.values(packs),
    getPack: (packId) => packs[packId],
    requiredPackForTool: (toolName) => toolPackMap.get(toolName),
    resolveTopicPacks: (topicId) => getTopicPackIds(topicId),
    resolveAllowedWorkerTools(topicId, options) {
      const mounted = getTopicPackIds(topicId);
      const allowedSet =
        options?.allowedPacks != null ? new Set<CapabilityPackId>(options.allowedPacks) : null;
      const effectivePacks = allowedSet ? mounted.filter((p) => allowedSet.has(p)) : mounted;
      const tools: string[] = [];
      const tryAdd = (toolId: string) => {
        const entry = policyView.get(toolId);
        if (
          entry &&
          !tools.includes(toolId) &&
          isToolPermittedByOptions(policyView, entry, options)
        ) {
          tools.push(toolId);
        }
      };
      for (const packId of effectivePacks) {
        const pack = packs[packId];
        if (pack) {
          for (const toolId of pack.tools) tryAdd(toolId);
        }
      }
      for (const builtInId of policyView.workerBuiltInToolIds) tryAdd(builtInId);
      return tools;
    },
    assertAccess({ actorTopicId, targetTopicId, requiredPack, allowedPacks }) {
      if (!actorTopicId || !targetTopicId || actorTopicId !== targetTopicId) {
        return { allowed: false, code: "cross_topic_denied" };
      }
      const mounted = getTopicPackIds(actorTopicId);
      if (!mounted.includes(requiredPack)) {
        return { allowed: false, code: "capability_not_mounted" };
      }
      if (allowedPacks != null && !allowedPacks.includes(requiredPack)) {
        return { allowed: false, code: "capability_not_mounted" };
      }
      return { allowed: true };
    },
  };
}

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
  transcript?: TranscriptPagingPort;
  workingState?: WorkingStatePort;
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
    | ((
        allTools: readonly DefinedTool[],
        allowedIds: ReadonlySet<string>,
        context: ToolContext,
      ) => AgentTool)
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

export function spillOversizedToolText(
  toolName: string,
  executionRootDir: string | null | undefined,
  text: string,
): string | undefined {
  try {
    if (
      !executionRootDir ||
      !statSync(executionRootDir, { throwIfNoEntry: false })?.isDirectory()
    ) {
      return undefined;
    }
    const fileName = `${toolName}-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
    const spillAbs = path.join(executionRootDir, TOOL_OUTPUT_SPILL_REL_DIR, fileName);
    mkdirSync(path.dirname(spillAbs), { recursive: true });
    writeFileSync(spillAbs, text, { encoding: "utf8", flag: "wx" });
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
      context.executionRootDir ?? context.workspacePath,
      part.text,
    );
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
  const byId = new Map(tools.map((t) => [t.descriptor.id, t]));
  const allowed = [...registry.resolveAllowedWorkerTools(topicId, options)]
    .filter((id) => byId.has(id))
    .sort((a, b) => a.localeCompare(b));
  const allowedSet = new Set(allowed);
  return allowed.map((id) => {
    const tool = byId.get(id);
    if (!tool) throw new Error(`Unknown tool binding requested: ${id}`);
    if (tool.descriptor.controlPlaneGroup === "control") {
      throw new Error(`Data-plane role (coworker) cannot bind secretary control tool: ${id}`);
    }
    return tool.bindForWorker
      ? tool.bindForWorker(tools, allowedSet, context)
      : instantiateTool(tool, context);
  });
}

export function getToolSchemaMeta(tool: DefinedTool) {
  return {
    name: tool.descriptor.id,
    label: tool.descriptor.label,
    description: tool.description,
    parameters: tool.parameters,
  };
}
