import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  type MemoryWriteResult,
  type PageChange,
  type PageWriteResult,
  pageChangeSchema,
  SECRETARY_TOOL_IDS,
  SECRETARY_TOOL_SET,
  type SecretaryToolId,
  type SessionKind,
  scheduleKindSchema,
  type ToolId,
  type WorkerToolId,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import type { ToolRisk } from "../governance/tool-gate.js";
import { extractBrief } from "./desk-context.js";

export interface ToolContext {
  writePage(change: PageChange, target?: { topicId?: string; pageId?: string }): PageWriteResult;
  readPage?(args?: { topicId?: string; pageId?: string }): unknown;
  writeMemory?(content: string): MemoryWriteResult;
  readTopicMemory?(topicId: string, query?: string): unknown;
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

export interface SecretaryToolContext {
  beforeToolExecution?: (toolName: string) => Promise<void>;
  dispatchWorker(input: {
    topicId: string;
    brief: string;
    prompt: string;
    task: string;
    requiresApproval: boolean;
    workerSessionId?: string;
  }): unknown;
  stopWorker(input: { workerSessionId: string }): unknown;
  getWorkerReceipt(input: { workerSessionId: string }): unknown;
  manageSchedule(input: {
    action: "create" | "pause" | "resume" | "delete" | "list";
    topicId?: string;
    scheduleId?: string;
    kind?: "once" | "recurring";
    cronExpr?: string;
    runAt?: string;
    taskPrompt?: string;
  }): unknown;
  listTopics(): unknown;
}

type AnyToolContext = ToolContext & Partial<SecretaryToolContext>;

type ToolDefinition = Omit<AgentTool, "execute"> & {
  risk: ToolRisk;
  progressPhrase: string;
  executionMode?: "sequential" | "parallel";
  prepareArguments?: (args: unknown) => unknown;
  execute(context: AnyToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
};

const pageToolArgs = z.strictObject({
  change: pageChangeSchema,
  topicId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),
});
const readPageToolArgs = z.strictObject({
  topicId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),
});
const memoryToolArgs = z.strictObject({ content: z.string() });
const topicMemoryToolArgs = z.strictObject({
  topicId: z.string().min(1),
  query: z.string().min(1).optional(),
});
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
const dispatchWorkerArgs = z.strictObject({
  topicId: z.string().min(1),
  brief: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).optional(),
  task: z.string().trim().min(1).optional(),
  requiresApproval: z.boolean().optional(),
  workerSessionId: z.string().min(1).optional(),
});
const stopWorkerArgs = z.strictObject({ workerSessionId: z.string().min(1) });
const getWorkerReceiptArgs = z.strictObject({ workerSessionId: z.string().min(1) });
const manageScheduleArgs = z.strictObject({
  action: z.enum(["create", "pause", "resume", "delete", "list"]),
  topicId: z.string().min(1).optional(),
  scheduleId: z.string().min(1).optional(),
  kind: scheduleKindSchema.optional(),
  cronExpr: z.string().min(1).optional(),
  runAt: z.string().min(1).optional(),
  taskPrompt: z.string().min(1).optional(),
});
const listTopicsArgs = z.strictObject({});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function normalizeWritePageArgs(raw: unknown): unknown {
  const decoded = typeof raw === "string" ? safeParseJson(raw) : raw;
  if (!isPlainRecord(decoded)) return decoded;

  const rec: Record<string, unknown> = { ...decoded };
  if (rec.topicId === undefined && typeof rec.topic_id === "string") {
    rec.topicId = rec.topic_id;
  }
  delete rec.topic_id;
  if (rec.pageId === undefined && typeof rec.page_id === "string") {
    rec.pageId = rec.page_id;
  }
  delete rec.page_id;

  if (typeof rec.change === "string") {
    const parsedChange = safeParseJson(rec.change);
    if (isPlainRecord(parsedChange)) {
      rec.change = parsedChange;
    }
  }

  if (rec.change === undefined && typeof rec.operation === "string") {
    const flatKeys = [
      "operation",
      "blocks",
      "expectedVersion",
      "expected_version",
      "blockId",
      "block_id",
      "afterBlockId",
      "after_block_id",
      "text",
    ] as const;
    const builtChange: Record<string, unknown> = {};
    for (const key of flatKeys) {
      if (rec[key] !== undefined) {
        builtChange[key] = rec[key];
        delete rec[key];
      }
    }
    rec.change = builtChange;
  }

  if (isPlainRecord(rec.change)) {
    const change: Record<string, unknown> = { ...rec.change };
    if (change.expectedVersion === undefined && change.expected_version !== undefined) {
      change.expectedVersion = change.expected_version;
    }
    delete change.expected_version;
    if (change.blockId === undefined && typeof change.block_id === "string") {
      change.blockId = change.block_id;
    }
    delete change.block_id;
    if (change.afterBlockId === undefined && change.after_block_id !== undefined) {
      change.afterBlockId = change.after_block_id;
    }
    delete change.after_block_id;

    if (typeof change.blocks === "string" && change.blocks.trim().length > 0) {
      change.blocks = [change.blocks];
    } else if (Array.isArray(change.blocks)) {
      change.blocks = change.blocks.map((item) =>
        isPlainRecord(item) && typeof item.text === "string" ? item.text : item,
      );
    }

    if (typeof change.expectedVersion === "string" && /^\d+$/.test(change.expectedVersion.trim())) {
      change.expectedVersion = Number.parseInt(change.expectedVersion.trim(), 10);
    }
    rec.change = change;
  }

  return rec;
}

function normalizeRequestUserDecisionArgs(raw: unknown): unknown {
  const decoded = typeof raw === "string" ? safeParseJson(raw) : raw;
  if (!isPlainRecord(decoded)) return decoded;

  const out: Record<string, unknown> = {};
  const qCandidate =
    typeof decoded.question === "string"
      ? decoded.question
      : typeof decoded.needs_user_input === "string"
        ? decoded.needs_user_input
        : typeof decoded.prompt === "string"
          ? decoded.prompt
          : undefined;
  if (qCandidate !== undefined) {
    out.question = qCandidate.trim().slice(0, 300);
  }
  if (typeof decoded.options === "string" && decoded.options.trim().length > 0) {
    out.options = decoded.options
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 4)
      .map((item) => item.slice(0, 120));
  } else if (Array.isArray(decoded.options)) {
    out.options = decoded.options
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 4)
      .map((item) => item.trim().slice(0, 120));
  }
  if (typeof decoded.summary === "string" && decoded.summary.trim().length > 0) {
    out.summary = decoded.summary.trim().slice(0, 300);
  }
  return out;
}

const TOOL_REGISTRY = Object.freeze({
  dispatch_worker: Object.freeze({
    name: "dispatch_worker",
    label: "派发 Worker",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派发任务",
    description:
      "在指定 Topic 下派发或唤醒独立 Worker 执行任务。需同时提供 brief（<=30 字一句话人话意图，用于前端单行展示）、prompt（自包含完整执行指令，兼容旧 task）以及可选 requiresApproval（默认 false 直派，仅高风险或明确要求确认时传 true）。",
    parameters: z.toJSONSchema(dispatchWorkerArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      const parsed = dispatchWorkerArgs.parse(args);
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
        requiresApproval: parsed.requiresApproval ?? false,
      };
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("dispatch_worker");
      const parsed = dispatchWorkerArgs.parse(args);
      const effectivePrompt = parsed.prompt ?? parsed.task;
      if (!effectivePrompt) {
        throw new Error("dispatch_worker requires non-empty prompt or task");
      }
      const effectiveBrief = parsed.brief
        ? [...parsed.brief].slice(0, 30).join("")
        : extractBrief(effectivePrompt, 30);
      const requiresApproval = parsed.requiresApproval ?? false;
      const result = context.dispatchWorker
        ? context.dispatchWorker({
            topicId: parsed.topicId,
            brief: effectiveBrief,
            prompt: effectivePrompt,
            task: effectivePrompt,
            requiresApproval,
            ...(parsed.workerSessionId ? { workerSessionId: parsed.workerSessionId } : {}),
          })
        : { accepted: false, code: "unavailable" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { accepted?: boolean }).accepted === false,
      };
    },
  } satisfies ToolDefinition),
  stop_worker: Object.freeze({
    name: "stop_worker",
    label: "叫停 Worker",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在叫停任务",
    description: "暂停指定的 Topic Worker 会话（若用户已接管则退避）。",
    parameters: z.toJSONSchema(stopWorkerArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return stopWorkerArgs.parse(args);
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("stop_worker");
      const parsed = stopWorkerArgs.parse(args);
      const result = context.stopWorker
        ? context.stopWorker(parsed)
        : { accepted: false, code: "unavailable" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { accepted?: boolean }).accepted === false,
      };
    },
  } satisfies ToolDefinition),
  get_worker_receipt: Object.freeze({
    name: "get_worker_receipt",
    label: "读取 Worker 回执",
    risk: "read",
    progressPhrase: "正在读取结构化回执",
    description: "仅读取 Worker 结构化回执摘要，不接触原始工具输出。",
    parameters: z.toJSONSchema(getWorkerReceiptArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return getWorkerReceiptArgs.parse(args);
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("get_worker_receipt");
      const parsed = getWorkerReceiptArgs.parse(args);
      const result = context.getWorkerReceipt ? context.getWorkerReceipt(parsed) : null;
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: result === null,
      };
    },
  } satisfies ToolDefinition),
  manage_schedule: Object.freeze({
    name: "manage_schedule",
    label: "管理定时",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在更新定时任务",
    description: "创建、暂停、恢复、删除或列出 Topic 轻量定时任务。",
    parameters: z.toJSONSchema(manageScheduleArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return manageScheduleArgs.parse(args);
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("manage_schedule");
      const parsed = manageScheduleArgs.parse(args);
      const payload: Parameters<SecretaryToolContext["manageSchedule"]>[0] = {
        action: parsed.action,
        ...(parsed.topicId ? { topicId: parsed.topicId } : {}),
        ...(parsed.scheduleId ? { scheduleId: parsed.scheduleId } : {}),
        ...(parsed.kind ? { kind: parsed.kind } : {}),
        ...(parsed.cronExpr ? { cronExpr: parsed.cronExpr } : {}),
        ...(parsed.runAt ? { runAt: parsed.runAt } : {}),
        ...(parsed.taskPrompt ? { taskPrompt: parsed.taskPrompt } : {}),
      };
      const result = context.manageSchedule
        ? context.manageSchedule(payload)
        : { ok: false, code: "unavailable" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean }).ok === false,
      };
    },
  } satisfies ToolDefinition),
  list_topics: Object.freeze({
    name: "list_topics",
    label: "列出主题",
    risk: "read",
    progressPhrase: "正在查询主题列表",
    description: "列出全部长期主题及各自 Worker 状态概览。",
    parameters: z.toJSONSchema(listTopicsArgs, { io: "input" }),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("list_topics");
      listTopicsArgs.parse(args);
      const result = context.listTopics ? context.listTopics() : [];
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: false,
      };
    },
  } satisfies ToolDefinition),
  write_page: Object.freeze({
    name: "write_page",
    label: "写入文档",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在更新 Page",
    description:
      "提交一个待保存的 Page 变更（create / replace_block / insert_block / delete_block）。修订、增删区块时使用当前版本和目标区块 ID。",
    parameters: z.toJSONSchema(pageToolArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return pageToolArgs.parse(normalizeWritePageArgs(args));
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("write_page");
      const { change, topicId, pageId } = pageToolArgs.parse(normalizeWritePageArgs(args));
      const target =
        topicId || pageId
          ? { ...(topicId ? { topicId } : {}), ...(pageId ? { pageId } : {}) }
          : undefined;
      const result = context.writePage(change, target);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
  read_page: Object.freeze({
    name: "read_page",
    label: "读取文档",
    risk: "read",
    progressPhrase: "正在读取 Page",
    description: "读取当前主题下的活 Page 正文区块。",
    parameters: z.toJSONSchema(readPageToolArgs, { io: "input" }),
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("read_page");
      const { topicId, pageId } = readPageToolArgs.parse(args);
      const target =
        topicId || pageId
          ? { ...(topicId ? { topicId } : {}), ...(pageId ? { pageId } : {}) }
          : undefined;
      const result = context.readPage ? context.readPage(target) : null;
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean } | null)?.ok === false,
      };
    },
  } satisfies ToolDefinition),
  write_memory: Object.freeze({
    name: "write_memory",
    label: "写入私有记忆",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在更新私有记忆",
    description:
      "完整覆写当前 Bot 的持久化私有记忆（上限 4KB UTF-8），用于跨线程保留长期偏好与关键背景。",
    parameters: z.toJSONSchema(memoryToolArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return memoryToolArgs.parse(args);
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("write_memory");
      const { content } = memoryToolArgs.parse(args);
      const result: MemoryWriteResult = context.writeMemory
        ? context.writeMemory(content)
        : { accepted: false, code: "inactive_run" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
  read_topic_memory: Object.freeze({
    name: "read_topic_memory",
    label: "读取主题记忆",
    risk: "read",
    progressPhrase: "正在读取主题背景资料",
    description: "读取当前所属主题的隔离背景资料与长期记忆文档。",
    parameters: z.toJSONSchema(topicMemoryToolArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return topicMemoryToolArgs.parse(args);
    },
    async execute(context: AnyToolContext, args: unknown) {
      await context.beforeToolExecution?.("read_topic_memory");
      const { topicId, query } = topicMemoryToolArgs.parse(args);
      const result = context.readTopicMemory
        ? context.readTopicMemory(topicId, query)
        : { ok: false, code: "unavailable" };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: (result as { ok?: boolean }).ok === false,
      };
    },
  } satisfies ToolDefinition),
  web_search: Object.freeze({
    name: "web_search",
    label: "联网搜索",
    risk: "read",
    progressPhrase: "正在联网搜索",
    description: "V1 主题联网搜索（仅限已挂载 web_search_fetch 能力包的 Worker 使用）。",
    parameters: z.toJSONSchema(webSearchToolArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return webSearchToolArgs.parse(args);
    },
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
    prepareArguments(args: unknown) {
      return webFetchToolArgs.parse(args);
    },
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
      "当任务遇到明显歧义、互斥方案或需要用户拍板后才能写入活 Page 时，结构化上报卡点问题与 2–3 个可选方案，挂起任务等待用户拍板。",
    parameters: z.toJSONSchema(requestUserDecisionArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return requestUserDecisionArgs.parse(normalizeRequestUserDecisionArgs(args));
    },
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
  escalate_to_secretary: Object.freeze({
    name: "escalate_to_secretary",
    label: "上浮至秘书协同",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在上浮至秘书协同",
    description:
      "当遇到需要跨主题引用、跨主题对齐或超出本主题权限边界的诉求时，将其结构化上浮给全局秘书协调，绝不越权访问其他主题。",
    parameters: z.toJSONSchema(escalateToSecretaryArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return escalateToSecretaryArgs.parse(args);
    },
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
  return TOOL_REGISTRY[toolName as ToolId]?.progressPhrase ?? "正在使用工具";
}

export function toolRisk(toolName: string): ToolRisk {
  return TOOL_REGISTRY[toolName as ToolId]?.risk ?? "write";
}

function instantiateTool(id: ToolId, context: AnyToolContext): AgentTool {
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

const noopWorkerContext: ToolContext = {
  writePage: () => ({ accepted: false, code: "inactive_run" }),
};

export function bindSecretaryTools(context: SecretaryToolContext): AgentTool[] {
  const fullContext: AnyToolContext = { ...noopWorkerContext, ...context };
  return SECRETARY_TOOL_IDS.map((id: SecretaryToolId) => instantiateTool(id, fullContext));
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
    if (role === "worker" && SECRETARY_TOOL_SET.has(id)) {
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

export function bindTools(ids: readonly WorkerToolId[], context: ToolContext): AgentTool[] {
  return bindToolsForRole("worker", ids, context);
}
