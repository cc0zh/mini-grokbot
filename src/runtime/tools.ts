import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  type BotId,
  botIdSchema,
  type HandoffResult,
  handoffNoteSchema,
  type MemoryWriteResult,
  type PageChange,
  type PageWriteResult,
  pageChangeSchema,
} from "../contracts.js";
import type { ToolRisk } from "./tool-gate.js";

export interface ToolContext {
  writePage(change: PageChange): PageWriteResult;
  writeMemory?(content: string): MemoryWriteResult;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  handoffToBot(botId: BotId, handoffNote?: string): HandoffResult;
}

type ToolDefinition = Omit<AgentTool, "execute"> & {
  risk: ToolRisk;
  progressPhrase: string;
  prepareArguments?: (args: unknown) => unknown;
  execute(context: ToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
};

const pageToolArgs = z.strictObject({ change: pageChangeSchema });
const memoryToolArgs = z.strictObject({ content: z.string() });
const handoffToolArgs = z.strictObject({
  botId: botIdSchema,
  handoffNote: handoffNoteSchema.optional(),
});

const TOOL_REGISTRY = Object.freeze({
  write_page: Object.freeze({
    name: "write_page",
    label: "写入文档",
    risk: "write",
    progressPhrase: "正在更新 Page",
    description:
      "提交一个待保存的 Page 变更（create / replace_block / insert_block / delete_block）。修订、增删区块时使用当前版本和目标区块 ID。",
    parameters: z.toJSONSchema(pageToolArgs, { io: "input" }),
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("write_page");
      const { change } = pageToolArgs.parse(args);
      const result = context.writePage(change);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
  write_memory: Object.freeze({
    name: "write_memory",
    label: "写入私有记忆",
    risk: "write",
    progressPhrase: "正在更新私有记忆",
    description:
      "完整覆写当前 Bot 的持久化私有记忆（上限 4KB UTF-8），用于跨线程保留长期偏好与关键背景。",
    parameters: z.toJSONSchema(memoryToolArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return memoryToolArgs.parse(args);
    },
    async execute(context: ToolContext, args: unknown) {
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
  handoff_to_bot: Object.freeze({
    name: "handoff_to_bot",
    label: "交棒给 Bot",
    risk: "handoff",
    progressPhrase: "正在交棒",
    description:
      "将真正需要另一位同群成员接手的下一阶段工作交棒给对方，建议在 handoffNote 中写明具体任务与约束。若当前阶段已完成、只是汇报结果或需等待用户答复，请直接回复用户结束本轮，不要交棒回上一位成员。交棒成功后不再调用工具，只需输出简短交接说明。",
    parameters: z.toJSONSchema(handoffToolArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return handoffToolArgs.parse(args);
    },
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("handoff_to_bot");
      const { botId, handoffNote } = handoffToolArgs.parse(args);
      const result = context.handoffToBot(botId, handoffNote);
      return {
        content: [
          {
            type: "text",
            text:
              !result.accepted && result.code === "hop_limit_reached"
                ? `${JSON.stringify(result)}。已到接力跳数上限，请直接完成最终答复，不再交棒。`
                : !result.accepted && result.code === "bot_turn_limit_reached"
                  ? `${JSON.stringify(result)}。该成员在本条接力链的发言次数已达上限，不再交给该成员；如无其他合适成员接手，请直接向用户完成最终答复。`
                  : JSON.stringify(result),
          },
        ],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
});

export type ToolId = keyof typeof TOOL_REGISTRY;

export function toolProgressPhrase(toolName: string): string {
  return TOOL_REGISTRY[toolName as ToolId]?.progressPhrase ?? "正在使用工具";
}

export function toolRisk(toolName: string): ToolRisk {
  return TOOL_REGISTRY[toolName as ToolId]?.risk ?? "write";
}

export function bindTools(ids: readonly ToolId[], context: ToolContext): AgentTool[] {
  return ids.map((id) => {
    const entry: ToolDefinition = TOOL_REGISTRY[id];
    const { execute, progressPhrase: _, risk: _risk, prepareArguments, ...declaration } = entry;
    return {
      ...declaration,
      parameters: structuredClone(declaration.parameters),
      ...(prepareArguments ? { prepareArguments } : {}),
      execute: (_id, args) => execute(context, args),
    };
  });
}
