import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const sessionActivityTool = defineHandlerTool({
  descriptor: {
    id: "session_activity",
    label: "巡检工具活动流",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查看工具活动记录",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description:
    "只读查询目标会话最近的 tool_receipts 轻量活动流（不含原始输出正文），用于快速定位失败存根 ID。",
  schema: z.strictObject({
    threadId: z.string().trim().min(1).max(128),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  unavailableResult: { ok: false, code: "unavailable" },
});
