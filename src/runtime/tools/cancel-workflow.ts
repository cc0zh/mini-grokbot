import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const cancelWorkflowTool = defineHandlerTool({
  descriptor: {
    id: "cancel_workflow",
    label: "终止事务工作流",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在终止事务工作流",
    detailField: "workflowRunId",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  },
  description:
    "一键级联终止指定运行中或挂起的工作流作业（workflowRunId），立即中止所有在跑工序节点并清理未晋升的临时沙箱。",
  schema: z.strictObject({ workflowRunId: z.string().trim().min(1).max(128) }),
});
