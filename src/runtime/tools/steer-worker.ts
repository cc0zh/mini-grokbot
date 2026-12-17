import { z } from "zod";
import { MAX_MESSAGE_ATTACHMENTS } from "../../contracts/attachment-schemas.js";
import { defineHandlerTool } from "./define-tool.js";

export const steerWorkerTool = defineHandlerTool({
  descriptor: {
    id: "steer_worker",
    label: "中场纠偏同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在向运行中任务注入新指令",
    detailField: "instruction",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    forbidInWorkflowNode: true,
  },
  description:
    "向正在运行中的 Topic 驻场同事注入中场补充要求或目标修订（steer），无需叫停重派即可让其立即采纳并调整后续执行。",
  schema: z.strictObject({
    workerSessionId: z.string().trim().min(1),
    instruction: z.string().trim().min(1).max(2000),
    attachments: z.array(z.string()).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  }),
  unavailableResult: { accepted: false, code: "unavailable" },
});
