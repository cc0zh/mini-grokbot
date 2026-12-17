import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";

import type { SessionKind } from "../contracts/session-state.js";
import {
  FILE_READ_TOOL_SET,
  getToolCatalogEntry,
  SECRETARY_CONTROL_TOOL_SET,
  SECRETARY_TOOL_IDS,
  SECRETARY_TOOL_SET,
  TOOL_CATALOG,
  type ToolId,
  type WorkerToolId,
} from "../contracts/tool-catalog.js";
import {
  TOOL_PARAM_SCHEMAS,
  type ToolHandlerInputMap,
  type TypedToolHandlerMap,
  toToolInputJsonSchema,
} from "../contracts/tool-handler-ports.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  truncateToolOutputText,
} from "../contracts/tool-output.js";
import type { TodoWriteInput, TodoWriteResult } from "../contracts/workspace-schemas.js";
import type {
  TopicCapabilityRegistry,
  WorkerToolResolutionOptions,
} from "../governance/capabilities.js";
import { TodoPolicy } from "../governance/todo-policy.js";
import type { ToolRisk } from "../governance/tool-gate.js";
import { extractBrief } from "./desk-context.js";
import {
  type ProjectToolRuntimeContext,
  runEditProjectFileTool,
  runFindProjectFilesTool,
  runGrepProjectFilesTool,
  runListProjectFilesTool,
  runProjectScriptTool,
  runReadProjectFileTool,
  runWriteProjectFileTool,
} from "./project-tools.js";
import { runAskTool, runSpawnSubagentTool } from "./receipt-tools.js";

export interface ToolContext extends ProjectToolRuntimeContext {
  toolHandlers?: TypedToolHandlerMap;
  webSearch?(query: string): Promise<unknown> | unknown;
  webFetch?(url: string): Promise<unknown> | unknown;
  beforeToolExecution?: (toolName: string) => Promise<void>;
}

interface RuntimeToolBinding {
  readonly description: string;
  readonly parameters: AgentTool["parameters"];
  readonly prepareArguments?: (args: unknown) => unknown;
  execute(context: ToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
}

function getTypedHandlers(context: ToolContext): TypedToolHandlerMap | undefined {
  return context.toolHandlers as TypedToolHandlerMap | undefined;
}

function isHandlerResultError(result: unknown): boolean {
  if (result === null) return true;
  if (typeof result !== "object") return false;
  const rec = result as { ok?: unknown; accepted?: unknown };
  return rec.ok === false || rec.accepted === false;
}

function formatJsonToolResult(result: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: isHandlerResultError(result),
  };
}

function prepareDispatchWorkflowArgs(args: unknown) {
  const parsed = TOOL_PARAM_SCHEMAS.dispatch_workflow.parse(args);
  if (!parsed.presetId && !parsed.blueprint) {
    throw new Error("dispatch_workflow requires presetId or blueprint");
  }
  return parsed;
}

function prepareDispatchWorkerArgs(args: unknown) {
  const parsed = TOOL_PARAM_SCHEMAS.dispatch_worker.parse(args);
  const effectivePrompt = parsed.prompt ?? parsed.task;
  if (!effectivePrompt) {
    throw new Error("dispatch_worker requires non-empty prompt or task");
  }
  if (parsed.brief && [...parsed.brief].length > 30) {
    throw new Error("dispatch_worker brief must be at most 30 characters");
  }
  return {
    ...parsed,
    prompt: effectivePrompt,
    brief: parsed.brief ?? extractBrief(effectivePrompt, 30),
    ...(parsed.requiresApproval !== undefined ? { requiresApproval: parsed.requiresApproval } : {}),
  };
}

function defineHandlerTool<K extends ToolId>(
  id: K,
  description: string,
  options?: {
    readonly omitPrepareArguments?: boolean;
    readonly prepareArguments?: (args: unknown) => unknown;
    readonly toHandlerInput?: (
      rawParsed: ReturnType<(typeof TOOL_PARAM_SCHEMAS)[K]["parse"]>,
    ) => ToolHandlerInputMap[K];
    readonly unavailableResult?: unknown;
  },
): RuntimeToolBinding {
  const schema = TOOL_PARAM_SCHEMAS[id];
  const parameters = toToolInputJsonSchema(id);
  const prepareArgs = options?.omitPrepareArguments
    ? undefined
    : (options?.prepareArguments ?? ((raw: unknown) => schema.parse(raw)));
  const unavailable =
    options && "unavailableResult" in options
      ? options.unavailableResult
      : { ok: false, accepted: false, code: "unavailable" };

  return Object.freeze({
    description,
    parameters,
    ...(prepareArgs ? { prepareArguments: prepareArgs } : {}),
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.(id);
      const rawParsed = schema.parse(args) as ReturnType<(typeof TOOL_PARAM_SCHEMAS)[K]["parse"]>;
      const input = options?.toHandlerInput
        ? options.toHandlerInput(rawParsed)
        : (rawParsed as ToolHandlerInputMap[K]);
      const fn = getTypedHandlers(context)?.[id];
      const result = fn ? await fn(input) : unavailable;
      return formatJsonToolResult(result);
    },
  });
}

function defineWorkspaceTool(
  id: ToolId,
  description: string,
  runner: (context: ProjectToolRuntimeContext, args: unknown) => ReturnType<AgentTool["execute"]>,
): RuntimeToolBinding {
  return Object.freeze({
    description,
    parameters: toToolInputJsonSchema(id),
    prepareArguments: (args: unknown) => TOOL_PARAM_SCHEMAS[id].parse(args),
    execute: (context: ToolContext, args: unknown) => runner(context, args),
  });
}

const TOOL_REGISTRY: Readonly<Record<ToolId, RuntimeToolBinding>> = Object.freeze({
  create_topic: defineHandlerTool(
    "create_topic",
    "当 <desk-situation> 或 list_topics 中不存在匹配主题（Topic）时，立即创建新项目并自动分配本地工作目录，随后可直接用返回的 topic.id 调用 dispatch_worker 派发任务。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  dispatch_worker: defineHandlerTool(
    "dispatch_worker",
    "在指定 Topic 下派发或唤醒驻场同事（Coworker，每个主题在编上限 5 名；凡需修改代码/修复漏洞/迁移默认一步派 general，仅纯只读问答派 scout）。需提供 brief（<=30 字一句话人话意图）与 prompt（忠实转达任务目标、消解后的上下文与硬约束；未通过回执看见仓库实证前，不替数据面预写代码级微观实现），及可选 agentType 与 requiresApproval。回调轮次受 retryBudget 硬门控。",
    {
      prepareArguments: prepareDispatchWorkerArgs,
      toHandlerInput: (parsed) => {
        const effectivePrompt = parsed.prompt ?? parsed.task;
        if (!effectivePrompt) {
          throw new Error("dispatch_worker requires non-empty prompt or task");
        }
        const effectiveBrief = parsed.brief
          ? [...parsed.brief].slice(0, 30).join("")
          : extractBrief(effectivePrompt, 30);
        return {
          topicId: parsed.topicId,
          brief: effectiveBrief,
          prompt: effectivePrompt,
          task: effectivePrompt,
          ...(parsed.requiresApproval !== undefined
            ? { requiresApproval: parsed.requiresApproval }
            : {}),
          ...(parsed.workerSessionId ? { workerSessionId: parsed.workerSessionId } : {}),
          ...(parsed.agentType ? { agentType: parsed.agentType } : {}),
          ...(parsed.lifecycleMode ? { lifecycleMode: parsed.lifecycleMode } : {}),
          ...(parsed.skills !== undefined ? { skills: parsed.skills } : {}),
          ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
        };
      },
      unavailableResult: { accepted: false, code: "unavailable" },
    },
  ),
  dispatch_workflow: defineHandlerTool(
    "dispatch_workflow",
    "在指定 Topic 下启动持久化声明式事务工作流（支持 presetId 预设蓝图或自定义 YAML/DAG blueprint；支持可选 baseSnapshotId 以指定候选分支快照为基线继续衍生子分支而不污染主工作区；节点 writeScope 支持目录名、尾斜杠目录或 glob 模式，单路终态验证通过自动晋升快照），在隔离快照中执行并行分叉、确定性实证门禁、有界打回环路与汇流裁决。",
    {
      prepareArguments: prepareDispatchWorkflowArgs,
      toHandlerInput: (parsed) => {
        if (!parsed.presetId && !parsed.blueprint) {
          throw new Error("dispatch_workflow requires presetId or blueprint");
        }
        return parsed;
      },
    },
  ),
  cancel_workflow: defineHandlerTool(
    "cancel_workflow",
    "一键级联终止指定运行中或挂起的工作流作业（workflowRunId），立即中止所有在跑工序节点并清理未晋升的临时沙箱。",
  ),
  resume_workflow: defineHandlerTool(
    "resume_workflow",
    "从失败态（failed）工作流的已通过节点快照处断点续跑未完成的失败工序。",
  ),
  steer_worker: defineHandlerTool(
    "steer_worker",
    "向正在运行中的 Topic 驻场同事注入中场补充要求或目标修订（steer），无需叫停重派即可让其立即采纳并调整后续执行。",
    { unavailableResult: { accepted: false, code: "unavailable" } },
  ),
  stop_worker: defineHandlerTool(
    "stop_worker",
    "叫停指定运行中或停滞（stalled）的 Topic 驻场同事会话。",
    { unavailableResult: { accepted: false, code: "unavailable" } },
  ),
  dismiss_coworker: defineHandlerTool(
    "dismiss_coworker",
    "解雇并归档指定的 Topic 驻场同事（如运行中先安全叫停），释放该主题的驻场在编名额（5 个上限）。",
  ),
  get_worker_receipt: defineHandlerTool(
    "get_worker_receipt",
    "仅读取驻场同事结构化回执摘要，不接触原始工具输出。",
    { unavailableResult: null },
  ),
  manage_schedule: defineHandlerTool(
    "manage_schedule",
    "创建、暂停、恢复、删除或列出 Topic 定时任务（支持到期唤醒秘书或按 workflowPresetId 直接无头拉起工作流）。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  list_topics: defineHandlerTool("list_topics", "列出全部长期主题及各自驻场同事状态概览。", {
    omitPrepareArguments: true,
    unavailableResult: [],
  }),
  memory_search: defineHandlerTool(
    "memory_search",
    "按关键词检索记忆摘要索引（只返回 <=80 字一句话摘要与元信息，不吐出长正文；同事仅可查 global 与当前 Topic，秘书可跨 Topic 查）。",
    {
      toHandlerInput: (parsed) => ({
        query: parsed.query ?? "",
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.topicId ? { topicId: parsed.topicId } : {}),
        ...(parsed.includeSuperseded !== undefined
          ? { includeSuperseded: parsed.includeSuperseded }
          : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      }),
      unavailableResult: { ok: false, code: "unavailable" },
    },
  ),
  memory_read: defineHandlerTool(
    "memory_read",
    "按记忆 ID 读取完整正文与来源锚点（仅限已挂载 topic_memory 能力包的同事在 global 与当前 Topic 内使用；秘书禁止调用）。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  memory_rule_write: defineHandlerTool(
    "memory_rule_write",
    "在当前项目记忆库（memory_items, scope='topic', kind='rule'）新增或按相同摘要幂等更新项目硬规矩，并自动同步只读镜像 .desk/memory/RULES.md（仅限已挂载 topic_memory 能力包的驻场同事调用；严禁在工作区根目录直接创建 RULES.md 或 MEMORY.md）。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  web_search: Object.freeze({
    description: "主题工作区联网搜索（仅限已挂载 web_search_fetch 能力包的执行会话使用）。",
    parameters: toToolInputJsonSchema("web_search"),
    prepareArguments: (args: unknown) => TOOL_PARAM_SCHEMAS.web_search.parse(args),
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("web_search");
      const { query } = TOOL_PARAM_SCHEMAS.web_search.parse(args);
      const fn = getTypedHandlers(context)?.web_search;
      const result = fn
        ? await fn({ query })
        : context.webSearch
          ? await context.webSearch(query)
          : { ok: false, code: "web_search_not_configured" };
      return formatJsonToolResult(result);
    },
  }),
  web_fetch: Object.freeze({
    description: "主题工作区网页正文抓取（仅限已挂载 web_search_fetch 能力包的执行会话使用）。",
    parameters: toToolInputJsonSchema("web_fetch"),
    prepareArguments: (args: unknown) => TOOL_PARAM_SCHEMAS.web_fetch.parse(args),
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("web_fetch");
      const { url } = TOOL_PARAM_SCHEMAS.web_fetch.parse(args);
      const fn = getTypedHandlers(context)?.web_fetch;
      const result = fn
        ? await fn({ url })
        : context.webFetch
          ? await context.webFetch(url)
          : { ok: false, code: "web_fetch_not_configured" };
      return formatJsonToolResult(result);
    },
  }),
  list_project_files: defineWorkspaceTool(
    "list_project_files",
    "列出当前项目绑定文件夹下的目录与文件清单（自动屏蔽 .desk 元信息区；支持可选 snapshotId 查看同项目候选分支快照内的文件清单）。",
    runListProjectFilesTool,
  ),
  read_project_file: defineWorkspaceTool(
    "read_project_file",
    "读取当前项目文件夹内的文本/Markdown/CSV/JSON 文件内容，支持可选 offset（1-based 起始行）、limit（行数上限）分页读取及可选 snapshotId（只读读取同项目候选分支快照中的文件）。",
    runReadProjectFileTool,
  ),
  write_project_file: defineWorkspaceTool(
    "write_project_file",
    "写入或更新当前项目文件夹内的文件（受角色与 writeScope 物理门禁约束）。",
    runWriteProjectFileTool,
  ),
  edit_project_file: defineWorkspaceTool(
    "edit_project_file",
    "对项目文件执行精确局部文本替换：支持单处 { path, oldText, newText, replaceAll? } 或单文件多处一次性原子批量 { path, edits: [{ oldText, newText, replaceAll? }] }（最多 24 块，任一块失配则整文件零落盘回滚）；同文件多处修改请用 edits 一次性原子编辑以避免多轮串行往返。",
    runEditProjectFileTool,
  ),
  grep_project_files: defineWorkspaceTool(
    "grep_project_files",
    "在项目文件夹内按文本或正则检索匹配行（自动跳过 .desk、.git、node_modules 与二进制文件）。",
    runGrepProjectFilesTool,
  ),
  find_project_files: defineWorkspaceTool(
    "find_project_files",
    "按路径子串或 glob 模式在项目文件夹内查找文件路径（自动跳过 .desk、.git、node_modules）。",
    runFindProjectFilesTool,
  ),
  run_project_script: defineWorkspaceTool(
    "run_project_script",
    "在当前项目文件夹内运行脚本命令（严格 shell: false 直接 argv 执行；严禁使用 | & ; < > $() 等 Shell 元字符或 cmd/powershell/pwsh/bash/sh 解释器；支持可选项目内相对目录 cwd，禁止访问 .desk 或越出项目目录，只读角色禁止执行）。",
    runProjectScriptTool,
  ),
  inspect_receipt: defineHandlerTool(
    "inspect_receipt",
    "按需无损切片读取历史工具执行存根的完整输出（支持 offset_line/limit_lines、tail_lines 或 grep 过滤）。",
    {
      toHandlerInput: (p) => ({
        receiptId: p.receipt_id,
        ...(p.offset_line !== undefined ? { offsetLine: p.offset_line } : {}),
        ...(p.limit_lines !== undefined ? { limitLines: p.limit_lines } : {}),
        ...(p.tail_lines !== undefined ? { tailLines: p.tail_lines } : {}),
        ...(p.grep !== undefined ? { grep: p.grep } : {}),
      }),
      unavailableResult: { ok: false, code: "unavailable" },
    },
  ),
  ask: Object.freeze({
    description:
      "遇到卡点、歧义、报错或需拍板时发起结构化提问（可附 options、recommended_index、receipt_ids；由秘书托管时默认先由秘书排障回复，若确需人类拍板可传 must_ask_human: true）。仅在选项有明确风险或兼容性优劣时传 0 起算的 recommended_index，纯主观平列取舍不传。",
    parameters: toToolInputJsonSchema("ask"),
    prepareArguments: (args: unknown) => TOOL_PARAM_SCHEMAS.ask.parse(args),
    execute: (context: ToolContext, args: unknown) =>
      runAskTool(
        {
          toolHandlers: getTypedHandlers(context),
          beforeToolExecution: context.beforeToolExecution,
        },
        args,
      ),
  }),
  spawn_subagent: Object.freeze({
    description:
      "由驻场同事（depth=1，非工作流节点）按需派生一次性受控短工 Subagent：支持 agentType='scout'|'reviewer'（只读共享视图，默认 wait=true 同步等待并返回完整调研报告与已校验读集）、'tester'（限定测试目录写白名单）或 'worker'（隔离 CoW 沙箱，默认 wait=false 后台异步运行，也可显式传 wait=true 等待，支持可选无 Shell 校验命令 verifyCommand，通过后按读写集无冲突合入父空间）。",
    parameters: toToolInputJsonSchema("spawn_subagent"),
    prepareArguments: (args: unknown) => TOOL_PARAM_SCHEMAS.spawn_subagent.parse(args),
    execute: (context: ToolContext, args: unknown) =>
      runSpawnSubagentTool(
        {
          toolHandlers: getTypedHandlers(context),
          beforeToolExecution: context.beforeToolExecution,
        },
        args,
      ),
  }),
  session_stats: defineHandlerTool(
    "session_stats",
    "只读查看目标会话的健康度脉冲、高频工具榜、失败次数、空闲时长及确定性异常信号（如 repeated_failure_streak）。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  session_activity: defineHandlerTool(
    "session_activity",
    "只读查询目标会话最近的 tool_receipts 轻量活动流（不含原始输出正文），用于快速定位失败存根 ID。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  session_read: defineHandlerTool(
    "session_read",
    "只读查看目标会话的状态、待处理提问与最近 user/assistant 纯文本对话（绝不返回 toolCall/toolResult）。",
    { unavailableResult: { ok: false, code: "unavailable" } },
  ),
  reply_worker_ask: defineHandlerTool(
    "reply_worker_ask",
    "针对同事通过 ask 发起的提问：选择 action='answer' 直接回复并解封继续执行，或选择 action='escalate_to_human' 升级为人类待办审批（升级时可传 recommended_index：0..N-1 覆写推荐项、-1 显式清空为无推荐、省略则继承同事推荐；仅在选项有明确风险或兼容性优劣时推荐，纯主观平列取舍不传或传 -1）。",
    {
      toHandlerInput: (p) => ({
        workerSessionId: p.workerSessionId,
        ...(p.askId !== undefined ? { askId: p.askId } : {}),
        action: p.action,
        ...(p.answer !== undefined ? { answer: p.answer } : {}),
        ...(p.escalationNote !== undefined ? { escalationNote: p.escalationNote } : {}),
        ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
      }),
    },
  ),
  activate_skill: defineHandlerTool(
    "activate_skill",
    "按名称按需加载 <available_skills> 中声明的技能完整说明（SKILL.md 正文及可用 references/、scripts/ 清单）；若提供 resourcePath，则读取该技能目录下的指定参考文件。",
    {
      unavailableResult: {
        ok: false,
        code: "skill_not_found",
        message: "Skill runtime is unavailable in this session.",
      },
    },
  ),
  todo_write: Object.freeze({
    description:
      "全量替换当前驻场同事的任务清单（最多 10 条、单条 <=120 字，支持传 [] 清空）。规则：(1) 1-2 步简单问答、单文件小改或纯只读检索禁止调用；(2) >=3 步复杂任务必须在首轮与第一个实质读/执行工具同批并行发出，不单独耗费规划轮次，推进中按实情更新进度，严禁将未完成项标为 done。",
    parameters: toToolInputJsonSchema("todo_write"),
    prepareArguments: (args: unknown): TodoWriteInput => ({
      todos: TodoPolicy.normalizeTodoWriteInput(args),
    }),
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("todo_write");
      const todos = TodoPolicy.normalizeTodoWriteInput(args);
      const fn = getTypedHandlers(context)?.todo_write;
      const result: TodoWriteResult = fn
        ? ((await fn({ todos })) as TodoWriteResult)
        : {
            ok: false,
            todos: [],
            summary: "todo_write handler not configured",
            code: "todo_write_not_configured",
          };
      return {
        content: [{ type: "text" as const, text: result.summary }],
        details: result,
        isError: result.ok === false,
      };
    },
  }),
});

export function toolProgressPhrase(toolName: string): string {
  return getToolCatalogEntry(toolName)?.progressPhrase ?? "正在使用工具";
}

export function toolRisk(toolName: string): ToolRisk {
  return getToolCatalogEntry(toolName)?.risk ?? "write";
}

function spillOversizedToolText(
  toolName: ToolId,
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
  id: ToolId,
  binding: RuntimeToolBinding,
  context: ToolContext,
  args: unknown,
): ReturnType<AgentTool["execute"]> {
  const result = await binding.execute(context, args);
  const mode = FILE_READ_TOOL_SET.has(id) ? "head" : "head_tail";
  let modified = false;
  const boundedContent = result.content.map((part) => {
    if (part.type !== "text") return part;
    const probe = truncateToolOutputText(part.text, {
      mode,
      maxLines: TOOL_OUTPUT_MAX_LINES,
      maxBytes: TOOL_OUTPUT_MAX_BYTES,
    });
    if (!probe.truncated) return part;
    modified = true;
    const spillRelPath = spillOversizedToolText(id, context.executionRootDir, part.text);
    const bounded = spillRelPath
      ? truncateToolOutputText(part.text, {
          mode,
          maxLines: TOOL_OUTPUT_MAX_LINES,
          maxBytes: TOOL_OUTPUT_MAX_BYTES,
          spillRelPath,
        })
      : probe;
    return { ...part, text: bounded.text };
  });
  return modified ? { ...result, content: boundedContent } : result;
}

function instantiateTool(id: ToolId, context: ToolContext): AgentTool {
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
    execute: (_callId, args) => executeWithWriteTimeBounds(id, binding, context, args),
  };
}

export function bindSecretaryTools(context: ToolContext = {}): AgentTool[] {
  const sortedIds = [...SECRETARY_TOOL_IDS].sort((a, b) => a.localeCompare(b));
  return sortedIds.map((id) => instantiateTool(id, context));
}

export function bindToolsForRole(
  role: SessionKind,
  ids: readonly ToolId[],
  context: ToolContext,
): AgentTool[] {
  for (const id of ids) {
    if (role === "secretary" && !SECRETARY_TOOL_SET.has(id)) {
      throw new Error(`Secretary cannot bind forbidden tool: ${id}`);
    }
    if (role !== "secretary" && SECRETARY_CONTROL_TOOL_SET.has(id)) {
      throw new Error(`Data-plane role (${role}) cannot bind secretary control tool: ${id}`);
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
  return bindToolsForRole("coworker", ids, context);
}
