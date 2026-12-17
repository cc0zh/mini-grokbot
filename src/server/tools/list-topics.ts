import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const listTopicsTool = defineHandlerTool({
  descriptor: {
    id: "list_topics",
    label: "列出主题",
    risk: "read",
    progressPhrase: "正在查询主题列表",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description: "列出全部长期主题及各自驻场同事状态概览。",
  schema: z.strictObject({}),
  omitPrepareArguments: true,
  unavailableResult: [],
});
