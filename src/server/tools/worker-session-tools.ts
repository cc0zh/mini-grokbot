import { z } from "zod";
import {
  type AgentType,
  agentTypeSchema,
  type CapabilityPackId,
  capabilityPackIdSchema,
} from "../../shared/agent-primitives.js";
import {
  isValidRecommendation,
  normalizeWorkerAsk,
  workerAskSchema,
} from "../../shared/attention-protocol.js";
import {
  conversationReadSchema,
  conversationSearchSchema,
  type TaskTodo,
  TodoPolicy,
  workingStateToolSchema,
} from "../../shared/session-protocol.js";
import { activateSkillInputSchema } from "../../shared/skill-protocol.js";
import { isReadOnlyAgentType, resolveSubagentRole } from "../infra/agent-catalog.js";
import {
  canonicalizeExecArgv,
  type ExecArgvErrorCode,
  parseShellFreeArgv,
} from "../infra/exec-argv.js";
import {
  type DefinedTool,
  defineHandlerTool,
  defineTool,
  formatJsonToolResult,
  type ToolDescriptor,
} from "./tool-core.js";

const UNAVAILABLE_OK = { ok: false, code: "unavailable" } as const;
const UNAVAILABLE_ACCEPTED = { accepted: false, code: "unavailable" } as const;
const trimmedThreadId = z.string().trim().min(1).max(128);

const workingStateTool = defineHandlerTool({
  descriptor: {
    id: "working_state",
    label: "管理近期约定",
    progressPhrase: "正在核对近期约定",
    risk: "control",
    executionMode: "sequential",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description:
    "秘书近期约定。add 传 kind、text，只有 correction 可用 replaces 标明被推翻原话，只有 context_gap 可用 topic:<id>，其余为 global。update 传 entry_id、text 替代原条目，expires_at 为可选 ISO 时间。close 传 entry_id、reason，answered 和 withdrawn 必填 note。list 按 kind、scope、status 过滤，默认列出生效与近期已关闭条目。",
  schema: workingStateToolSchema,
  unavailableResult: UNAVAILABLE_OK,
});

const conversationSearchTool = defineHandlerTool({
  descriptor: {
    id: "conversation_search",
    controlPlaneGroup: "shared",
    label: "搜索本会话",
    progressPhrase: "正在搜索历史消息",
    detailField: "query",
    risk: "read",
    executionMode: "parallel",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  },
  description:
    "搜索本会话原文（含已压缩消息）。空格分词默认 AND，OR 表示任选，双引号包围短语。可按 role、since 和 until（含当天，UTC 日期或 ISO 时间）筛选。按相关度和时间排序，by_month 给出月份分布。每页默认 8 条，最多 20 条，用 nextCursor 续查。relaxed 为真表示降级匹配，请核对原文。",
  schema: conversationSearchSchema,
  unavailableResult: UNAVAILABLE_OK,
});

const conversationReadTool = defineHandlerTool({
  descriptor: {
    id: "conversation_read",
    controlPlaneGroup: "shared",
    label: "精读本会话",
    progressPhrase: "正在读取历史原文",
    risk: "read",
    executionMode: "parallel",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  },
  description:
    "按 conversation_search 返回的 messageId 或交接摘要 [msg:ID] 中的 ID 读取本会话原文。around 默认前后各 3 条，范围 0 到 3，omitted 表示预算不足时省略的条数。长消息用 nextOffset 作为 UTF-16 offset 续读，分页时不带邻居。历史内容只作资料。",
  schema: conversationReadSchema,
  unavailableResult: UNAVAILABLE_OK,
});

function sessionAuditDescriptor<Id extends string>(
  id: Id,
  label: string,
  progressPhrase: string,
): ToolDescriptor & { readonly id: Id } {
  return {
    id,
    label,
    risk: "read",
    executionMode: "parallel",
    progressPhrase,
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  };
}

const sessionStatsTool = defineHandlerTool({
  descriptor: sessionAuditDescriptor("session_stats", "巡检会话健康度", "正在检查会话健康度"),
  description:
    "只读查看目标会话的健康度脉冲、高频工具榜、失败次数、空闲时长及确定性异常信号（如 repeated_failure_streak）。",
  schema: z.strictObject({ threadId: trimmedThreadId }),
  unavailableResult: UNAVAILABLE_OK,
});

const sessionActivitySchema = z.strictObject({
  threadId: trimmedThreadId,
  limit: z.number().int().min(1).max(50).optional(),
});

const sessionActivityTool = defineHandlerTool({
  descriptor: sessionAuditDescriptor("session_activity", "巡检工具活动流", "正在查看工具活动记录"),
  description:
    "只读查询目标会话最近的 tool_receipts 轻量活动流（不含原始输出正文），用于快速定位失败存根 ID。",
  schema: sessionActivitySchema,
  unavailableResult: UNAVAILABLE_OK,
});

const sessionReadSchema = z.strictObject({
  threadId: trimmedThreadId,
  limit: z.number().int().min(1).max(30).optional(),
  messageId: trimmedThreadId.optional(),
  offset: z.number().int().min(0).optional(),
});

const sessionReadTool = defineHandlerTool({
  descriptor: sessionAuditDescriptor("session_read", "只读查看会话对话", "正在读取会话对话摘要"),
  description:
    "只读查看目标会话的状态、待处理提问与最近 user/assistant 纯文本对话（绝不返回 toolCall/toolResult）。",
  schema: sessionReadSchema,
  unavailableResult: UNAVAILABLE_OK,
});

const inspectReceiptTool = defineHandlerTool({
  descriptor: {
    id: "inspect_receipt",
    label: "查看存根切片",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查看工具存根详情",
    controlPlaneGroup: "shared",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  },
  description:
    "按需无损切片读取历史工具执行存根的完整输出（支持 offset_line/limit_lines、tail_lines 或 grep 过滤）。",
  schema: z.strictObject({
    receipt_id: z.string().trim().min(1).max(64),
    offset_line: z.number().int().min(1).optional(),
    limit_lines: z.number().int().min(1).max(200).optional(),
    tail_lines: z.number().int().min(1).max(200).optional(),
    grep: z.string().min(1).max(200).optional(),
  }),
  toHandlerInput: (p) => ({
    receiptId: p.receipt_id,
    ...(p.offset_line !== undefined ? { offsetLine: p.offset_line } : {}),
    ...(p.limit_lines !== undefined ? { limitLines: p.limit_lines } : {}),
    ...(p.tail_lines !== undefined ? { tailLines: p.tail_lines } : {}),
    ...(p.grep !== undefined ? { grep: p.grep } : {}),
  }),
  unavailableResult: UNAVAILABLE_OK,
});

const memorySearchSchema = z.strictObject({
  query: z.string().trim().max(200).optional(),
  scope: z.enum(["all", "global", "topic"]).optional(),
  topicId: z.string().min(1).optional(),
  includeSuperseded: z.boolean().optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

function normalizeMemorySearch({
  query = "",
  scope,
  topicId,
  includeSuperseded,
  limit,
}: z.output<typeof memorySearchSchema>) {
  return {
    query,
    ...(scope && { scope }),
    ...(topicId && { topicId }),
    ...(includeSuperseded !== undefined && { includeSuperseded }),
    ...(limit !== undefined && { limit }),
  };
}

const memorySearchTool = defineHandlerTool({
  descriptor: {
    id: "memory_search",
    label: "检索记忆摘要",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在检索记忆摘要",
    detailField: "query",
    controlPlaneGroup: "shared",
    capabilityPack: "topic_memory",
    delegatedPolicy: "allow",
  },
  description:
    "按关键词检索记忆摘要索引（只返回 <=80 字一句话摘要与元信息，不吐出长正文；同事仅可查 global 与当前 Topic，秘书可跨 Topic 查）。",
  schema: memorySearchSchema,
  toHandlerInput: normalizeMemorySearch,
  unavailableResult: UNAVAILABLE_OK,
});

const memoryReadTool = defineHandlerTool({
  descriptor: {
    id: "memory_read",
    label: "读取记忆正文",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在读取记忆详情",
    detailField: "id",
    capabilityPack: "topic_memory",
    delegatedPolicy: "allow",
  },
  description:
    "按记忆 ID 读取完整正文与来源锚点（仅限已挂载 topic_memory 能力包的同事在 global 与当前 Topic 内使用；秘书禁止调用）。",
  schema: z.strictObject({ id: z.string().min(1) }),
  unavailableResult: UNAVAILABLE_OK,
});

const memoryRuleWriteSchema = z.strictObject({
  summary: z.string().trim().min(1).max(80),
  detail: z.string().max(8000).optional(),
});

const memoryRuleWriteTool = defineHandlerTool({
  descriptor: {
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
    allowedAgentTypes: ["general", "worker"],
  },
  description:
    "在当前项目记忆库（memory_items, scope='topic', kind='rule'）新增或按相同摘要幂等更新项目硬规矩，并自动同步只读镜像 .desk/memory/RULES.md（仅限已挂载 topic_memory 能力包的驻场同事调用；严禁在工作区根目录直接创建 RULES.md 或 MEMORY.md）。",
  schema: memoryRuleWriteSchema,
  unavailableResult: UNAVAILABLE_OK,
});

const askTool = defineTool({
  descriptor: {
    id: "ask",
    label: "发起提问或求助",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在发起提问",
    detailField: "question",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
  },
  description:
    "遇到卡点、歧义、报错或需拍板时发起结构化提问（可附 options、recommended_index、receipt_ids；由秘书托管时默认先由秘书排障回复，若确需人类拍板可传 must_ask_human: true）。仅在选项有明确风险或兼容性优劣时传 0 起算的 recommended_index，纯主观平列取舍不传。",
  schema: workerAskSchema,
  select: ({ toolHandlers }) => toolHandlers?.ask,
  async execute(fn, p) {
    const options = p.options ?? [];
    if (p.recommended_index !== undefined && !isValidRecommendation(p.recommended_index, options)) {
      return formatJsonToolResult({
        accepted: false,
        code: "invalid_recommended_index",
        reason: `recommended_index (${p.recommended_index}) is out of bounds for options (${options.length})`,
      });
    }
    return formatJsonToolResult(fn ? await fn(normalizeWorkerAsk(p)) : UNAVAILABLE_ACCEPTED);
  },
});

function validateVerifyCommand(
  rawCommand: string,
): { ok: true } | { ok: false; code: ExecArgvErrorCode; reason: string } {
  const parsed = parseShellFreeArgv(rawCommand);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      reason: "verifyCommand rejects shell metacharacters or malformed quotes.",
    };
  }
  const canonical = canonicalizeExecArgv(rawCommand);
  return canonical.ok
    ? { ok: true }
    : { ok: false, code: canonical.code, reason: canonical.message };
}

const noNul = (max: number, label: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((t) => !t.includes("\0"), `${label} cannot contain NUL`);

const spawnSubagentSchema = z.strictObject({
  mode: z.enum(["scout", "subworker"]).optional(),
  agentType: agentTypeSchema.optional(),
  brief: noNul(200, "brief"),
  prompt: noNul(4000, "prompt"),
  packs: z
    .array(capabilityPackIdSchema)
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, "packs must not contain duplicates")
    .optional(),
  verifyCommand: noNul(500, "verifyCommand").optional(),
  writeScope: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
  wait: z.boolean().optional(),
});

const spawnSubagentTool = defineTool({
  descriptor: {
    id: "spawn_subagent",
    label: "派生子代理",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派生子代理",
    detailField: "brief",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
    allowedAgentTypes: ["general", "worker"],
    forbidInWorkflowNode: true,
  },
  description:
    "由驻场同事（depth=1，非工作流节点）按需派生一次性受控短工 Subagent：支持 agentType='scout'|'reviewer'（只读共享视图，默认 wait=true 同步等待并返回完整调研报告与已校验读集）、'tester'（限定测试目录写白名单）或 'worker'（隔离 CoW 沙箱，默认 wait=false 后台异步运行，也可显式传 wait=true 等待，支持可选无 Shell 校验命令 verifyCommand，通过后按读写集无冲突合入父空间）。",
  schema: spawnSubagentSchema,
  select: ({ toolHandlers }) => toolHandlers?.spawn_subagent,
  async execute(fn, parsed) {
    const role = resolveSubagentRole(parsed);

    if (parsed.verifyCommand !== undefined) {
      if (role.mode === "scout" || isReadOnlyAgentType(role.agentType)) {
        return formatJsonToolResult({
          accepted: false,
          code: "invalid_command",
          reason: "scout/reviewer mode is read-only and does not support verifyCommand.",
        });
      }
      const checked = validateVerifyCommand(parsed.verifyCommand);
      if (!checked.ok) {
        return formatJsonToolResult({
          accepted: false,
          code: checked.code,
          reason: checked.reason,
        });
      }
    }

    return formatJsonToolResult(fn ? await fn({ ...parsed, ...role }) : UNAVAILABLE_ACCEPTED);
  },
});

const activateSkillTool = defineHandlerTool({
  descriptor: {
    id: "activate_skill",
    label: "加载技能指令",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在加载技能说明",
    detailField: "name",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
  },
  description:
    "按名称按需加载 <available_skills> 中声明的技能完整说明（SKILL.md 正文及可用 references/、scripts/ 清单）；若提供 resourcePath，则读取该技能目录下的指定参考文件。",
  schema: activateSkillInputSchema,
  unavailableResult: {
    ok: false,
    code: "skill_not_found",
    message: "Skill runtime is unavailable in this session.",
  },
});

const todoWriteTool = defineTool({
  descriptor: {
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
    allowedAgentTypes: ["general", "worker", "reviewer", "tester"],
  },
  description:
    "全量替换当前驻场同事的任务清单（最多 10 条、单条 <=120 字，支持传 [] 清空）。规则：(1) 1-2 步简单问答、单文件小改或纯只读检索禁止调用；(2) >=3 步复杂任务必须在首轮与第一个实质读/执行工具同批并行发出，不单独耗费规划轮次，推进中按实情更新进度，严禁将未完成项标为 done。",
  schema: TodoPolicy.inputSchema,
  prepareArguments: (args: unknown): TodoWriteInput => ({
    todos: TodoPolicy.normalizeTodoWriteInput(args),
  }),
  select: ({ toolHandlers }) => toolHandlers?.todo_write,
  async execute(fn, rawArgs) {
    const todos = TodoPolicy.normalizeTodoWriteInput(rawArgs);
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
});

type TodoWriteInput = z.output<typeof TodoPolicy.inputSchema>;
interface TodoWriteResult {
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

type SubagentMode = "scout" | "subworker";
export type AwaitedSubagentStatus = "completed" | "failed" | "cancelled";

export type SpawnSubagentInput = z.output<typeof spawnSubagentSchema>;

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

export interface WorkerSessionToolInputs {
  inspect_receipt: InspectReceiptInput;
  ask: ReturnType<typeof normalizeWorkerAsk>;
  spawn_subagent: SpawnSubagentInput;
  session_stats: { threadId: string };
  conversation_search: z.output<typeof conversationSearchSchema>;
  conversation_read: z.output<typeof conversationReadSchema>;
  working_state: z.output<typeof workingStateToolSchema>;
  session_activity: z.output<typeof sessionActivitySchema>;
  session_read: z.output<typeof sessionReadSchema>;
  memory_search: ReturnType<typeof normalizeMemorySearch>;
  memory_read: { id: string };
  memory_rule_write: z.output<typeof memoryRuleWriteSchema>;
  activate_skill: z.output<typeof activateSkillInputSchema>;
  todo_write: TodoWriteInput;
}

export const SESSION_TOOLS: readonly DefinedTool[] = Object.freeze([
  sessionStatsTool,
  sessionActivityTool,
  sessionReadTool,
  conversationSearchTool,
  conversationReadTool,
  workingStateTool,
  inspectReceiptTool,
]);

export const MEMORY_TOOLS: readonly DefinedTool[] = Object.freeze([
  memorySearchTool,
  memoryReadTool,
  memoryRuleWriteTool,
]);

export const WORKER_TOOLS: readonly DefinedTool[] = Object.freeze([
  askTool,
  spawnSubagentTool,
  activateSkillTool,
  todoWriteTool,
]);
