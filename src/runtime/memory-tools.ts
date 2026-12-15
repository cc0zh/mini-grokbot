import { z } from "zod";
import type { ToolHandlerMap } from "../contracts/index.js";

export const memorySearchArgs = z.strictObject({
  query: z.string().trim().max(200).optional(),
  scope: z.enum(["all", "global", "topic"]).optional(),
  topicId: z.string().min(1).optional(),
  includeSuperseded: z.boolean().optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

export const memoryReadArgs = z.strictObject({
  id: z.string().min(1),
});

export const memoryRuleWriteArgs = z.strictObject({
  summary: z.string().trim().min(1).max(80),
  detail: z.string().max(8000).optional(),
});

export const MEMORY_TOOL_SCHEMAS = {
  memorySearch: z.toJSONSchema(memorySearchArgs, { io: "input" }),
  memoryRead: z.toJSONSchema(memoryReadArgs, { io: "input" }),
  memoryRuleWrite: z.toJSONSchema(memoryRuleWriteArgs, { io: "input" }),
};

export interface MemoryToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  memorySearch?(input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): unknown;
  memoryRead?(input: { id: string }): unknown;
  memoryRuleWrite?(input: { summary: string; detail?: string | undefined }): unknown;
}

export async function runMemorySearchTool(context: MemoryToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("memory_search");
  const parsed = memorySearchArgs.parse(args);
  const fn = context.toolHandlers?.memory_search ?? context.memorySearch;
  const result = fn
    ? await fn({
        query: parsed.query ?? "",
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.topicId ? { topicId: parsed.topicId } : {}),
        ...(parsed.includeSuperseded !== undefined
          ? { includeSuperseded: parsed.includeSuperseded }
          : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runMemoryReadTool(context: MemoryToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("memory_read");
  const { id } = memoryReadArgs.parse(args);
  const fn = context.toolHandlers?.memory_read ?? context.memoryRead;
  const result = fn ? await fn({ id }) : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runMemoryRuleWriteTool(context: MemoryToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("memory_rule_write");
  const parsed = memoryRuleWriteArgs.parse(args);
  const fn = context.toolHandlers?.memory_rule_write ?? context.memoryRuleWrite;
  const result = fn
    ? await fn({
        summary: parsed.summary,
        ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
      })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}
