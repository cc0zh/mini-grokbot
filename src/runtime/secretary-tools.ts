import { z } from "zod";
import {
  type AgentType,
  agentTypeSchema,
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  MAX_MESSAGE_ATTACHMENTS,
  scheduleKindSchema,
  skillNameListSchema,
  type TaskLifecycleMode,
  type ToolHandlerMap,
  taskLifecycleModeSchema,
  type WorkflowBlueprint,
  type WorkflowPresetId,
  workflowBlueprintSchema,
  workflowPresetIdSchema,
} from "../contracts/index.js";
import { extractBrief } from "./desk-context.js";
import type { MemoryToolRuntimeContext } from "./memory-tools.js";
import type { ReceiptToolRuntimeContext } from "./receipt-tools.js";

export interface SecretaryToolContext
  extends Pick<MemoryToolRuntimeContext, "memorySearch">,
    Pick<
      ReceiptToolRuntimeContext,
      "inspectReceipt" | "sessionStats" | "sessionActivity" | "sessionRead" | "replyWorkerAsk"
    > {
  toolHandlers?: ToolHandlerMap;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  createTopic(input: { title: string; workspacePath?: string; autoDispatch?: boolean }): unknown;
  dispatchWorker(input: {
    topicId: string;
    brief: string;
    prompt: string;
    task: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    agentType?: AgentType;
    lifecycleMode?: TaskLifecycleMode;
    skills?: readonly string[];
    attachments?: readonly string[];
  }): unknown;
  steerWorker?(input: {
    workerSessionId: string;
    instruction: string;
    attachments?: readonly string[];
  }): unknown;
  stopWorker(input: { workerSessionId: string }): unknown;
  dismissCoworker?(input: { workerSessionId: string }): unknown;
  getWorkerReceipt(input: { workerSessionId: string }): unknown;
  manageSchedule(input: {
    action: "create" | "pause" | "resume" | "delete" | "list";
    topicId?: string;
    scheduleId?: string;
    kind?: "once" | "recurring";
    cronExpr?: string;
    runAt?: string;
    taskPrompt?: string;
    workflowPresetId?: WorkflowPresetId;
    workflowArgs?: Record<string, unknown>;
  }): unknown;
  listTopics(): unknown;
  dispatchWorkflow?(input: {
    topicId?: string | undefined;
    baseSnapshotId?: string | undefined;
    presetId?: WorkflowPresetId | undefined;
    blueprint?: WorkflowBlueprint | undefined;
    title?: string | undefined;
    prompt?: string | undefined;
    verifyCommand?: string | undefined;
    branches?: string[] | undefined;
    maxBounces?: number | undefined;
    args?: Record<string, unknown> | undefined;
    skills?: readonly string[] | undefined;
  }): unknown;
  cancelWorkflow?(input: { workflowRunId: string }): unknown;
  resumeWorkflow?(input: { workflowRunId: string }): unknown;
}

const createTopicArgs = z.strictObject({
  title: z.string().trim().min(1).max(80),
  workspacePath: z.string().trim().min(1).max(400).optional(),
  autoDispatch: z.boolean().optional(),
});

const dispatchWorkerArgs = z.strictObject({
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

const steerWorkerArgs = z.strictObject({
  workerSessionId: z.string().trim().min(1),
  instruction: z.string().trim().min(1).max(2000),
  attachments: z.array(z.string()).max(MAX_MESSAGE_ATTACHMENTS).optional(),
});

const stopWorkerArgs = z.strictObject({ workerSessionId: z.string().min(1) });
const dismissCoworkerArgs = z.strictObject({
  workerSessionId: z.string().min(1),
});
const getWorkerReceiptArgs = z.strictObject({
  workerSessionId: z.string().min(1),
});

const manageScheduleArgs = z.strictObject({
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

const listTopicsArgs = z.strictObject({});

const dispatchWorkflowArgs = z.strictObject({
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

const workflowRunIdArgs = z.strictObject({
  workflowRunId: z.string().trim().min(1).max(128),
});

export const SECRETARY_TOOL_SCHEMAS = {
  createTopic: z.toJSONSchema(createTopicArgs, { io: "input" }),
  dispatchWorker: z.toJSONSchema(dispatchWorkerArgs, { io: "input" }),
  dispatchWorkflow: z.toJSONSchema(dispatchWorkflowArgs, { io: "input" }),
  cancelWorkflow: z.toJSONSchema(workflowRunIdArgs, { io: "input" }),
  resumeWorkflow: z.toJSONSchema(workflowRunIdArgs, { io: "input" }),
  steerWorker: z.toJSONSchema(steerWorkerArgs, { io: "input" }),
  stopWorker: z.toJSONSchema(stopWorkerArgs, { io: "input" }),
  dismissCoworker: z.toJSONSchema(dismissCoworkerArgs, { io: "input" }),
  getWorkerReceipt: z.toJSONSchema(getWorkerReceiptArgs, { io: "input" }),
  manageSchedule: z.toJSONSchema(manageScheduleArgs, { io: "input" }),
  listTopics: z.toJSONSchema(listTopicsArgs, { io: "input" }),
};

export const SECRETARY_TOOL_PARSERS = {
  createTopic: (args: unknown) => createTopicArgs.parse(args),
  dispatchWorker: (args: unknown) => prepareDispatchWorkerArgs(args),
  dispatchWorkflow: (args: unknown) => prepareDispatchWorkflowArgs(args),
  cancelWorkflow: (args: unknown) => workflowRunIdArgs.parse(args),
  resumeWorkflow: (args: unknown) => workflowRunIdArgs.parse(args),
  steerWorker: (args: unknown) => steerWorkerArgs.parse(args),
  stopWorker: (args: unknown) => stopWorkerArgs.parse(args),
  dismissCoworker: (args: unknown) => dismissCoworkerArgs.parse(args),
  getWorkerReceipt: (args: unknown) => getWorkerReceiptArgs.parse(args),
  manageSchedule: (args: unknown) => manageScheduleArgs.parse(args),
};

function prepareDispatchWorkflowArgs(args: unknown) {
  const parsed = dispatchWorkflowArgs.parse(args);
  if (!parsed.presetId && !parsed.blueprint) {
    throw new Error("dispatch_workflow requires presetId or blueprint");
  }
  return parsed;
}

function prepareDispatchWorkerArgs(args: unknown) {
  const parsed = dispatchWorkerArgs.parse(args);
  const effectivePrompt = parsed.prompt ?? parsed.task;
  if (!effectivePrompt) {
    throw new Error("dispatch_worker requires non-empty prompt or task");
  }
  if (parsed.brief && [...parsed.brief].length > 30) {
    throw new Error("dispatch_worker brief must be at most 30 characters");
  }
  return {
    ...parsed,
    prompt: effectivePrompt,
    brief: parsed.brief ?? extractBrief(effectivePrompt, 30),
    ...(parsed.requiresApproval !== undefined ? { requiresApproval: parsed.requiresApproval } : {}),
  };
}

export async function runCreateTopicTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("create_topic");
  const parsed = createTopicArgs.parse(args);
  const fn = context.toolHandlers?.create_topic ?? context.createTopic;
  const result = fn
    ? await fn({
        title: parsed.title,
        ...(parsed.workspacePath ? { workspacePath: parsed.workspacePath } : {}),
        autoDispatch: parsed.autoDispatch ?? true,
      })
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runDispatchWorkerTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("dispatch_worker");
  const parsed = dispatchWorkerArgs.parse(args);
  const effectivePrompt = parsed.prompt ?? parsed.task;
  if (!effectivePrompt) {
    throw new Error("dispatch_worker requires non-empty prompt or task");
  }
  const effectiveBrief = parsed.brief
    ? [...parsed.brief].slice(0, 30).join("")
    : extractBrief(effectivePrompt, 30);
  const fn = context.toolHandlers?.dispatch_worker ?? context.dispatchWorker;
  const result = fn
    ? await fn({
        topicId: parsed.topicId,
        brief: effectiveBrief,
        prompt: effectivePrompt,
        task: effectivePrompt,
        ...(parsed.requiresApproval !== undefined
          ? { requiresApproval: parsed.requiresApproval }
          : {}),
        ...(parsed.workerSessionId ? { workerSessionId: parsed.workerSessionId } : {}),
        ...(parsed.agentType ? { agentType: parsed.agentType } : {}),
        ...(parsed.lifecycleMode ? { lifecycleMode: parsed.lifecycleMode } : {}),
        ...(parsed.skills !== undefined ? { skills: parsed.skills } : {}),
        ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
      })
    : { accepted: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { accepted?: boolean }).accepted === false,
  };
}

export async function runSteerWorkerTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("steer_worker");
  const parsed = steerWorkerArgs.parse(args);
  const fn = context.toolHandlers?.steer_worker ?? context.steerWorker;
  const result = fn
    ? await fn({
        workerSessionId: parsed.workerSessionId,
        instruction: parsed.instruction,
        ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
      })
    : { accepted: false, code: "unavailable" };
  const rec = result as { accepted?: boolean; ok?: boolean } | null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: rec?.accepted === false || rec?.ok === false,
  };
}

export async function runStopWorkerTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("stop_worker");
  const parsed = stopWorkerArgs.parse(args);
  const fn = context.toolHandlers?.stop_worker ?? context.stopWorker;
  const result = fn ? await fn(parsed) : { accepted: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { accepted?: boolean }).accepted === false,
  };
}

export async function runDismissCoworkerTool(
  context: Partial<SecretaryToolContext>,
  args: unknown,
) {
  await context.beforeToolExecution?.("dismiss_coworker");
  const parsed = dismissCoworkerArgs.parse(args);
  const fn = context.toolHandlers?.dismiss_coworker ?? context.dismissCoworker;
  const result = fn ? await fn(parsed) : { ok: false, accepted: false, code: "unavailable" };
  const rec = result as { ok?: boolean; accepted?: boolean } | null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: rec?.ok === false || rec?.accepted === false,
  };
}

export async function runGetWorkerReceiptTool(
  context: Partial<SecretaryToolContext>,
  args: unknown,
) {
  await context.beforeToolExecution?.("get_worker_receipt");
  const parsed = getWorkerReceiptArgs.parse(args);
  const fn = context.toolHandlers?.get_worker_receipt ?? context.getWorkerReceipt;
  const result = fn ? await fn(parsed) : null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: result === null,
  };
}

export async function runManageScheduleTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("manage_schedule");
  const parsed = manageScheduleArgs.parse(args);
  const payload: Parameters<SecretaryToolContext["manageSchedule"]>[0] = {
    action: parsed.action,
    ...(parsed.topicId ? { topicId: parsed.topicId } : {}),
    ...(parsed.scheduleId ? { scheduleId: parsed.scheduleId } : {}),
    ...(parsed.kind ? { kind: parsed.kind } : {}),
    ...(parsed.cronExpr ? { cronExpr: parsed.cronExpr } : {}),
    ...(parsed.runAt ? { runAt: parsed.runAt } : {}),
    ...(parsed.taskPrompt ? { taskPrompt: parsed.taskPrompt } : {}),
    ...(parsed.workflowPresetId ? { workflowPresetId: parsed.workflowPresetId } : {}),
    ...(parsed.workflowArgs ? { workflowArgs: parsed.workflowArgs } : {}),
  };
  const fn = context.toolHandlers?.manage_schedule ?? context.manageSchedule;
  const result = fn ? await fn(payload) : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runListTopicsTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("list_topics");
  listTopicsArgs.parse(args);
  const fn =
    context.toolHandlers?.list_topics ??
    (context.listTopics ? () => context.listTopics?.() : undefined);
  const result = fn ? await fn({}) : [];
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: false,
  };
}

export async function runDispatchWorkflowTool(
  context: Partial<SecretaryToolContext>,
  args: unknown,
) {
  await context.beforeToolExecution?.("dispatch_workflow");
  const parsed = prepareDispatchWorkflowArgs(args);
  const payload = {
    ...(parsed.topicId !== undefined ? { topicId: parsed.topicId } : {}),
    ...(parsed.baseSnapshotId !== undefined ? { baseSnapshotId: parsed.baseSnapshotId } : {}),
    ...(parsed.presetId !== undefined ? { presetId: parsed.presetId } : {}),
    ...(parsed.blueprint !== undefined ? { blueprint: parsed.blueprint } : {}),
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    ...(parsed.prompt !== undefined ? { prompt: parsed.prompt } : {}),
    ...(parsed.verifyCommand !== undefined ? { verifyCommand: parsed.verifyCommand } : {}),
    ...(parsed.branches !== undefined ? { branches: parsed.branches } : {}),
    ...(parsed.maxBounces !== undefined ? { maxBounces: parsed.maxBounces } : {}),
    ...(parsed.args !== undefined ? { args: parsed.args } : {}),
    ...(parsed.skills !== undefined ? { skills: parsed.skills } : {}),
  };
  const fn = context.toolHandlers?.dispatch_workflow ?? context.dispatchWorkflow;
  const result = fn ? await fn(payload) : { ok: false, accepted: false, code: "unavailable" };
  const rec = result as { ok?: boolean; accepted?: boolean } | null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: rec?.ok === false || rec?.accepted === false,
  };
}

export async function runCancelWorkflowTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("cancel_workflow");
  const parsed = workflowRunIdArgs.parse(args);
  const fn = context.toolHandlers?.cancel_workflow ?? context.cancelWorkflow;
  const result = fn ? await fn(parsed) : { ok: false, accepted: false, code: "unavailable" };
  const rec = result as { ok?: boolean; accepted?: boolean } | null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: rec?.ok === false || rec?.accepted === false,
  };
}

export async function runResumeWorkflowTool(context: Partial<SecretaryToolContext>, args: unknown) {
  await context.beforeToolExecution?.("resume_workflow");
  const parsed = workflowRunIdArgs.parse(args);
  const fn = context.toolHandlers?.resume_workflow ?? context.resumeWorkflow;
  const result = fn ? await fn(parsed) : { ok: false, accepted: false, code: "unavailable" };
  const rec = result as { ok?: boolean; accepted?: boolean } | null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: rec?.ok === false || rec?.accepted === false,
  };
}
