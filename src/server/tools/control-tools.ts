import { z } from "zod";
import { agentTypeSchema } from "../../shared/agent-primitives.js";
import { MAX_MESSAGE_ATTACHMENTS } from "../../shared/attachment-schemas.js";
import {
  type approvalDispatchPayloadSchema,
  normalizeAskReply,
  replyWorkerAskSchema,
} from "../../shared/attention-protocol.js";
import { scheduleKindSchema } from "../../shared/schedule-protocol.js";
import { taskLifecycleModeSchema } from "../../shared/session-protocol.js";
import { skillNameListSchema } from "../../shared/skill-protocol.js";
import {
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  workflowBlueprintSchema,
  workflowPresetIdSchema,
} from "../../shared/workflow-protocol.js";
import { extractBrief } from "../infra/prompt-xml.js";
import { type DefinedTool, defineHandlerTool, type ToolDescriptor } from "./tool-core.js";

const UNAVAILABLE_OK = { ok: false, code: "unavailable" } as const;
const UNAVAILABLE_ACCEPTED = { accepted: false, code: "unavailable" } as const;

const workerSessionOnlySchema = z.strictObject({ workerSessionId: z.string().min(1) });
const workflowRunOnlySchema = z.strictObject({
  workflowRunId: z.string().trim().min(1).max(128),
});

function controlMutationDescriptor<Id extends string>(
  spec: Omit<
    ToolDescriptor,
    "id" | "risk" | "executionMode" | "controlPlaneGroup" | "forbidInWorkflowNode"
  > & { readonly id: Id },
): ToolDescriptor & { readonly id: Id } {
  return {
    ...spec,
    risk: "control",
    executionMode: "sequential",
    controlPlaneGroup: "control",
    forbidInWorkflowNode: true,
  };
}

const createTopicSchema = z.strictObject({
  title: z.string().trim().min(1).max(80),
  workspacePath: z.string().trim().min(1).max(400).optional(),
  autoDispatch: z.boolean().optional(),
});

const createTopicTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "create_topic",
    label: "创建新项目",
    progressPhrase: "正在创建新项目",
    detailField: "title",
    delegatedPolicy: "forbid",
  }),
  description:
    "当 <desk-situation> 或 list_topics 中不存在匹配主题（Topic）时，立即创建新项目并自动分配本地工作目录，随后可直接用返回的 topic.id 调用 dispatch_worker 派发任务。",
  schema: createTopicSchema,
  unavailableResult: UNAVAILABLE_OK,
});

const dispatchWorkerSchema = z.strictObject({
  topicId: z.string().min(1),
  brief: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).optional(),
  task: z.string().trim().min(1).optional(),
  requiresApproval: z.boolean().optional(),
  workerSessionId: z.string().min(1).optional(),
  agentType: agentTypeSchema.optional(),
  lifecycleMode: taskLifecycleModeSchema.optional(),
  skills: skillNameListSchema.optional(),
  attachments: z.array(z.string()).max(MAX_MESSAGE_ATTACHMENTS).optional(),
});

function resolvePromptAndBrief(parsed: z.output<typeof dispatchWorkerSchema>, strictLen: boolean) {
  const prompt = parsed.prompt ?? parsed.task;
  if (!prompt) throw new Error("dispatch_worker requires non-empty prompt or task");
  if (strictLen && parsed.brief && [...parsed.brief].length > 30) {
    throw new Error("dispatch_worker brief must be at most 30 characters");
  }
  const brief = parsed.brief ? [...parsed.brief].slice(0, 30).join("") : extractBrief(prompt, 30);
  return { prompt, brief };
}

const dispatchWorkerTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "dispatch_worker",
    label: "派发驻场同事",
    progressPhrase: "正在派发任务",
    detailField: "brief",
    delegatedPolicy: "allow",
  }),
  description:
    "在指定 Topic 下派发或唤醒驻场同事（Coworker，每个主题在编上限 5 名；凡需修改代码/修复漏洞/迁移默认一步派 general，仅纯只读问答派 scout）。需提供 brief（<=30 字一句话人话意图）与 prompt（忠实转达任务目标、消解后的上下文与硬约束；未通过回执看见仓库实证前，不替数据面预写代码级微观实现），及可选 agentType 与 requiresApproval。回调轮次受 retryBudget 硬门控。",
  schema: dispatchWorkerSchema,
  prepareArguments: (args: unknown) => {
    const parsed = dispatchWorkerSchema.parse(args);
    return { ...parsed, ...resolvePromptAndBrief(parsed, true) };
  },
  toHandlerInput: (parsed) => {
    const { prompt, brief } = resolvePromptAndBrief(parsed, false);
    return { ...parsed, brief, prompt, task: prompt };
  },
  unavailableResult: UNAVAILABLE_ACCEPTED,
});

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

const dispatchWorkflowTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "dispatch_workflow",
    label: "启动事务工作流",
    progressPhrase: "正在启动事务工作流",
    detailField: "title",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general"],
  }),
  description:
    "在指定 Topic 下启动持久化声明式事务工作流（支持 presetId 预设蓝图或自定义 YAML/DAG blueprint；支持可选 baseSnapshotId 以指定候选分支快照为基线继续衍生子分支而不污染主工作区；节点 writeScope 支持目录名、尾斜杠目录或 glob 模式，单路终态验证通过自动晋升快照），在隔离快照中执行并行分叉、确定性实证门禁、有界打回环路与汇流裁决。",
  schema: dispatchWorkflowSchema,
  prepareArguments: (args: unknown) => assertWorkflowTarget(dispatchWorkflowSchema.parse(args)),
  toHandlerInput: assertWorkflowTarget,
});

const cancelWorkflowTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "cancel_workflow",
    label: "终止事务工作流",
    progressPhrase: "正在终止事务工作流",
    detailField: "workflowRunId",
    delegatedPolicy: "forbid",
  }),
  description:
    "一键级联终止指定运行中或挂起的工作流作业（workflowRunId），立即中止所有在跑工序节点并清理未晋升的临时沙箱。",
  schema: workflowRunOnlySchema,
});

const resumeWorkflowTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "resume_workflow",
    label: "续跑失败工作流",
    progressPhrase: "正在从失败节点续跑工作流",
    detailField: "workflowRunId",
    delegatedPolicy: "forbid",
  }),
  description: "从失败态（failed）工作流的已通过节点快照处断点续跑未完成的失败工序。",
  schema: workflowRunOnlySchema,
});

const steerWorkerSchema = z.strictObject({
  workerSessionId: z.string().trim().min(1),
  instruction: z.string().trim().min(1).max(2000),
  attachments: z.array(z.string()).max(MAX_MESSAGE_ATTACHMENTS).optional(),
});

const steerWorkerTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "steer_worker",
    label: "中场纠偏同事",
    progressPhrase: "正在向运行中任务注入新指令",
    detailField: "instruction",
    delegatedPolicy: "allow",
  }),
  description:
    "向正在运行中的 Topic 驻场同事注入中场补充要求或目标修订（steer），无需叫停重派即可让其立即采纳并调整后续执行。",
  schema: steerWorkerSchema,
  unavailableResult: UNAVAILABLE_ACCEPTED,
});

const stopWorkerTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "stop_worker",
    label: "叫停同事",
    progressPhrase: "正在叫停任务",
    delegatedPolicy: "forbid",
  }),
  description: "叫停指定运行中或停滞（stalled）的 Topic 驻场同事会话。",
  schema: workerSessionOnlySchema,
  unavailableResult: UNAVAILABLE_ACCEPTED,
});

const dismissCoworkerTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "dismiss_coworker",
    label: "解雇归档同事",
    progressPhrase: "正在解雇归档驻场同事",
    detailField: "workerSessionId",
    delegatedPolicy: "forbid",
  }),
  description:
    "解雇并归档指定的 Topic 驻场同事（如运行中先安全叫停），释放该主题的驻场在编名额（5 个上限）。",
  schema: workerSessionOnlySchema,
});

const getWorkerReceiptTool = defineHandlerTool({
  descriptor: {
    id: "get_worker_receipt",
    label: "读取同事回执",
    risk: "read",
    progressPhrase: "正在读取结构化回执",
    controlPlaneGroup: "control",
    delegatedPolicy: "allow",
  },
  description: "仅读取驻场同事结构化回执摘要，不接触原始工具输出。",
  schema: workerSessionOnlySchema,
  unavailableResult: null,
});

const replyWorkerAskTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "reply_worker_ask",
    label: "回复或升级提问",
    progressPhrase: "正在处理执行助手提问",
    delegatedPolicy: "allow",
  }),
  description:
    "针对同事通过 ask 发起的提问：选择 action='answer' 直接回复并解封继续执行，或选择 action='escalate_to_human' 升级为人类待办审批（升级时可传 recommended_index：0..N-1 覆写推荐项、-1 显式清空为无推荐、省略则继承同事推荐；仅在选项有明确风险或兼容性优劣时推荐，纯主观平列取舍不传或传 -1）。",
  schema: replyWorkerAskSchema,
  toHandlerInput: normalizeAskReply,
});

const manageScheduleSchema = z.strictObject({
  action: z.enum(["create", "pause", "resume", "delete", "list"]),
  topicId: z.string().min(1).optional(),
  scheduleId: z.string().min(1).optional(),
  kind: scheduleKindSchema.optional(),
  cronExpr: z.string().min(1).optional(),
  runAt: z.string().min(1).optional(),
  taskPrompt: z.string().min(1).optional(),
  workflowPresetId: workflowPresetIdSchema.optional(),
  workflowArgs: z.record(z.string(), z.unknown()).optional(),
});

const manageScheduleTool = defineHandlerTool({
  descriptor: controlMutationDescriptor({
    id: "manage_schedule",
    label: "管理定时",
    progressPhrase: "正在更新定时任务",
    delegatedPolicy: "list_action_only",
  }),
  description:
    "创建、暂停、恢复、删除或列出 Topic 定时任务（支持到期唤醒秘书或按 workflowPresetId 直接无头拉起工作流）。",
  schema: manageScheduleSchema,
  unavailableResult: UNAVAILABLE_OK,
});

const listTopicsTool = defineHandlerTool({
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

export interface NormalizedDispatchWorkerInput
  extends Omit<z.output<typeof dispatchWorkerSchema>, "skills" | "attachments"> {
  readonly task: string;
  readonly stage?: string | undefined;
  readonly originSessionId?: string | undefined;
  readonly originMessageId?: string | undefined;
  readonly originText?: string | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly attachments?: readonly string[] | undefined;
  readonly extraPayload?: Partial<z.infer<typeof approvalDispatchPayloadSchema>> | undefined;
}

export interface ControlToolInputs {
  create_topic: z.output<typeof createTopicSchema>;
  dispatch_worker: NormalizedDispatchWorkerInput;
  dispatch_workflow: z.output<typeof dispatchWorkflowSchema>;
  cancel_workflow: z.output<typeof workflowRunOnlySchema>;
  resume_workflow: z.output<typeof workflowRunOnlySchema>;
  steer_worker: z.output<typeof steerWorkerSchema>;
  stop_worker: z.output<typeof workerSessionOnlySchema>;
  dismiss_coworker: z.output<typeof workerSessionOnlySchema>;
  get_worker_receipt: z.output<typeof workerSessionOnlySchema>;
  manage_schedule: z.output<typeof manageScheduleSchema>;
  list_topics: Record<string, never>;
  reply_worker_ask: ReturnType<typeof normalizeAskReply>;
}

export const DISPATCH_TOOLS: readonly DefinedTool[] = Object.freeze([
  createTopicTool,
  dispatchWorkerTool,
  dispatchWorkflowTool,
  cancelWorkflowTool,
  resumeWorkflowTool,
  steerWorkerTool,
  stopWorkerTool,
  dismissCoworkerTool,
  getWorkerReceiptTool,
]);

export const DESK_TOOLS: readonly DefinedTool[] = Object.freeze([
  replyWorkerAskTool,
  manageScheduleTool,
  listTopicsTool,
]);
