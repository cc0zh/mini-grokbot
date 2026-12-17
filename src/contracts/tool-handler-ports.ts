import { z } from "zod";
import {
  type AgentType,
  agentTypeSchema,
  type CapabilityPackId,
  capabilityPackIdSchema,
} from "./agent-primitives.js";
import { MAX_MESSAGE_ATTACHMENTS } from "./attachment-schemas.js";
import {
  type ApprovalDispatchPayload,
  scheduleKindSchema,
  type TopicWorkflowSummaryItem,
  type WorkerReceipt,
} from "./domain.js";
import type {
  InspectReceiptInput,
  ReplyWorkerAskInput,
  SpawnSubagentInput,
  WorkerAskInput,
} from "./receipt-schemas.js";
import type { WorkerState } from "./session-state.js";
import { activateSkillInputSchema, skillNameListSchema } from "./skill-schemas.js";
import type { ToolId } from "./tool-catalog.js";
import { TOOL_OUTPUT_MAX_LINES } from "./tool-output.js";
import {
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  workflowBlueprintSchema,
  workflowPresetIdSchema,
} from "./workflow-schemas.js";
import {
  type TaskLifecycleMode,
  taskLifecycleModeSchema,
  todoWriteInputSchema,
} from "./workspace-schemas.js";

export const MAX_PROJECT_FILE_EDITS = 24;

export type DispatchWorkerResult =
  | {
      accepted: true;
      workerSessionId: string;
      workerState: "running";
      dispatchedPrompt?: string;
    }
  | {
      accepted: false;
      code:
        | "topic_not_found"
        | "worker_not_found"
        | "cross_topic_denied"
        | "worker_human_busy"
        | "worker_running"
        | "coworker_cap_exceeded"
        | "coworker_dismissed"
        | "callback_target_locked"
        | "stale_epoch";
      reason?: string;
    }
  | { accepted: false; code: "approval_required"; attentionItemId: string };

export interface TopicSummaryView {
  id: string;
  title: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch: boolean;
  activeCoworkerCount?: number;
  maxActiveCoworkers?: number;
  workers: Array<{
    id: string;
    name: string;
    agentType?: AgentType;
    workerState: WorkerState;
    lastReceipt: WorkerReceipt | null;
  }>;
  workflows?: TopicWorkflowSummaryItem[];
}

const editProjectFileHunkArgs = z.strictObject({
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export const editProjectFileBaseArgs = z.strictObject({
  path: z.string().trim().min(1),
  oldText: z.string().min(1).optional(),
  newText: z.string().optional(),
  replaceAll: z.boolean().optional(),
  edits: z
    .array(editProjectFileHunkArgs)
    .min(1)
    .max(MAX_PROJECT_FILE_EDITS)
    .describe(
      "同文件多处顺序原子替换块列表（与顶层 oldText/newText 二选一，最多 24 块；任一块失配整文件零落盘）",
    )
    .optional(),
});

const editProjectFileArgs = editProjectFileBaseArgs.superRefine((val, ctx) => {
  const hasSingle =
    val.oldText !== undefined || val.newText !== undefined || val.replaceAll !== undefined;
  const hasEdits = val.edits !== undefined;
  if (hasSingle && hasEdits) {
    ctx.addIssue({
      code: "custom",
      message: "Provide either top-level oldText/newText or edits[], not both.",
    });
    return;
  }
  if (!hasEdits && (val.oldText === undefined || val.newText === undefined)) {
    ctx.addIssue({
      code: "custom",
      message: "Provide either top-level oldText + newText or a non-empty edits[] array.",
    });
  }
});

const workflowRunIdArgs = z.strictObject({
  workflowRunId: z.string().trim().min(1).max(128),
});

/**
 * Single source of truth for all 32 tools' Zod input schemas.
 * JSON Schemas sent to models and TypedToolHandlerMap input types are derived directly from this map.
 */
export const TOOL_PARAM_SCHEMAS = Object.freeze({
  create_topic: z.strictObject({
    title: z.string().trim().min(1).max(80),
    workspacePath: z.string().trim().min(1).max(400).optional(),
    autoDispatch: z.boolean().optional(),
  }),
  dispatch_worker: z.strictObject({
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
  }),
  dispatch_workflow: z.strictObject({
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
  }),
  cancel_workflow: workflowRunIdArgs,
  resume_workflow: workflowRunIdArgs,
  steer_worker: z.strictObject({
    workerSessionId: z.string().trim().min(1),
    instruction: z.string().trim().min(1).max(2000),
    attachments: z.array(z.string()).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  }),
  stop_worker: z.strictObject({ workerSessionId: z.string().min(1) }),
  dismiss_coworker: z.strictObject({ workerSessionId: z.string().min(1) }),
  get_worker_receipt: z.strictObject({ workerSessionId: z.string().min(1) }),
  manage_schedule: z.strictObject({
    action: z.enum(["create", "pause", "resume", "delete", "list"]),
    topicId: z.string().min(1).optional(),
    scheduleId: z.string().min(1).optional(),
    kind: scheduleKindSchema.optional(),
    cronExpr: z.string().min(1).optional(),
    runAt: z.string().min(1).optional(),
    taskPrompt: z.string().min(1).optional(),
    workflowPresetId: workflowPresetIdSchema.optional(),
    workflowArgs: z.record(z.string(), z.unknown()).optional(),
  }),
  list_topics: z.strictObject({}),
  memory_search: z.strictObject({
    query: z.string().trim().max(200).optional(),
    scope: z.enum(["all", "global", "topic"]).optional(),
    topicId: z.string().min(1).optional(),
    includeSuperseded: z.boolean().optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  memory_read: z.strictObject({
    id: z.string().min(1),
  }),
  memory_rule_write: z.strictObject({
    summary: z.string().trim().min(1).max(80),
    detail: z.string().max(8000).optional(),
  }),
  web_search: z.strictObject({ query: z.string().min(1) }),
  web_fetch: z.strictObject({ url: z.string().min(1) }),
  list_project_files: z.strictObject({
    snapshotId: z.string().trim().min(1).max(128).optional(),
  }),
  read_project_file: z.strictObject({
    path: z.string().trim().min(1),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(TOOL_OUTPUT_MAX_LINES).optional(),
    snapshotId: z.string().trim().min(1).max(128).optional(),
  }),
  write_project_file: z.strictObject({
    path: z.string().trim().min(1),
    content: z.string(),
  }),
  edit_project_file: editProjectFileArgs,
  grep_project_files: z.strictObject({
    pattern: z.string().min(1).max(200),
    path: z.string().trim().min(1).optional(),
    glob: z.string().trim().min(1).max(120).optional(),
    caseSensitive: z.boolean().optional(),
    maxResults: z.number().int().min(1).max(100).optional(),
  }),
  find_project_files: z.strictObject({
    pattern: z.string().trim().min(1).max(120).optional(),
    path: z.string().trim().min(1).optional(),
    maxResults: z.number().int().min(1).max(200).optional(),
  }),
  run_project_script: z.strictObject({
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(4096)).max(24).optional(),
    cwd: z.string().trim().min(1).max(260).optional(),
    timeoutMs: z.number().int().min(1_000).max(180_000).optional(),
  }),
  inspect_receipt: z.strictObject({
    receipt_id: z.string().trim().min(1).max(64),
    offset_line: z.number().int().min(1).optional(),
    limit_lines: z.number().int().min(1).max(200).optional(),
    tail_lines: z.number().int().min(1).max(200).optional(),
    grep: z.string().min(1).max(200).optional(),
  }),
  ask: z.strictObject({
    question: z.string().trim().min(1).max(1200),
    options: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
    recommended_index: z.number().int().min(0).optional(),
    receipt_ids: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
    must_ask_human: z.boolean().optional(),
  }),
  spawn_subagent: z.strictObject({
    mode: z.enum(["scout", "subworker"]).optional(),
    agentType: agentTypeSchema.optional(),
    brief: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((text) => !text.includes("\0"), "brief cannot contain NUL"),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .refine((text) => !text.includes("\0"), "prompt cannot contain NUL"),
    packs: z
      .array(capabilityPackIdSchema)
      .max(4)
      .refine((ids) => new Set(ids).size === ids.length, "packs must not contain duplicates")
      .optional(),
    verifyCommand: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((text) => !text.includes("\0"), "verifyCommand cannot contain NUL")
      .optional(),
    writeScope: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
    wait: z.boolean().optional(),
  }),
  session_stats: z.strictObject({
    threadId: z.string().trim().min(1).max(128),
  }),
  session_activity: z.strictObject({
    threadId: z.string().trim().min(1).max(128),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  session_read: z.strictObject({
    threadId: z.string().trim().min(1).max(128),
    limit: z.number().int().min(1).max(30).optional(),
    messageId: z.string().trim().min(1).max(128).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  reply_worker_ask: z.strictObject({
    workerSessionId: z.string().trim().min(1).max(128),
    askId: z.string().trim().min(1).max(128).optional(),
    action: z.enum(["answer", "escalate_to_human"]),
    answer: z.string().trim().min(1).max(2000).optional(),
    escalationNote: z.string().trim().min(1).max(1200).optional(),
    recommended_index: z.number().int().min(-1).optional(),
  }),
  activate_skill: activateSkillInputSchema,
  todo_write: todoWriteInputSchema,
} satisfies Record<ToolId, z.ZodType>);

export function toToolInputJsonSchema(id: ToolId) {
  const source = id === "edit_project_file" ? editProjectFileBaseArgs : TOOL_PARAM_SCHEMAS[id];
  return z.toJSONSchema(source, { io: "input" });
}

export interface NormalizedDispatchWorkerInput {
  readonly topicId: string;
  readonly brief?: string | undefined;
  readonly prompt?: string | undefined;
  readonly task: string;
  readonly requiresApproval?: boolean | undefined;
  readonly workerSessionId?: string | undefined;
  readonly agentType?: AgentType | undefined;
  readonly lifecycleMode?: TaskLifecycleMode | undefined;
  readonly stage?: string | undefined;
  readonly originSessionId?: string | undefined;
  readonly originMessageId?: string | undefined;
  readonly originText?: string | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly attachments?: readonly string[] | undefined;
  readonly extraPayload?: Partial<ApprovalDispatchPayload> | undefined;
}

export interface NormalizedMemorySearchInput {
  readonly query: string;
  readonly scope?: "all" | "global" | "topic";
  readonly topicId?: string;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}

interface NormalizedToolHandlerInputOverrides {
  readonly dispatch_worker: NormalizedDispatchWorkerInput;
  readonly memory_search: NormalizedMemorySearchInput;
  readonly inspect_receipt: InspectReceiptInput;
  readonly ask: WorkerAskInput;
  readonly reply_worker_ask: ReplyWorkerAskInput;
  readonly spawn_subagent: SpawnSubagentInput;
}

export type ToolHandlerInputMap = {
  readonly [K in ToolId]: K extends keyof NormalizedToolHandlerInputOverrides
    ? NormalizedToolHandlerInputOverrides[K]
    : z.output<(typeof TOOL_PARAM_SCHEMAS)[K]>;
};

export type TypedToolHandlerMap = {
  readonly [K in ToolId]?: (input: ToolHandlerInputMap[K]) => Promise<unknown> | unknown;
};

export type ToolHandlerMap = TypedToolHandlerMap;
