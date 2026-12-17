import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const resumeWorkflowTool = defineHandlerTool({
  descriptor: {
    id: "resume_workflow",
    label: "续跑失败工作流",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在从失败节点续跑工作流",
    detailField: "workflowRunId",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  },
  description: "从失败态（failed）工作流的已通过节点快照处断点续跑未完成的失败工序。",
  schema: z.strictObject({ workflowRunId: z.string().trim().min(1).max(128) }),
});
