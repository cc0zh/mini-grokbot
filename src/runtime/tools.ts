import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  getToolCatalogEntry,
  SECRETARY_CONTROL_TOOL_SET,
  SECRETARY_TOOL_IDS,
  SECRETARY_TOOL_SET,
  type SessionKind,
  TOOL_CATALOG,
  type ToolHandlerMap,
  type ToolId,
  type WorkerToolId,
} from "../contracts/index.js";
import type {
  TopicCapabilityRegistry,
  WorkerToolResolutionOptions,
} from "../governance/capabilities.js";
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
  PROJECT_TOOL_PARSERS,
  PROJECT_TOOL_SCHEMAS,
  type ProjectToolRuntimeContext,
  runEditProjectFileTool,
  runFindProjectFilesTool,
  runGrepProjectFilesTool,
  runListProjectFilesTool,
  runProjectScriptTool,
  runReadProjectFileTool,
  runUpdateTaskProgressTool,
  runWriteProjectFileTool,
} from "./project-tools.js";
import {
  RECEIPT_TOOL_PARSERS,
  RECEIPT_TOOL_SCHEMAS,
  type ReceiptToolRuntimeContext,
  runAskTool,
  runInspectReceiptTool,
  runReplyWorkerAskTool,
  runSessionActivityTool,
  runSessionReadTool,
  runSessionStatsTool,
} from "./receipt-tools.js";
import {
  runCreateTopicTool,
  runDispatchWorkerTool,
  runDispatchWorkflowTool,
  runGetWorkerReceiptTool,
  runListTopicsTool,
  runManageScheduleTool,
  runSteerWorkerTool,
  runStopWorkerTool,
  SECRETARY_TOOL_PARSERS,
  SECRETARY_TOOL_SCHEMAS,
  type SecretaryToolContext,
} from "./secretary-tools.js";

import {
  runSpawnSubagentTool,
  SUBAGENT_TOOL_PARSERS,
  SUBAGENT_TOOL_SCHEMAS,
  type SubagentToolRuntimeContext,
} from "./subagent-tools.js";

export type { SecretaryToolContext };

export interface ToolContext
  extends ProjectToolRuntimeContext,
    MemoryToolRuntimeContext,
    ReceiptToolRuntimeContext,
    SubagentToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  webSearch?(query: string): Promise<unknown> | unknown;
  webFetch?(url: string): Promise<unknown> | unknown;
  beforeToolExecution?: (toolName: string) => Promise<void>;
}

type AnyToolContext = ToolContext & Partial<SecretaryToolContext>;

interface RuntimeToolBinding {
  readonly description: string;
  readonly parameters: AgentTool["parameters"];
  readonly prepareArguments?: (args: unknown) => unknown;
  execute(context: AnyToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
}

const webSearchToolArgs = z.strictObject({ query: z.string().min(1) });
const webFetchToolArgs = z.strictObject({ url: z.string().min(1) });

const TOOL_REGISTRY: Readonly<Record<ToolId, RuntimeToolBinding>> = Object.freeze({
  create_topic: Object.freeze({
    description:
      "当 <desk-situation> 或 list_topics 中不存在匹配主题（Topic）时，立即创建新项目并自动分配本地工作目录，随后可直接用返回的 topic.id 调用 dispatch_worker 派发任务。",
    parameters: SECRETARY_TOOL_SCHEMAS.createTopic,
    prepareArguments: SECRETARY_TOOL_PARSERS.createTopic,
    execute: (context: AnyToolContext, args: unknown) => runCreateTopicTool(context, args),
  }),
  dispatch_worker: Object.freeze({
    description:
      "在指定 Topic 下派发或唤醒独立 Worker 执行任务。需同时提供 brief（<=30 字一句话人话意图，用于前端单行展示）、prompt（自包含完整执行指令，兼容旧 task）以及可选 requiresApproval（省略时遵循项目 autoDispatch 策略，仅高风险或明确要求确认时传 true）。",
    parameters: SECRETARY_TOOL_SCHEMAS.dispatchWorker,
    prepareArguments: SECRETARY_TOOL_PARSERS.dispatchWorker,
    execute: (context: AnyToolContext, args: unknown) => runDispatchWorkerTool(context, args),
  }),
  dispatch_workflow: Object.freeze({
    description:
      "在指定 Topic 下启动持久化声明式事务工作流（支持 presetId 预设蓝图如 arena-compare / tdd-critic-loop / parallel-research / shadow-self-heal，或直接提交符合 schema 的临时 DAG blueprint），在隔离快照中执行并行分叉、确定性实证门禁、有界打回环路与汇流裁决。",
    parameters: SECRETARY_TOOL_SCHEMAS.dispatchWorkflow,
    prepareArguments: SECRETARY_TOOL_PARSERS.dispatchWorkflow,
    execute: (context: AnyToolContext, args: unknown) => runDispatchWorkflowTool(context, args),
  }),
  steer_worker: Object.freeze({
    description:
      "向正在运行中的 Topic Worker 注入中场补充要求或目标修订（steer），无需叫停重派即可让其立即采纳并调整后续执行。",
    parameters: SECRETARY_TOOL_SCHEMAS.steerWorker,
    prepareArguments: SECRETARY_TOOL_PARSERS.steerWorker,
    execute: (context: AnyToolContext, args: unknown) => runSteerWorkerTool(context, args),
  }),
  stop_worker: Object.freeze({
    description: "暂停指定的 Topic Worker 会话（若用户已接管则退避）。",
    parameters: SECRETARY_TOOL_SCHEMAS.stopWorker,
    prepareArguments: SECRETARY_TOOL_PARSERS.stopWorker,
    execute: (context: AnyToolContext, args: unknown) => runStopWorkerTool(context, args),
  }),
  get_worker_receipt: Object.freeze({
    description: "仅读取 Worker 结构化回执摘要，不接触原始工具输出。",
    parameters: SECRETARY_TOOL_SCHEMAS.getWorkerReceipt,
    prepareArguments: SECRETARY_TOOL_PARSERS.getWorkerReceipt,
    execute: (context: AnyToolContext, args: unknown) => runGetWorkerReceiptTool(context, args),
  }),
  manage_schedule: Object.freeze({
    description: "创建、暂停、恢复、删除或列出 Topic 轻量定时任务。",
    parameters: SECRETARY_TOOL_SCHEMAS.manageSchedule,
    prepareArguments: SECRETARY_TOOL_PARSERS.manageSchedule,
    execute: (context: AnyToolContext, args: unknown) => runManageScheduleTool(context, args),
  }),
  list_topics: Object.freeze({
    description: "列出全部长期主题及各自 Worker 状态概览。",
    parameters: SECRETARY_TOOL_SCHEMAS.listTopics,
    execute: (context: AnyToolContext, args: unknown) => runListTopicsTool(context, args),
  }),
  memory_search: Object.freeze({
    description:
      "按关键词检索记忆摘要索引（只返回 <=80 字一句话摘要与元信息，不吐出长正文；Worker 仅可查 global 与当前 Topic，秘书可跨 Topic 查）。",
    parameters: MEMORY_TOOL_SCHEMAS.memorySearch,
    prepareArguments: (args: unknown) => memorySearchArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runMemorySearchTool(context, args),
  }),
  memory_read: Object.freeze({
    description:
      "按记忆 ID 读取完整正文与来源锚点（仅限已挂载 topic_memory 能力包的 Worker 在 global 与当前 Topic 内使用；秘书禁止调用）。",
    parameters: MEMORY_TOOL_SCHEMAS.memoryRead,
    prepareArguments: (args: unknown) => memoryReadArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runMemoryReadTool(context, args),
  }),
  memory_upsert: Object.freeze({
    description:
      "新增或推翻可跨任务复用的经验条目（固定写入 kind='experience'、source='agent_inferred'；Worker 强制锁死仅可写当前 Topic；严禁修改、覆盖或 supersedes 主人硬规矩）。",
    parameters: MEMORY_TOOL_SCHEMAS.memoryUpsert,
    prepareArguments: (args: unknown) => memoryUpsertArgs.parse(args),
    execute: (context: AnyToolContext, args: unknown) => runMemoryUpsertTool(context, args),
  }),
  web_search: Object.freeze({
    description: "主题工作区联网搜索（仅限已挂载 web_search_fetch 能力包的 Worker 使用）。",
    parameters: z.toJSONSchema(webSearchToolArgs, { io: "input" }),
    prepareArguments: (args: unknown) => webSearchToolArgs.parse(args),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("web_search");
      const { query } = webSearchToolArgs.parse(args);
      const fn = context.toolHandlers?.web_search;
      const result = fn
        ? await fn({ query })
        : context.webSearch
          ? await context.webSearch(query)
          : { ok: false, code: "web_search_not_configured" };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean }).ok === false,
      };
    },
  }),
  web_fetch: Object.freeze({
    description: "主题工作区网页正文抓取（仅限已挂载 web_search_fetch 能力包的 Worker 使用）。",
    parameters: z.toJSONSchema(webFetchToolArgs, { io: "input" }),
    prepareArguments: (args: unknown) => webFetchToolArgs.parse(args),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("web_fetch");
      const { url } = webFetchToolArgs.parse(args);
      const fn = context.toolHandlers?.web_fetch;
      const result = fn
        ? await fn({ url })
        : context.webFetch
          ? await context.webFetch(url)
          : { ok: false, code: "web_fetch_not_configured" };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean }).ok === false,
      };
    },
  }),
  list_project_files: Object.freeze({
    description: "列出当前项目绑定文件夹下的目录与文件清单（自动屏蔽 .desk 元信息区）。",
    parameters: PROJECT_TOOL_SCHEMAS.listProjectFiles,
    prepareArguments: PROJECT_TOOL_PARSERS.listProjectFiles,
    execute: (context: AnyToolContext, args: unknown) => runListProjectFilesTool(context, args),
  }),
  read_project_file: Object.freeze({
    description:
      "读取当前项目文件夹内的文本/Markdown/CSV/JSON 文件内容，支持可选 offset（1-based 起始行）与 limit（行数上限）分页读取。",
    parameters: PROJECT_TOOL_SCHEMAS.readProjectFile,
    prepareArguments: PROJECT_TOOL_PARSERS.readProjectFile,
    execute: (context: AnyToolContext, args: unknown) => runReadProjectFileTool(context, args),
  }),
  write_project_file: Object.freeze({
    description: "写入或更新当前项目文件夹内的文件（如 Markdown、CSV、脚本、一次性 HTML 图表）。",
    parameters: PROJECT_TOOL_SCHEMAS.writeProjectFile,
    prepareArguments: PROJECT_TOOL_PARSERS.writeProjectFile,
    execute: (context: AnyToolContext, args: unknown) => runWriteProjectFileTool(context, args),
  }),
  edit_project_file: Object.freeze({
    description:
      "对项目文件执行精确局部文本替换（oldText 默认需唯一匹配，或传 replaceAll: true）；修改已有文件时优先使用而非整文件覆盖。",
    parameters: PROJECT_TOOL_SCHEMAS.editProjectFile,
    prepareArguments: PROJECT_TOOL_PARSERS.editProjectFile,
    execute: (context: AnyToolContext, args: unknown) => runEditProjectFileTool(context, args),
  }),
  grep_project_files: Object.freeze({
    description:
      "在项目文件夹内按文本或正则检索匹配行（自动跳过 .desk、.git、node_modules 与二进制文件）。",
    parameters: PROJECT_TOOL_SCHEMAS.grepProjectFiles,
    prepareArguments: PROJECT_TOOL_PARSERS.grepProjectFiles,
    execute: (context: AnyToolContext, args: unknown) => runGrepProjectFilesTool(context, args),
  }),
  find_project_files: Object.freeze({
    description:
      "按路径子串或 glob 模式在项目文件夹内查找文件路径（自动跳过 .desk、.git、node_modules）。",
    parameters: PROJECT_TOOL_SCHEMAS.findProjectFiles,
    prepareArguments: PROJECT_TOOL_PARSERS.findProjectFiles,
    execute: (context: AnyToolContext, args: unknown) => runFindProjectFilesTool(context, args),
  }),
  run_project_script: Object.freeze({
    description: "在当前项目文件夹内运行数据处理脚本（禁止访问 .desk 或越出项目目录）。",
    parameters: PROJECT_TOOL_SCHEMAS.runProjectScript,
    prepareArguments: PROJECT_TOOL_PARSERS.runProjectScript,
    execute: (context: AnyToolContext, args: unknown) => runProjectScriptTool(context, args),
  }),
  update_task_progress: Object.freeze({
    description:
      "更新当前任务所在阶段（stage 必须严格匹配项目已配置的 stages 之一，严禁写入状态说明或长句）、内部 todo 进度及生命周期模式。",
    parameters: PROJECT_TOOL_SCHEMAS.updateTaskProgress,
    prepareArguments: PROJECT_TOOL_PARSERS.updateTaskProgress,
    execute: (context: AnyToolContext, args: unknown) => runUpdateTaskProgressTool(context, args),
  }),
  inspect_receipt: Object.freeze({
    description:
      "按需无损切片读取历史工具执行存根的完整输出（支持 offset_line/limit_lines、tail_lines 或 grep 过滤）。",
    parameters: RECEIPT_TOOL_SCHEMAS.inspectReceipt,
    prepareArguments: RECEIPT_TOOL_PARSERS.inspectReceipt,
    execute: (context: AnyToolContext, args: unknown) => runInspectReceiptTool(context, args),
  }),
  ask: Object.freeze({
    description:
      "遇到卡点、歧义、报错或需拍板时发起结构化提问（可附 options、receipt_ids；由秘书托管时默认先由秘书排障回复，若确需人类拍板可传 must_ask_human: true）。",
    parameters: RECEIPT_TOOL_SCHEMAS.ask,
    prepareArguments: RECEIPT_TOOL_PARSERS.ask,
    execute: (context: AnyToolContext, args: unknown) => runAskTool(context, args),
  }),
  spawn_subagent: Object.freeze({
    description:
      "由执行助手（depth=1）派生受控子代理协助并行调研或局部隔离修改：mode='scout'（默认，零拷贝共享只读视图，物理禁止写操作）或 mode='subworker'（隔离 CoW 子沙箱，支持可选无 Shell 校验命令 verifyCommand，通过后按读写集无冲突合入父快照）。子代理权限严格为父级子集且不可再派生或发起 ask。",
    parameters: SUBAGENT_TOOL_SCHEMAS.spawnSubagent,
    prepareArguments: SUBAGENT_TOOL_PARSERS.spawnSubagent,
    execute: (context: AnyToolContext, args: unknown) => runSpawnSubagentTool(context, args),
  }),
  session_stats: Object.freeze({
    description:
      "只读查看目标会话的健康度脉冲、高频工具榜、失败次数、空闲时长及确定性异常信号（如 repeated_failure_streak）。",
    parameters: RECEIPT_TOOL_SCHEMAS.sessionStats,
    prepareArguments: RECEIPT_TOOL_PARSERS.sessionStats,
    execute: (context: AnyToolContext, args: unknown) => runSessionStatsTool(context, args),
  }),
  session_activity: Object.freeze({
    description:
      "只读查询目标会话最近的 tool_receipts 轻量活动流（不含原始输出正文），用于快速定位失败存根 ID。",
    parameters: RECEIPT_TOOL_SCHEMAS.sessionActivity,
    prepareArguments: RECEIPT_TOOL_PARSERS.sessionActivity,
    execute: (context: AnyToolContext, args: unknown) => runSessionActivityTool(context, args),
  }),
  session_read: Object.freeze({
    description:
      "只读查看目标会话的状态、待处理提问与最近 user/assistant 纯文本对话（绝不返回 toolCall/toolResult）。",
    parameters: RECEIPT_TOOL_SCHEMAS.sessionRead,
    prepareArguments: RECEIPT_TOOL_PARSERS.sessionRead,
    execute: (context: AnyToolContext, args: unknown) => runSessionReadTool(context, args),
  }),
  reply_worker_ask: Object.freeze({
    description:
      "针对 Worker 通过 ask 发起的提问：选择 action='answer' 直接回复并解封 Worker 继续执行，或选择 action='escalate_to_human' 升级为人类待办审批。",
    parameters: RECEIPT_TOOL_SCHEMAS.replyWorkerAsk,
    prepareArguments: RECEIPT_TOOL_PARSERS.replyWorkerAsk,
    execute: (context: AnyToolContext, args: unknown) => runReplyWorkerAskTool(context, args),
  }),
});

export function toolProgressPhrase(toolName: string): string {
  return getToolCatalogEntry(toolName)?.progressPhrase ?? "正在使用工具";
}

export function toolRisk(toolName: string): ToolRisk {
  return getToolCatalogEntry(toolName)?.risk ?? "write";
}

function instantiateTool(id: ToolId, context: AnyToolContext): AgentTool {
  const catalogMeta = TOOL_CATALOG[id];
  const binding = TOOL_REGISTRY[id];
  return {
    name: catalogMeta.id,
    label: catalogMeta.label,
    description: binding.description,
    parameters: structuredClone(binding.parameters),
    ...("executionMode" in catalogMeta && catalogMeta.executionMode
      ? { executionMode: catalogMeta.executionMode }
      : {}),
    ...(binding.prepareArguments ? { prepareArguments: binding.prepareArguments } : {}),
    execute: (_callId, args) => binding.execute(context, args),
  };
}

const noopWorkerContext: ToolContext = {};

export function bindSecretaryTools(
  context: Partial<SecretaryToolContext> & { toolHandlers?: ToolHandlerMap },
): AgentTool[] {
  const fullContext: AnyToolContext = { ...noopWorkerContext, ...context };
  const sortedIds = [...SECRETARY_TOOL_IDS].sort((a, b) => a.localeCompare(b));
  return sortedIds.map((id) => instantiateTool(id, fullContext));
}

export function bindToolsForRole(
  role: SessionKind,
  ids: readonly ToolId[],
  context: AnyToolContext,
): AgentTool[] {
  for (const id of ids) {
    if (role === "secretary" && !SECRETARY_TOOL_SET.has(id)) {
      throw new Error(`Secretary cannot bind forbidden tool: ${id}`);
    }
    if (role === "worker" && SECRETARY_CONTROL_TOOL_SET.has(id)) {
      throw new Error(`Worker cannot bind secretary control tool: ${id}`);
    }
  }
  return ids.map((id) => instantiateTool(id, context));
}

export function bindWorkerToolsForTopic(
  topicId: string,
  registry: TopicCapabilityRegistry,
  context: ToolContext,
  options?: WorkerToolResolutionOptions,
): AgentTool[] {
  const allowed = [...registry.resolveAllowedWorkerTools(topicId, options)].sort((a, b) =>
    a.localeCompare(b),
  );
  return bindTools(allowed, context);
}

export function getToolSchemaMeta(id: ToolId): {
  name: ToolId;
  label: string;
  description: string;
  parameters: unknown;
} {
  const catalogMeta = TOOL_CATALOG[id];
  const binding = TOOL_REGISTRY[id];
  return {
    name: id,
    label: catalogMeta.label,
    description: binding.description,
    parameters: binding.parameters,
  };
}

export function bindTools(ids: readonly WorkerToolId[], context: ToolContext): AgentTool[] {
  return bindToolsForRole("worker", ids, context);
}
