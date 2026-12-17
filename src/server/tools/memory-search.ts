import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const memorySearchTool = defineHandlerTool({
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
  unavailableResult: { ok: false, code: "unavailable" },
});
