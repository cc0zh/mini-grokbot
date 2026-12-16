import { z } from "zod";

export const capabilityPackIdSchema = z.enum([
  "topic_memory",
  "web_search_fetch",
  "project_fs",
  "project_exec",
]);
export type CapabilityPackId = z.infer<typeof capabilityPackIdSchema>;
export const CAPABILITY_PACK_IDS = capabilityPackIdSchema.options;

export const agentTypeSchema = z.enum(["general", "scout", "worker", "reviewer", "tester"]);
export type AgentType = z.infer<typeof agentTypeSchema>;
export const AGENT_TYPE_IDS = agentTypeSchema.options;

export const MAX_ACTIVE_COWORKERS = 5;
export const TESTER_DEFAULT_WRITE_SCOPE = Object.freeze([
  "**/*.test.*",
  "**/*.spec.*",
  "test/**",
  "tests/**",
  "scripts/verify/**",
] as const);

export type ToolRiskKind = "read" | "control" | "write";
export type ToolExecutionConcurrency = "sequential" | "parallel";
export type ControlPlaneToolGroup = "control" | "shared";
export type WorkerScopeToolPolicy = "default" | "topic_only_write";
export type DelegatedTrustToolPolicy = "allow" | "forbid" | "list_action_only" | "topic_scope_only";

export interface CapabilityPackCatalogEntry {
  readonly id: CapabilityPackId;
  readonly label: string;
  readonly description: string;
  readonly topicScoped: true;
}

export const CAPABILITY_PACK_CATALOG: Readonly<
  Record<CapabilityPackId, CapabilityPackCatalogEntry>
> = Object.freeze({
  topic_memory: Object.freeze({
    id: "topic_memory",
    label: "记忆能力包",
    description:
      "Search summaries, read full topic/global experiences, and record active topic experiences.",
    topicScoped: true,
  }),
  web_search_fetch: Object.freeze({
    id: "web_search_fetch",
    label: "联网检索",
    description: "Search the web and fetch page contents within the topic's execution sandbox.",
    topicScoped: true,
  }),
  project_fs: Object.freeze({
    id: "project_fs",
    label: "项目文件",
    description:
      "List, find, search, read, edit, and write files inside the bound project folder (excluding .desk metadata).",
    topicScoped: true,
  }),
  project_exec: Object.freeze({
    id: "project_exec",
    label: "脚本执行",
    description:
      "Run commands inside the bound project folder with shell: false (direct argv; shell operators | & ; < > $() and cmd/powershell/bash are forbidden). Supports optional workspace-relative cwd.",
    topicScoped: true,
  }),
});

export interface ToolCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly risk: ToolRiskKind;
  readonly idempotentSessionState?: boolean;
  readonly executionMode?: ToolExecutionConcurrency;
  readonly progressPhrase: string;
  readonly detailField?: string;
  readonly detailFormat?: "text" | "hostname";
  readonly controlPlaneGroup?: ControlPlaneToolGroup;
  readonly capabilityPack?: CapabilityPackId;
  readonly workerBuiltIn?: boolean;
  readonly coworkerOnly?: boolean;
  readonly workerScopePolicy?: WorkerScopeToolPolicy;
  readonly delegatedPolicy?: DelegatedTrustToolPolicy;
  readonly fileAccess?: "read" | "write";
  readonly scriptExecution?: boolean;
  readonly maxCallerDepth?: number;
  readonly capturesTreeHash?: boolean;
  readonly multiFileRead?: boolean;
  readonly allowedAgentTypes?: readonly AgentType[];
  readonly writeScopeGatedForAgentTypes?: readonly AgentType[];
  readonly forbidInWorkflowNode?: boolean;
}

/**
 * Single Source of Truth for all Agent Runtime tools.
 * Role schemas, capability packs, ToolGate policies, telemetry segments, progress formatters,
 * and file-receipt tracking are deterministically derived from this table.
 */
export const TOOL_CATALOG = Object.freeze({
  create_topic: Object.freeze({
    id: "create_topic",
    label: "创建新项目",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在创建新项目",
    detailField: "title",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  }),
  dispatch_worker: Object.freeze({
    id: "dispatch_worker",
    label: "派发驻场同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派发任务",
    detailField: "brief",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    forbidInWorkflowNode: true,
  }),
  dispatch_workflow: Object.freeze({
    id: "dispatch_workflow",
    label: "启动事务工作流",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在启动事务工作流",
    detailField: "title",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general"] as const,
    forbidInWorkflowNode: true,
  }),
  cancel_workflow: Object.freeze({
    id: "cancel_workflow",
    label: "终止事务工作流",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在终止事务工作流",
    detailField: "workflowRunId",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  }),
  resume_workflow: Object.freeze({
    id: "resume_workflow",
    label: "续跑失败工作流",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在从失败节点续跑工作流",
    detailField: "workflowRunId",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  }),
  steer_worker: Object.freeze({
    id: "steer_worker",
    label: "中场纠偏同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在向运行中任务注入新指令",
    detailField: "instruction",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    forbidInWorkflowNode: true,
  }),
  stop_worker: Object.freeze({
    id: "stop_worker",
    label: "叫停同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在叫停任务",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  }),
  dismiss_coworker: Object.freeze({
    id: "dismiss_coworker",
    label: "解雇归档同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在解雇归档驻场同事",
    detailField: "workerSessionId",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  }),
  get_worker_receipt: Object.freeze({
    id: "get_worker_receipt",
    label: "读取同事回执",
    risk: "read",
    progressPhrase: "正在读取结构化回执",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  }),
  session_stats: Object.freeze({
    id: "session_stats",
    label: "巡检会话健康度",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在检查会话健康度",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  }),
  session_activity: Object.freeze({
    id: "session_activity",
    label: "巡检工具活动流",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查看工具活动记录",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  }),
  session_read: Object.freeze({
    id: "session_read",
    label: "只读查看会话对话",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在读取会话对话摘要",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  }),
  inspect_receipt: Object.freeze({
    id: "inspect_receipt",
    label: "查看存根切片",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查看工具存根详情",
    controlPlaneGroup: "shared",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  }),
  reply_worker_ask: Object.freeze({
    id: "reply_worker_ask",
    label: "回复或升级提问",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在处理执行助手提问",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    forbidInWorkflowNode: true,
  }),
  manage_schedule: Object.freeze({
    id: "manage_schedule",
    label: "管理定时",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在更新定时任务",
    controlPlaneGroup: "control",
    delegatedPolicy: "list_action_only",
    forbidInWorkflowNode: true,
  }),
  list_topics: Object.freeze({
    id: "list_topics",
    label: "列出主题",
    risk: "read",
    progressPhrase: "正在查询主题列表",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  }),
  memory_search: Object.freeze({
    id: "memory_search",
    label: "检索记忆摘要",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在检索记忆摘要",
    detailField: "query",
    controlPlaneGroup: "shared",
    capabilityPack: "topic_memory",
    delegatedPolicy: "allow",
  }),
  memory_read: Object.freeze({
    id: "memory_read",
    label: "读取记忆正文",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在读取记忆详情",
    detailField: "id",
    capabilityPack: "topic_memory",
    delegatedPolicy: "allow",
  }),
  memory_rule_write: Object.freeze({
    id: "memory_rule_write",
    label: "写入项目规则",
    risk: "write",
    idempotentSessionState: true,
    executionMode: "sequential",
    progressPhrase: "正在写入项目规则",
    detailField: "summary",
    capabilityPack: "topic_memory",
    coworkerOnly: true,
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general", "worker"] as const,
  }),
  web_search: Object.freeze({
    id: "web_search",
    label: "联网搜索",
    risk: "read",
    progressPhrase: "正在联网搜索",
    detailField: "query",
    capabilityPack: "web_search_fetch",
    delegatedPolicy: "allow",
  }),
  web_fetch: Object.freeze({
    id: "web_fetch",
    label: "读取网页",
    risk: "read",
    progressPhrase: "正在读取网页",
    detailField: "url",
    detailFormat: "hostname",
    capabilityPack: "web_search_fetch",
    delegatedPolicy: "allow",
  }),
  list_project_files: Object.freeze({
    id: "list_project_files",
    label: "列出项目文件",
    risk: "read",
    progressPhrase: "正在扫描项目文件夹",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  }),
  read_project_file: Object.freeze({
    id: "read_project_file",
    label: "读取项目文件",
    risk: "read",
    progressPhrase: "正在读取项目文件",
    detailField: "path",
    fileAccess: "read",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  }),
  write_project_file: Object.freeze({
    id: "write_project_file",
    label: "写入项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在写入项目文件",
    detailField: "path",
    fileAccess: "write",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general", "worker", "tester"] as const,
    writeScopeGatedForAgentTypes: ["tester"] as const,
  }),
  edit_project_file: Object.freeze({
    id: "edit_project_file",
    label: "局部编辑项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在局部编辑项目文件",
    detailField: "path",
    fileAccess: "write",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general", "worker", "tester"] as const,
    writeScopeGatedForAgentTypes: ["tester"] as const,
  }),
  grep_project_files: Object.freeze({
    id: "grep_project_files",
    label: "搜索项目文件内容",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在搜索项目文件内容",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
    multiFileRead: true,
  }),
  find_project_files: Object.freeze({
    id: "find_project_files",
    label: "查找项目文件",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查找项目文件",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  }),
  run_project_script: Object.freeze({
    id: "run_project_script",
    label: "运行项目脚本",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在执行工作区命令",
    detailField: "command",
    capabilityPack: "project_exec",
    delegatedPolicy: "allow",
    scriptExecution: true,
    capturesTreeHash: true,
    allowedAgentTypes: ["general", "worker", "tester"] as const,
  }),
  ask: Object.freeze({
    id: "ask",
    label: "发起提问或求助",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在发起提问",
    detailField: "question",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
  }),
  spawn_subagent: Object.freeze({
    id: "spawn_subagent",
    label: "派生子代理",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派生子代理",
    detailField: "brief",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
    allowedAgentTypes: ["general", "worker"] as const,
    forbidInWorkflowNode: true,
  }),
  activate_skill: Object.freeze({
    id: "activate_skill",
    label: "加载技能指令",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在加载技能说明",
    detailField: "name",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  }),
  todo_write: Object.freeze({
    id: "todo_write",
    label: "更新任务清单",
    risk: "control",
    idempotentSessionState: true,
    executionMode: "parallel",
    progressPhrase: "正在更新任务清单",
    workerBuiltIn: true,
    coworkerOnly: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
    allowedAgentTypes: ["general", "worker", "reviewer", "tester"] as const,
  }),
} satisfies Record<string, ToolCatalogEntry>);

export type ToolCatalogMap = typeof TOOL_CATALOG;
export type ToolId = keyof ToolCatalogMap;

export type SecretaryControlToolId = {
  [K in ToolId]: ToolCatalogMap[K] extends {
    readonly controlPlaneGroup: "control";
  }
    ? K
    : never;
}[ToolId];

export type SecretaryToolId = {
  [K in ToolId]: ToolCatalogMap[K] extends {
    readonly controlPlaneGroup: ControlPlaneToolGroup;
  }
    ? K
    : never;
}[ToolId];

export type WorkerToolId = {
  [K in ToolId]: ToolCatalogMap[K] extends {
    readonly capabilityPack: CapabilityPackId;
  }
    ? K
    : ToolCatalogMap[K] extends { readonly workerBuiltIn: true }
      ? K
      : never;
}[ToolId];

function filterCatalogKeys<T extends ToolId>(
  predicate: (entry: ToolCatalogEntry) => boolean,
): readonly [T, ...T[]] {
  const matched = (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter(predicate)
    .map((entry) => entry.id as T);
  if (matched.length === 0) {
    throw new Error("TOOL_CATALOG derived tool set cannot be empty");
  }
  return Object.freeze(matched) as unknown as readonly [T, ...T[]];
}

export const ALL_TOOL_IDS = filterCatalogKeys<ToolId>(() => true);
export const toolIdSchema = z.enum(ALL_TOOL_IDS);

export const SECRETARY_CONTROL_TOOL_IDS = filterCatalogKeys<SecretaryControlToolId>(
  (entry) => entry.controlPlaneGroup === "control",
);
export const secretaryControlToolIdSchema = z.enum(SECRETARY_CONTROL_TOOL_IDS);
export const SECRETARY_CONTROL_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_CONTROL_TOOL_IDS);

export const SECRETARY_TOOL_IDS = filterCatalogKeys<SecretaryToolId>(
  (entry) => entry.controlPlaneGroup !== undefined,
);
export const secretaryToolIdSchema = z.enum(SECRETARY_TOOL_IDS);
export const SECRETARY_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_TOOL_IDS);

export const WORKER_TOOL_IDS = filterCatalogKeys<WorkerToolId>(
  (entry) => entry.capabilityPack !== undefined || entry.workerBuiltIn === true,
);
export const workerToolIdSchema = z.enum(WORKER_TOOL_IDS);
export const WORKER_TOOL_SET: ReadonlySet<string> = new Set(WORKER_TOOL_IDS);

export const WORKER_BUILTIN_TOOL_IDS: readonly WorkerToolId[] = Object.freeze(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.workerBuiltIn === true)
    .map((entry) => entry.id as WorkerToolId),
);
export const WORKER_BUILTIN_TOOL_SET: ReadonlySet<string> = new Set(WORKER_BUILTIN_TOOL_IDS);

export const FILE_TARGET_TOOL_SET: ReadonlySet<string> = new Set(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.fileAccess !== undefined)
    .map((entry) => entry.id),
);

export const FILE_READ_TOOL_SET: ReadonlySet<string> = new Set(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.fileAccess === "read")
    .map((entry) => entry.id),
);

export const FILE_WRITE_TOOL_SET: ReadonlySet<string> = new Set(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.fileAccess === "write")
    .map((entry) => entry.id),
);

export const TREE_HASH_EXEC_TOOL_SET: ReadonlySet<string> = new Set(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.capturesTreeHash === true)
    .map((entry) => entry.id),
);

export const SCRIPT_EXEC_TOOL_SET: ReadonlySet<string> = new Set(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.scriptExecution === true)
    .map((entry) => entry.id),
);

export const MULTI_FILE_READ_TOOL_SET: ReadonlySet<string> = new Set(
  (Object.values(TOOL_CATALOG) as ToolCatalogEntry[])
    .filter((entry) => entry.multiFileRead === true)
    .map((entry) => entry.id),
);

export const MAX_CALLER_DEPTH = 2;

export function getToolCatalogEntry(toolName: string): ToolCatalogEntry | undefined {
  return Object.hasOwn(TOOL_CATALOG, toolName) ? TOOL_CATALOG[toolName as ToolId] : undefined;
}

export function isToolAllowedAtDepth(toolName: string, depth: number): boolean {
  if (!Number.isInteger(depth) || depth < 0 || depth > MAX_CALLER_DEPTH) return false;
  const entry = getToolCatalogEntry(toolName);
  if (!entry) return false;
  return entry.maxCallerDepth === undefined || depth <= entry.maxCallerDepth;
}
