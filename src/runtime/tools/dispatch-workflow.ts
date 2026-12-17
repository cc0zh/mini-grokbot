import { z } from "zod";
import { skillNameListSchema } from "../../contracts/skill-schemas.js";
import {
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  workflowBlueprintSchema,
  workflowPresetIdSchema,
} from "../../contracts/workflow-schemas.js";
import { defineHandlerTool } from "./define-tool.js";

const dispatchWorkflowSchema = z.strictObject({
  topicId: z.string().trim().min(1).optional(),
  baseSnapshotId: z.string().trim().min(1).max(128).optional(),
  presetId: workflowPresetIdSchema.optional(),
  blueprint: workflowBlueprintSchema.optional(),
  title: z.string().trim().min(1).max(80).optional(),
  prompt: z.string().trim().min(1).optional(),
  verifyCommand: z.string().trim().min(1).max(500).optional(),
  branches: z.array(z.string().trim().min(1).max(80)).min(2).max(MAX_FORK_BRANCHES).optional(),
  maxBounces: z.number().int().min(1).max(MAX_LOOP_BOUNCES).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  skills: skillNameListSchema.optional(),
});

function assertWorkflowTarget(parsed: z.output<typeof dispatchWorkflowSchema>) {
  if (!parsed.presetId && !parsed.blueprint) {
    throw new Error("dispatch_workflow requires presetId or blueprint");
  }
  return parsed;
}

export const dispatchWorkflowTool = defineHandlerTool({
  descriptor: {
    id: "dispatch_workflow",
    label: "启动事务工作流",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在启动事务工作流",
    detailField: "title",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general"],
    forbidInWorkflowNode: true,
  },
  description:
    "在指定 Topic 下启动持久化声明式事务工作流（支持 presetId 预设蓝图或自定义 YAML/DAG blueprint；支持可选 baseSnapshotId 以指定候选分支快照为基线继续衍生子分支而不污染主工作区；节点 writeScope 支持目录名、尾斜杠目录或 glob 模式，单路终态验证通过自动晋升快照），在隔离快照中执行并行分叉、确定性实证门禁、有界打回环路与汇流裁决。",
  schema: dispatchWorkflowSchema,
  prepareArguments: (args: unknown) => assertWorkflowTarget(dispatchWorkflowSchema.parse(args)),
  toHandlerInput: assertWorkflowTarget,
});
