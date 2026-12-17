import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const sessionReadTool = defineHandlerTool({
  descriptor: {
    id: "session_read",
    label: "只读查看会话对话",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在读取会话对话摘要",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description:
    "只读查看目标会话的状态、待处理提问与最近 user/assistant 纯文本对话（绝不返回 toolCall/toolResult）。",
  schema: z.strictObject({
    threadId: z.string().trim().min(1).max(128),
    limit: z.number().int().min(1).max(30).optional(),
    messageId: z.string().trim().min(1).max(128).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  unavailableResult: { ok: false, code: "unavailable" },
});
