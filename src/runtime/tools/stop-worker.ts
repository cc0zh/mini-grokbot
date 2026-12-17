import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const stopWorkerTool = defineHandlerTool({
  descriptor: {
    id: "stop_worker",
    label: "叫停同事",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在叫停任务",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  },
  description: "叫停指定运行中或停滞（stalled）的 Topic 驻场同事会话。",
  schema: z.strictObject({ workerSessionId: z.string().min(1) }),
  unavailableResult: { accepted: false, code: "unavailable" },
});
