import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const getWorkerReceiptTool = defineHandlerTool({
  descriptor: {
    id: "get_worker_receipt",
    label: "读取同事回执",
    risk: "read",
    progressPhrase: "正在读取结构化回执",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description: "仅读取驻场同事结构化回执摘要，不接触原始工具输出。",
  schema: z.strictObject({ workerSessionId: z.string().min(1) }),
  unavailableResult: null,
});
