import { z } from "zod";
import { scheduleKindSchema } from "../../shared/schedule-protocol.js";
import { workflowPresetIdSchema } from "../../shared/workflow-protocol.js";
import { defineHandlerTool } from "./define-tool.js";

export const manageScheduleTool = defineHandlerTool({
  descriptor: {
    id: "manage_schedule",
    label: "管理定时",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在更新定时任务",
    controlPlaneGroup: "control",
    delegatedPolicy: "list_action_only",
    forbidInWorkflowNode: true,
  },
  description:
    "创建、暂停、恢复、删除或列出 Topic 定时任务（支持到期唤醒秘书或按 workflowPresetId 直接无头拉起工作流）。",
  schema: z.strictObject({
    action: z.enum(["create", "pause", "resume", "delete", "list"]),
    topicId: z.string().min(1).optional(),
    scheduleId: z.string().min(1).optional(),
    kind: scheduleKindSchema.optional(),
    cronExpr: z.string().min(1).optional(),
    runAt: z.string().min(1).optional(),
    taskPrompt: z.string().min(1).optional(),
    workflowPresetId: workflowPresetIdSchema.optional(),
    workflowArgs: z.record(z.string(), z.unknown()).optional(),
  }),
  unavailableResult: { ok: false, code: "unavailable" },
});
