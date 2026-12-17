import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const memoryReadTool = defineHandlerTool({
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
  unavailableResult: { ok: false, code: "unavailable" },
});
