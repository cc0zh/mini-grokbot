import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const replyWorkerAskTool = defineHandlerTool({
  descriptor: {
    id: "reply_worker_ask",
    label: "回复或升级提问",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在处理执行助手提问",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    forbidInWorkflowNode: true,
  },
  description:
    "针对同事通过 ask 发起的提问：选择 action='answer' 直接回复并解封继续执行，或选择 action='escalate_to_human' 升级为人类待办审批（升级时可传 recommended_index：0..N-1 覆写推荐项、-1 显式清空为无推荐、省略则继承同事推荐；仅在选项有明确风险或兼容性优劣时推荐，纯主观平列取舍不传或传 -1）。",
  schema: z.strictObject({
    workerSessionId: z.string().trim().min(1).max(128),
    askId: z.string().trim().min(1).max(128).optional(),
    action: z.enum(["answer", "escalate_to_human"]),
    answer: z.string().trim().min(1).max(2000).optional(),
    escalationNote: z.string().trim().min(1).max(1200).optional(),
    recommended_index: z.number().int().min(-1).optional(),
  }),
  toHandlerInput: (p) => ({
    workerSessionId: p.workerSessionId,
    ...(p.askId !== undefined ? { askId: p.askId } : {}),
    action: p.action,
    ...(p.answer !== undefined ? { answer: p.answer } : {}),
    ...(p.escalationNote !== undefined ? { escalationNote: p.escalationNote } : {}),
    ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
  }),
});
