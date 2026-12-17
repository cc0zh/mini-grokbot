import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const sessionStatsTool = defineHandlerTool({
  descriptor: {
    id: "session_stats",
    label: "巡检会话健康度",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在检查会话健康度",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description:
    "只读查看目标会话的健康度脉冲、高频工具榜、失败次数、空闲时长及确定性异常信号（如 repeated_failure_streak）。",
  schema: z.strictObject({ threadId: z.string().trim().min(1).max(128) }),
  unavailableResult: { ok: false, code: "unavailable" },
});
