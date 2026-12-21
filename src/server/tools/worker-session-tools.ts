import { z } from "zod";
import { agentTypeSchema, capabilityPackIdSchema } from "../../shared/agent-primitives.js";
import {
  conversationReadSchema,
  conversationSearchSchema,
  TodoPolicy,
  workingStateToolSchema,
} from "../../shared/session-protocol.js";
import { activateSkillInputSchema } from "../../shared/skill-protocol.js";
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
  type SpawnSubagentInput,
  type SpawnSubagentResult,
  type TodoWriteInput,
  type TodoWriteResult,
  type ToolDescriptor,
} from "./tool-core.js";

const UNAVAILABLE_OK = { ok: false, code: "unavailable" } as const;
const UNAVAILABLE_ACCEPTED = { accepted: false, code: "unavailable" } as const;
const trimmedThreadId = z.string().trim().min(1).max(128);

const workingStateTool = defineTool({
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
  select: ({ workingState }) => workingState,
  execute: (state, input) => formatJsonToolResult(state?.execute(input) ?? UNAVAILABLE_OK),
});

const conversationSearchTool = defineTool({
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
  select: ({ transcript }) => transcript,
  execute: (transcript, input) => formatJsonToolResult(transcript?.search(input) ?? UNAVAILABLE_OK),
});

const conversationReadTool = defineTool({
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
  select: ({ transcript }) => transcript,
  execute: (transcript, input) => formatJsonToolResult(transcript?.read(input) ?? UNAVAILABLE_OK),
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

const sessionActivityTool = defineHandlerTool({
  descriptor: sessionAuditDescriptor("session_activity", "巡检工具活动流", "正在查看工具活动记录"),
  description:
    "只读查询目标会话最近的 tool_receipts 轻量活动流（不含原始输出正文），用于快速定位失败存根 ID。",
  schema: z.strictObject({
    threadId: trimmedThreadId,
    limit: z.number().int().min(1).max(50).optional(),
  }),
  unavailableResult: UNAVAILABLE_OK,
});

const sessionReadTool = defineHandlerTool({
  descriptor: sessionAuditDescriptor("session_read", "只读查看会话对话", "正在读取会话对话摘要"),
  description:
    "只读查看目标会话的状态、待处理提问与最近 user/assistant 纯文本对话（绝不返回 toolCall/toolResult）。",
  schema: z.strictObject({
    threadId: trimmedThreadId,
    limit: z.number().int().min(1).max(30).optional(),
    messageId: trimmedThreadId.optional(),
    offset: z.number().int().min(0).optional(),
  }),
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
  schema: z.strictObject({
    query: z.string().trim().max(200).optional(),
    scope: z.enum(["all", "global", "topic"]).optional(),
    topicId: z.string().min(1).optional(),
    includeSuperseded: z.boolean().optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  toHandlerInput: (parsed) => ({
    query: parsed.query ?? "",
    ...(parsed.scope ? { scope: parsed.scope } : {}),
    ...(parsed.topicId ? { topicId: parsed.topicId } : {}),
    ...(parsed.includeSuperseded !== undefined
      ? { includeSuperseded: parsed.includeSuperseded }
      : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
  }),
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
  schema: z.strictObject({
    summary: z.string().trim().min(1).max(80),
    detail: z.string().max(8000).optional(),
  }),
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
  schema: z.strictObject({
    question: z.string().trim().min(1).max(1200),
    options: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
    recommended_index: z.number().int().min(0).optional(),
    receipt_ids: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
    must_ask_human: z.boolean().optional(),
  }),
  select: ({ toolHandlers }) => toolHandlers?.ask,
  async execute(fn, p) {
    const optionsCount = p.options?.length ?? 0;
    if (
      p.recommended_index !== undefined &&
      (p.recommended_index < 0 || p.recommended_index >= optionsCount)
    ) {
      return formatJsonToolResult({
        accepted: false,
        code: "invalid_recommended_index",
        reason: `recommended_index (${p.recommended_index}) is out of bounds for options (${optionsCount})`,
      });
    }
    const result = fn
      ? await fn({
          question: p.question,
          ...(p.options ? { options: p.options } : {}),
          ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
          ...(p.receipt_ids ? { receiptIds: p.receipt_ids } : {}),
          ...(p.must_ask_human !== undefined ? { mustAskHuman: p.must_ask_human } : {}),
        })
      : UNAVAILABLE_ACCEPTED;
    return formatJsonToolResult(result);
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
  schema: z.strictObject({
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
  }),
  select: ({ toolHandlers }) => toolHandlers?.spawn_subagent,
  async execute(fn, parsed) {
    const rawAgentType = parsed.agentType ?? (parsed.mode === "subworker" ? "worker" : "scout");
    const isReadOnlyRole = rawAgentType === "scout" || rawAgentType === "reviewer";
    const resolvedAgentType = rawAgentType === "general" ? "worker" : rawAgentType;
    const resolvedMode = parsed.mode ?? (isReadOnlyRole ? "scout" : "subworker");
    const resolvedWait = parsed.wait ?? isReadOnlyRole;

    if (parsed.verifyCommand !== undefined) {
      if (resolvedMode === "scout" || isReadOnlyRole) {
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

    const input: SpawnSubagentInput = {
      mode: resolvedMode,
      agentType: resolvedAgentType,
      brief: parsed.brief,
      prompt: parsed.prompt,
      ...(parsed.packs !== undefined ? { packs: parsed.packs } : {}),
      ...(parsed.verifyCommand !== undefined ? { verifyCommand: parsed.verifyCommand } : {}),
      ...(parsed.writeScope !== undefined ? { writeScope: parsed.writeScope } : {}),
      wait: resolvedWait,
    };
    return formatJsonToolResult(
      fn ? ((await fn(input)) as SpawnSubagentResult) : UNAVAILABLE_ACCEPTED,
    );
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
