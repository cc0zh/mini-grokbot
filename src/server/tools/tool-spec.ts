import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";
import { MAX_CALLER_DEPTH } from "../infra/agent-catalog.js";
export type ToolRiskKind = "read" | "control" | "write";
export type ToolExecutionConcurrency = "sequential" | "parallel";
export type ControlPlaneToolGroup = "control" | "shared";
export type WorkerScopeToolPolicy = "default" | "topic_only_write";
export type DelegatedTrustToolPolicy = "allow" | "forbid" | "list_action_only" | "topic_scope_only";

export interface ToolGatePolicySpec {
  readonly id: string;
  readonly risk: ToolRiskKind;
  readonly controlPlaneGroup?: ControlPlaneToolGroup;
  readonly capabilityPack?: CapabilityPackId;
  readonly workerBuiltIn?: boolean;
  readonly coworkerOnly?: boolean;
  readonly workerScopePolicy?: WorkerScopeToolPolicy;
  readonly delegatedPolicy?: DelegatedTrustToolPolicy;
  readonly maxCallerDepth?: number;
  readonly allowedAgentTypes?: readonly AgentType[];
  readonly fileAccess?: "read" | "write";
  readonly writeScopeGatedForAgentTypes?: readonly AgentType[];
  readonly detailField?: string;
  readonly forbidInWorkflowNode?: boolean;
  readonly idempotentSessionState?: boolean;
  readonly scriptExecution?: boolean;
}

export interface ToolPresentationSpec {
  readonly label: string;
  readonly progressPhrase: string;
  readonly detailField?: string;
  readonly detailFormat?: "text" | "hostname";
}

export interface ToolRuntimeSpec {
  readonly executionMode?: ToolExecutionConcurrency;
  readonly capturesTreeHash?: boolean;
  readonly multiFileRead?: boolean;
}

export interface ToolDescriptor extends ToolGatePolicySpec, ToolPresentationSpec, ToolRuntimeSpec {}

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

export function createToolPolicyRegistryView(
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

export const EMPTY_TOOL_POLICY_VIEW: ToolPolicyRegistryView = createToolPolicyRegistryView([]);

export const DEFAULT_TREE_HASH_EXEC_TOOL_ID = "run_project_script";

const BUILTIN_FILE_READ_TOOLS = new Set(["read_project_file"]);
const BUILTIN_FILE_WRITE_TOOLS = new Set(["write_project_file", "edit_project_file"]);
const BUILTIN_MULTI_FILE_READ_TOOLS = new Set(["grep_project_files"]);
const BUILTIN_TREE_HASH_EXEC_TOOLS = new Set([DEFAULT_TREE_HASH_EXEC_TOOL_ID]);

export const isFileReadTool = (toolName: string): boolean => BUILTIN_FILE_READ_TOOLS.has(toolName);
export const isFileWriteTool = (toolName: string): boolean =>
  BUILTIN_FILE_WRITE_TOOLS.has(toolName);
export const isFileTargetTool = (toolName: string): boolean =>
  BUILTIN_FILE_READ_TOOLS.has(toolName) || BUILTIN_FILE_WRITE_TOOLS.has(toolName);
export const isMultiFileReadTool = (toolName: string): boolean =>
  BUILTIN_MULTI_FILE_READ_TOOLS.has(toolName);
export const isTreeHashExecTool = (toolName: string): boolean =>
  BUILTIN_TREE_HASH_EXEC_TOOLS.has(toolName);
export const isScriptExecTool = (toolName: string): boolean =>
  BUILTIN_TREE_HASH_EXEC_TOOLS.has(toolName);
