import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const dismissCoworkerTool = defineHandlerTool({
  descriptor: {
    id: "dismiss_coworker",
    label: "解雇归档同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在解雇归档驻场同事",
    detailField: "workerSessionId",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  },
  description:
    "解雇并归档指定的 Topic 驻场同事（如运行中先安全叫停），释放该主题的驻场在编名额（5 个上限）。",
  schema: z.strictObject({ workerSessionId: z.string().min(1) }),
});
