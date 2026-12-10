import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  SECRETARY_CONTROL_TOOL_SET,
  SECRETARY_TOOL_IDS,
  SECRETARY_TOOL_SET,
  type SessionKind,
  type ToolId,
  type WorkerToolId,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import type { ToolRisk } from "../governance/tool-gate.js";
import {
  MEMORY_TOOL_SCHEMAS,
  type MemoryToolRuntimeContext,
  memoryReadArgs,
  memorySearchArgs,
  memoryUpsertArgs,
  runMemoryReadTool,
  runMemorySearchTool,
  runMemoryUpsertTool,
} from "./memory-tools.js";
import {
  editProjectFileArgs,
  findProjectFilesArgs,
  grepProjectFilesArgs,
  listProjectFilesArgs,
  PROJECT_TOOL_SCHEMAS,
  type ProjectToolRuntimeContext,
  readProjectFileArgs,
  runEditProjectFileTool,
  runFindProjectFilesTool,
  runGrepProjectFilesTool,
  runListProjectFilesTool,
  runProjectScriptArgs,
  runProjectScriptTool,
  runReadProjectFileTool,
  runUpdateTaskProgressTool,
  runWriteProjectFileTool,
  updateTaskProgressArgs,
  writeProjectFileArgs,
} from "./project-tools.js";
import {
  createTopicArgs,
  getWorkerReceiptArgs,
  manageScheduleArgs,
  prepareDispatchWorkerArgs,
  runCreateTopicTool,
  runDispatchWorkerTool,
  runGetWorkerReceiptTool,
  runListTopicsTool,
  runManageScheduleTool,
  runSteerWorkerTool,
  runStopWorkerTool,
  SECRETARY_TOOL_SCHEMAS,
  type SecretaryToolContext,
  steerWorkerArgs,
  stopWorkerArgs,
} from "./secretary-tools.js";
import { normalizeRequestUserDecisionArgs } from "./tool-arg-normalizers.js";

export type { SecretaryToolContext };

export interface ToolContext extends ProjectToolRuntimeContext, MemoryToolRuntimeContext {
  webSearch?(query: string): Promise<unknown> | unknown;
  webFetch?(url: string): Promise<unknown> | unknown;
  requestUserDecision?(input: { question: string; options?: string[]; summary?: string }): {
    accepted: boolean;
    recorded: boolean;
  };
  escalateToSecretary?(input: {
    reason: string;
    targetTopicHint?: string;
    suggestedAction?: string;
  }): {
    accepted: boolean;
    attentionItemId?: string;
  };
  beforeToolExecution?: (toolName: string) => Promise<void>;
}

type AnyToolContext = ToolContext & Partial<SecretaryToolContext>;
type RuntimeToolId = ToolId | "steer_worker";

type ToolDefinition = Omit<AgentTool, "execute"> & {
  risk: ToolRisk;
  progressPhrase: string;
  executionMode?: "sequential" | "parallel";
  prepareArguments?: (args: unknown) => unknown;
  execute(context: AnyToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
};

const webSearchToolArgs = z.strictObject({ query: z.string().min(1) });
const webFetchToolArgs = z.strictObject({ url: z.string().min(1) });
const requestUserDecisionArgs = z.strictObject({
  question: z.string().trim().min(1).max(300),
  options: z.array(z.string().trim().min(1).max(120)).max(4).optional(),
  summary: z.string().trim().min(1).max(300).optional(),
});
const escalateToSecretaryArgs = z.strictObject({
  reason: z.string().trim().min(1).max(300),
  targetTopicHint: z.string().trim().min(1).max(120).optional(),
  suggestedAction: z.string().trim().min(1).max(240).optional(),
});

const TOOL_REGISTRY = Object.freeze({
  create_topic: Object.freeze({
    name: "create_topic",
    label: "创建新项目",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在创建新项目",
    description:
      "当 <desk-situation> 或 list_topics 中不存在匹配主题（Topic）时，立即创建新项目并自动分配本地工作目录，随后可直接用返回的 topic.id 调用 dispatch_worker 派发任务。",
    parameters: SECRETARY_TOOL_SCHEMAS.createTopic,
    prepareArguments: (args: unknown) => createTopicArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runCreateTopicTool(context, args),
  } satisfies ToolDefinition),
  dispatch_worker: Object.freeze({
    name: "dispatch_worker",
    label: "派发 Worker",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派发任务",
    description:
      "在指定 Topic 下派发或唤醒独立 Worker 执行任务。需同时提供 brief（<=30 字一句话人话意图，用于前端单行展示）、prompt（自包含完整执行指令，兼容旧 task）以及可选 requiresApproval（省略时遵循项目 autoDispatch 策略，仅高风险或明确要求确认时传 true）。",
    parameters: SECRETARY_TOOL_SCHEMAS.dispatchWorker,
    prepareArguments: (args: unknown) => prepareDispatchWorkerArgs(args),
    execute: (context: AnyToolContext, args: unknown) => runDispatchWorkerTool(context, args),
  } satisfies ToolDefinition),
  steer_worker: Object.freeze({
    name: "steer_worker",
    label: "中场纠偏 Worker",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在向运行中任务注入新指令",
    description:
      "向正在运行中的 Topic Worker 注入中场补充要求或目标修订（steer），无需叫停重派即可让其立即采纳并调整后续执行。",
    parameters: SECRETARY_TOOL_SCHEMAS.steerWorker,
    prepareArguments: (args: unknown) => steerWorkerArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runSteerWorkerTool(context, args),
  } satisfies ToolDefinition),
  stop_worker: Object.freeze({
    name: "stop_worker",
    label: "叫停 Worker",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在叫停任务",
    description: "暂停指定的 Topic Worker 会话（若用户已接管则退避）。",
    parameters: SECRETARY_TOOL_SCHEMAS.stopWorker,
    prepareArguments: (args: unknown) => stopWorkerArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runStopWorkerTool(context, args),
  } satisfies ToolDefinition),
  get_worker_receipt: Object.freeze({
    name: "get_worker_receipt",
    label: "读取 Worker 回执",
    risk: "read",
    progressPhrase: "正在读取结构化回执",
    description: "仅读取 Worker 结构化回执摘要，不接触原始工具输出。",
    parameters: SECRETARY_TOOL_SCHEMAS.getWorkerReceipt,
    prepareArguments: (args: unknown) => getWorkerReceiptArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runGetWorkerReceiptTool(context, args),
  } satisfies ToolDefinition),
  manage_schedule: Object.freeze({
    name: "manage_schedule",
    label: "管理定时",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在更新定时任务",
    description: "创建、暂停、恢复、删除或列出 Topic 轻量定时任务。",
    parameters: SECRETARY_TOOL_SCHEMAS.manageSchedule,
    prepareArguments: (args: unknown) => manageScheduleArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runManageScheduleTool(context, args),
  } satisfies ToolDefinition),
  list_topics: Object.freeze({
    name: "list_topics",
    label: "列出主题",
    risk: "read",
    progressPhrase: "正在查询主题列表",
    description: "列出全部长期主题及各自 Worker 状态概览。",
    parameters: SECRETARY_TOOL_SCHEMAS.listTopics,
    execute: (context: AnyToolContext, args: unknown) => runListTopicsTool(context, args),
  } satisfies ToolDefinition),
  memory_search: Object.freeze({
    name: "memory_search",
    label: "检索记忆摘要",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在检索记忆摘要",
    description:
      "按关键词检索记忆摘要索引（只返回 <=80 字一句话摘要与元信息，不吐出长正文；Worker 仅可查 global 与当前 Topic，秘书可跨 Topic 查）。",
    parameters: MEMORY_TOOL_SCHEMAS.memorySearch,
    prepareArguments: (args: unknown) => memorySearchArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runMemorySearchTool(context, args),
  } satisfies ToolDefinition),
  memory_read: Object.freeze({
    name: "memory_read",
    label: "读取记忆正文",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在读取记忆详情",
    description:
      "按记忆 ID 读取完整正文与来源锚点（仅限已挂载 topic_memory 能力包的 Worker 在 global 与当前 Topic 内使用；秘书禁止调用）。",
    parameters: MEMORY_TOOL_SCHEMAS.memoryRead,
    prepareArguments: (args: unknown) => memoryReadArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runMemoryReadTool(context, args),
  } satisfies ToolDefinition),
  memory_upsert: Object.freeze({
    name: "memory_upsert",
    label: "沉淀经验记忆",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在沉淀经验记忆",
    description:
      "新增或推翻可跨任务复用的经验条目（固定写入 kind='experience'、source='agent_inferred'；Worker 强制锁死仅可写当前 Topic；严禁修改、覆盖或 supersedes 主人硬规矩）。",
    parameters: MEMORY_TOOL_SCHEMAS.memoryUpsert,
    prepareArguments: (args: unknown) => memoryUpsertArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runMemoryUpsertTool(context, args),
  } satisfies ToolDefinition),
  web_search: Object.freeze({
    name: "web_search",
    label: "联网搜索",
    risk: "read",
    progressPhrase: "正在联网搜索",
    description: "V1 主题联网搜索（仅限已挂载 web_search_fetch 能力包的 Worker 使用）。",
    parameters: z.toJSONSchema(webSearchToolArgs, { io: "input" }),
    prepareArguments: (args: unknown) => webSearchToolArgs.parse(args),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("web_search");
      const { query } = webSearchToolArgs.parse(args);
      const result = context.webSearch
        ? await context.webSearch(query)
        : { ok: false, code: "web_search_not_configured" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean }).ok === false,
      };
    },
  } satisfies ToolDefinition),
  web_fetch: Object.freeze({
    name: "web_fetch",
    label: "读取网页",
    risk: "read",
    progressPhrase: "正在读取网页",
    description: "V1 主题网页读取（仅限已挂载 web_search_fetch 能力包的 Worker 使用）。",
    parameters: z.toJSONSchema(webFetchToolArgs, { io: "input" }),
    prepareArguments: (args: unknown) => webFetchToolArgs.parse(args),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("web_fetch");
      const { url } = webFetchToolArgs.parse(args);
      const result = context.webFetch
        ? await context.webFetch(url)
        : { ok: false, code: "web_fetch_not_configured" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean }).ok === false,
      };
    },
  } satisfies ToolDefinition),
  request_user_decision: Object.freeze({
    name: "request_user_decision",
    label: "请求用户拍板",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在请求用户拍板",
    description:
      "当任务遇到明显歧义、互斥方案或需要用户拍板后才能继续推进时，结构化上报卡点问题与 2–3 个可选方案，挂起任务等待用户拍板。",
    parameters: z.toJSONSchema(requestUserDecisionArgs, { io: "input" }),
    prepareArguments: (args: unknown) =>
      requestUserDecisionArgs.parse(normalizeRequestUserDecisionArgs(args)),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("request_user_decision");
      const parsed = requestUserDecisionArgs.parse(normalizeRequestUserDecisionArgs(args));
      const result = context.requestUserDecision
        ? context.requestUserDecision({
            question: parsed.question,
            ...(parsed.options ? { options: parsed.options } : {}),
            ...(parsed.summary ? { summary: parsed.summary } : {}),
          })
        : { accepted: false, recorded: false };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
  list_project_files: Object.freeze({
    name: "list_project_files",
    label: "列出项目文件",
    risk: "read",
    progressPhrase: "正在扫描项目文件夹",
    description: "列出当前项目绑定文件夹下的目录与文件清单（自动屏蔽 .desk 元信息区）。",
    parameters: PROJECT_TOOL_SCHEMAS.listProjectFiles,
    prepareArguments: (args: unknown) => listProjectFilesArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runListProjectFilesTool(context, args),
  } satisfies ToolDefinition),
  read_project_file: Object.freeze({
    name: "read_project_file",
    label: "读取项目文件",
    risk: "read",
    progressPhrase: "正在读取项目文件",
    description:
      "读取当前项目文件夹内的文本/Markdown/CSV/JSON 文件内容，支持可选 offset（1-based 起始行）与 limit（行数上限）分页读取。",
    parameters: PROJECT_TOOL_SCHEMAS.readProjectFile,
    prepareArguments: (args: unknown) => readProjectFileArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runReadProjectFileTool(context, args),
  } satisfies ToolDefinition),
  write_project_file: Object.freeze({
    name: "write_project_file",
    label: "写入项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在写入项目文件",
    description: "写入或更新当前项目文件夹内的文件（如 Markdown、CSV、脚本、一次性 HTML 图表）。",
    parameters: PROJECT_TOOL_SCHEMAS.writeProjectFile,
    prepareArguments: (args: unknown) => writeProjectFileArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runWriteProjectFileTool(context, args),
  } satisfies ToolDefinition),
  edit_project_file: Object.freeze({
    name: "edit_project_file",
    label: "局部编辑项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在局部编辑项目文件",
    description:
      "对项目文件执行精确局部文本替换（oldText 默认需唯一匹配，或传 replaceAll: true）；修改已有文件时优先使用而非整文件覆盖。",
    parameters: PROJECT_TOOL_SCHEMAS.editProjectFile,
    prepareArguments: (args: unknown) => editProjectFileArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runEditProjectFileTool(context, args),
  } satisfies ToolDefinition),
  grep_project_files: Object.freeze({
    name: "grep_project_files",
    label: "搜索项目文件内容",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在搜索项目文件内容",
    description:
      "在项目文件夹内按文本或正则检索匹配行（自动跳过 .desk、.git、node_modules 与二进制文件）。",
    parameters: PROJECT_TOOL_SCHEMAS.grepProjectFiles,
    prepareArguments: (args: unknown) => grepProjectFilesArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runGrepProjectFilesTool(context, args),
  } satisfies ToolDefinition),
  find_project_files: Object.freeze({
    name: "find_project_files",
    label: "查找项目文件",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查找项目文件",
    description:
      "按路径子串或 glob 模式在项目文件夹内查找文件路径（自动跳过 .desk、.git、node_modules）。",
    parameters: PROJECT_TOOL_SCHEMAS.findProjectFiles,
    prepareArguments: (args: unknown) => findProjectFilesArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runFindProjectFilesTool(context, args),
  } satisfies ToolDefinition),
  run_project_script: Object.freeze({
    name: "run_project_script",
    label: "运行项目脚本",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在执行工作区命令",
    description: "在当前项目文件夹内运行数据处理脚本（禁止访问 .desk 或越出项目目录）。",
    parameters: PROJECT_TOOL_SCHEMAS.runProjectScript,
    prepareArguments: (args: unknown) => runProjectScriptArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runProjectScriptTool(context, args),
  } satisfies ToolDefinition),
  update_task_progress: Object.freeze({
    name: "update_task_progress",
    label: "更新任务进度",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在更新任务阶段与清单",
    description:
      "更新当前任务所在阶段（stage 必须严格匹配项目已配置的 stages 之一，严禁写入状态说明或长句）、内部 todo 进度及生命周期模式。",
    parameters: PROJECT_TOOL_SCHEMAS.updateTaskProgress,
    prepareArguments: (args: unknown) => updateTaskProgressArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runUpdateTaskProgressTool(context, args),
  } satisfies ToolDefinition),
  escalate_to_secretary: Object.freeze({
    name: "escalate_to_secretary",
    label: "上浮至秘书协同",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在上浮至秘书协同",
    description:
      "当遇到需要跨主题引用、跨主题对齐或超出本主题权限边界的诉求时，将其结构化上浮给全局秘书协调，绝不越权访问其他主题。",
    parameters: z.toJSONSchema(escalateToSecretaryArgs, { io: "input" }),
    prepareArguments: (args: unknown) => escalateToSecretaryArgs.parse(args),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("escalate_to_secretary");
      const parsed = escalateToSecretaryArgs.parse(args);
      const result = context.escalateToSecretary
        ? context.escalateToSecretary({
            reason: parsed.reason,
            ...(parsed.targetTopicHint ? { targetTopicHint: parsed.targetTopicHint } : {}),
            ...(parsed.suggestedAction ? { suggestedAction: parsed.suggestedAction } : {}),
          })
        : { accepted: false };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
});

export function toolProgressPhrase(toolName: string): string {
  return TOOL_REGISTRY[toolName as RuntimeToolId]?.progressPhrase ?? "正在使用工具";
}

export function toolRisk(toolName: string): ToolRisk {
  return TOOL_REGISTRY[toolName as RuntimeToolId]?.risk ?? "write";
}

function instantiateTool(id: RuntimeToolId, context: AnyToolContext): AgentTool {
  const entry: ToolDefinition = TOOL_REGISTRY[id];
  const {
    execute,
    progressPhrase: _,
    risk: _risk,
    executionMode,
    prepareArguments,
    ...declaration
  } = entry;
  return {
    ...declaration,
    parameters: structuredClone(declaration.parameters),
    ...(executionMode ? { executionMode } : {}),
    ...(prepareArguments ? { prepareArguments } : {}),
    execute: (_id, args) => execute(context, args),
  };
}

const noopWorkerContext: ToolContext = {};

export function bindSecretaryTools(context: SecretaryToolContext): AgentTool[] {
  const fullContext: AnyToolContext = { ...noopWorkerContext, ...context };
  const secretaryIds: readonly RuntimeToolId[] = (SECRETARY_TOOL_IDS as readonly string[]).includes(
    "steer_worker",
  )
    ? SECRETARY_TOOL_IDS
    : [...SECRETARY_TOOL_IDS, "steer_worker"];
  return secretaryIds.map((id) => instantiateTool(id, fullContext));
}

export function bindToolsForRole(
  role: SessionKind,
  ids: readonly RuntimeToolId[],
  context: AnyToolContext,
): AgentTool[] {
  for (const id of ids) {
    if (role === "secretary" && !SECRETARY_TOOL_SET.has(id) && id !== "steer_worker") {
      throw new Error(`Secretary cannot bind forbidden tool: ${id}`);
    }
    if (role === "worker" && (SECRETARY_CONTROL_TOOL_SET.has(id) || id === "steer_worker")) {
      throw new Error(`Worker cannot bind secretary control tool: ${id}`);
    }
  }
  return ids.map((id) => instantiateTool(id, context));
}

export function bindWorkerToolsForTopic(
  topicId: string,
  registry: TopicCapabilityRegistry,
  context: ToolContext,
): AgentTool[] {
  const allowed = registry.resolveAllowedWorkerTools(topicId);
  return bindTools(allowed, context);
}

export function getToolSchemaMeta(id: RuntimeToolId): {
  name: RuntimeToolId;
  label: string;
  description: string;
  parameters: unknown;
} {
  const entry: ToolDefinition = TOOL_REGISTRY[id];
  return {
    name: id,
    label: entry.label,
    description: entry.description,
    parameters: entry.parameters,
  };
}

export function bindTools(ids: readonly WorkerToolId[], context: ToolContext): AgentTool[] {
  return bindToolsForRole("worker", ids, context);
}
