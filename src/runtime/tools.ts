import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import { type PageChange, type PageWriteResult, pageChangeSchema } from "../contracts.js";

export interface ToolContext {
  writePage(change: PageChange): PageWriteResult;
}

type ToolDefinition = Omit<AgentTool, "execute"> & {
  execute(context: ToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
};

const pageToolArgs = z.strictObject({ change: pageChangeSchema });

const TOOL_REGISTRY = Object.freeze({
  write_page: Object.freeze({
    name: "write_page",
    label: "写入简报",
    description: "提交一个待保存的 Page 变更。修订时使用当前版本和目标区块 ID。",
    parameters: z.toJSONSchema(pageToolArgs, { io: "input" }),
    async execute(context: ToolContext, args: unknown) {
      const { change } = pageToolArgs.parse(args);
      const result = context.writePage(change);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies ToolDefinition),
});

export type ToolId = keyof typeof TOOL_REGISTRY;

export function bindTools(ids: readonly ToolId[], context: ToolContext): AgentTool[] {
  return ids.map((id) => {
    const { execute, ...declaration } = TOOL_REGISTRY[id];
    return {
      ...declaration,
      parameters: structuredClone(declaration.parameters),
      execute: (_id, args) => execute(context, args),
    };
  });
}
