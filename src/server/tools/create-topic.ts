import { z } from "zod";
import { defineHandlerTool } from "./define-tool.js";

export const createTopicTool = defineHandlerTool({
  descriptor: {
    id: "create_topic",
    label: "创建新项目",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在创建新项目",
    detailField: "title",
    controlPlaneGroup: "control",
    delegatedPolicy: "forbid",
    forbidInWorkflowNode: true,
  },
  description:
    "当 <desk-situation> 或 list_topics 中不存在匹配主题（Topic）时，立即创建新项目并自动分配本地工作目录，随后可直接用返回的 topic.id 调用 dispatch_worker 派发任务。",
  schema: z.strictObject({
    title: z.string().trim().min(1).max(80),
    workspacePath: z.string().trim().min(1).max(400).optional(),
    autoDispatch: z.boolean().optional(),
  }),
  unavailableResult: { ok: false, code: "unavailable" },
});
