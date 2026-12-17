import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const memoryRuleWriteTool = defineHandlerTool({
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
  unavailableResult: { ok: false, code: "unavailable" },
});
