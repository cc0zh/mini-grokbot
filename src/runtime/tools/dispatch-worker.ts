import { z } from "zod";
import { agentTypeSchema } from "../../contracts/agent-primitives.js";
import { MAX_MESSAGE_ATTACHMENTS } from "../../contracts/attachment-schemas.js";
import { skillNameListSchema } from "../../contracts/skill-schemas.js";
import { taskLifecycleModeSchema } from "../../contracts/workspace-schemas.js";
import { extractBrief } from "../desk-context.js";
import { defineHandlerTool } from "./define-tool.js";

const dispatchWorkerSchema = z.strictObject({
  topicId: z.string().min(1),
  brief: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).optional(),
  task: z.string().trim().min(1).optional(),
  requiresApproval: z.boolean().optional(),
  workerSessionId: z.string().min(1).optional(),
  agentType: agentTypeSchema.optional(),
  lifecycleMode: taskLifecycleModeSchema.optional(),
  skills: skillNameListSchema.optional(),
  attachments: z.array(z.string()).max(MAX_MESSAGE_ATTACHMENTS).optional(),
});

function resolvePromptAndBrief(parsed: z.output<typeof dispatchWorkerSchema>, strictLen: boolean) {
  const prompt = parsed.prompt ?? parsed.task;
  if (!prompt) throw new Error("dispatch_worker requires non-empty prompt or task");
  if (strictLen && parsed.brief && [...parsed.brief].length > 30) {
    throw new Error("dispatch_worker brief must be at most 30 characters");
  }
  const brief = parsed.brief ? [...parsed.brief].slice(0, 30).join("") : extractBrief(prompt, 30);
  return { prompt, brief };
}

export const dispatchWorkerTool = defineHandlerTool({
  descriptor: {
    id: "dispatch_worker",
    label: "派发驻场同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派发任务",
    detailField: "brief",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    forbidInWorkflowNode: true,
  },
  description:
    "在指定 Topic 下派发或唤醒驻场同事（Coworker，每个主题在编上限 5 名；凡需修改代码/修复漏洞/迁移默认一步派 general，仅纯只读问答派 scout）。需提供 brief（<=30 字一句话人话意图）与 prompt（忠实转达任务目标、消解后的上下文与硬约束；未通过回执看见仓库实证前，不替数据面预写代码级微观实现），及可选 agentType 与 requiresApproval。回调轮次受 retryBudget 硬门控。",
  schema: dispatchWorkerSchema,
  prepareArguments: (args: unknown) => {
    const parsed = dispatchWorkerSchema.parse(args);
    return { ...parsed, ...resolvePromptAndBrief(parsed, true) };
  },
  toHandlerInput: (parsed) => {
    const { prompt, brief } = resolvePromptAndBrief(parsed, false);
    return { ...parsed, brief, prompt, task: prompt };
  },
  unavailableResult: { accepted: false, code: "unavailable" },
});
