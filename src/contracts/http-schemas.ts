import { z } from "zod";
import { MAX_MESSAGE_ATTACHMENTS, sha256HexSchema } from "./attachment-schemas.js";
import {
  agentTypeSchema,
  assistantMessageSchema,
  attentionItemSchema,
  capabilityPackIdSchema,
  contractCursor,
  contractId,
  contractNonblankText,
  contractTimestamp,
  runFailureSchema,
  runSchema,
  scheduleKindSchema,
  scheduleSchema,
  secretarySessionSchema,
  sessionKindSchema,
  topicSchema,
  userMessageSchema,
  workerSessionSchema,
} from "./domain.js";
import { publicSkillMetaSchema } from "./skill-schemas.js";
import { workflowPresetIdSchema, workflowRunSummarySchema } from "./workflow-schemas.js";
import {
  stageLoopViewSchema as baseStageLoopViewSchema,
  checkpointFileChangeSchema,
  checkpointSchema,
  deskContextTelemetrySchema,
  deskSnapshotFileDiffResponseSchema,
  deskTurnToolReceiptSchema,
  fileExplainEntrySchema,
  rewindCheckpointModeSchema,
  rewindThreadCutSchema,
  sessionHandoffResultSchema,
  stageSubagentSummarySchema,
  taskLifecycleModeSchema,
  taskMetaSchema,
  taskTodoSchema,
  workspaceEntrySchema,
  workspacePreviewSchema,
} from "./workspace-schemas.js";

const id = contractId;
const timestamp = contractTimestamp;
const nonblankText = contractNonblankText;
const cursor = contractCursor;

export const deskWorkerSummarySchema = workerSessionSchema.extend({
  activeRunId: id.nullable(),
});

export const deskTopicViewSchema = topicSchema.extend({
  workers: z.array(deskWorkerSummarySchema),
  workflowRuns: z.array(workflowRunSummarySchema).default([]),
});

export const deskRuntimeInfoSchema = z.strictObject({
  aiMode: z.literal("live"),
  modelId: z.string().nullable(),
});

export const deskSnapshotSchema = z.strictObject({
  secretary: secretarySessionSchema,
  topics: z.array(deskTopicViewSchema),
  attentionItems: z.array(attentionItemSchema),
  schedules: z.array(scheduleSchema).default([]),
  runtime: deskRuntimeInfoSchema,
  supportsVision: z.boolean(),
  eventCursor: cursor,
  eventEpoch: id,
});

export const deskSessionSnapshotSchema = z.strictObject({
  session: z.union([secretarySessionSchema, workerSessionSchema]),
  topic: topicSchema.nullable(),
  messages: z.array(z.union([userMessageSchema, assistantMessageSchema])),
  runs: z.array(runSchema).default([]),
  toolReceipts: z.array(deskTurnToolReceiptSchema).default([]),
  subagents: z.array(stageSubagentSummarySchema).default([]),
  attentionItems: z.array(attentionItemSchema),
  latestRun: runSchema.nullable(),
  availableSkills: z.array(publicSkillMetaSchema).default([]),
  contextTelemetry: deskContextTelemetrySchema.optional(),
  eventCursor: cursor,
  eventEpoch: id,
});

export const createTopicBodySchema = z.strictObject({
  title: nonblankText.refine((text) => !text.includes("\0")),
  capabilityPackIds: z
    .array(capabilityPackIdSchema)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  autoDispatch: z.boolean().optional(),
  memoryDoc: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
  workspacePath: z
    .string()
    .refine((text) => !text.includes("\0"))
    .nullable()
    .optional(),
});

export const updateTopicBodySchema = z
  .strictObject({
    title: nonblankText.refine((text) => !text.includes("\0")).optional(),
    autoDispatch: z.boolean().optional(),
    capabilityPackIds: z
      .array(capabilityPackIdSchema)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    memoryDoc: z
      .string()
      .refine((text) => !text.includes("\0"))
      .optional(),
    workspacePath: z
      .string()
      .refine((text) => !text.includes("\0"))
      .nullable()
      .optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.autoDispatch !== undefined ||
      value.capabilityPackIds !== undefined ||
      value.memoryDoc !== undefined ||
      value.workspacePath !== undefined ||
      value.archived !== undefined,
    { message: "at least one field is required" },
  );

export const deskCreateSessionBodySchema = z.strictObject({
  topicId: id,
  name: nonblankText
    .refine((text) => !text.includes("\0"))
    .max(80)
    .optional(),
  agentType: agentTypeSchema.optional(),
});

export const deskHandoffSessionBodySchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(200)
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskWorkspaceTreeResponseSchema = z.strictObject({
  workspacePath: z.string().nullable(),
  entries: z.array(workspaceEntrySchema),
});

export const deskWorkspaceFileResponseSchema = z.strictObject({
  workspacePath: nonblankText,
  preview: workspacePreviewSchema,
});

export const deskWorkspaceOpenBodySchema = z.strictObject({
  path: nonblankText.refine((text) => !text.includes("\0")),
});

export const deskWorkspaceOpenResponseSchema = z.strictObject({
  opened: z.literal(true),
  path: nonblankText,
});

export const deskDirectoryEntrySchema = z.strictObject({
  name: nonblankText,
  path: nonblankText,
});

export const deskBrowseDirectoriesResponseSchema = z.strictObject({
  currentPath: nonblankText,
  parentPath: nonblankText.nullable(),
  roots: z.array(z.strictObject({ label: nonblankText, path: nonblankText })),
  entries: z.array(deskDirectoryEntrySchema),
});

export const deskListCheckpointsResponseSchema = z.strictObject({
  checkpoints: z.array(checkpointSchema),
});

export const deskExplainFileResponseSchema = z.strictObject({
  path: nonblankText,
  history: z.array(fileExplainEntrySchema),
});

export { deskSnapshotFileDiffResponseSchema };

export const deskRewindCheckpointBodySchema = z.strictObject({
  note: z
    .string()
    .trim()
    .max(300)
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskRewindCheckpointResponseSchema = z.strictObject({
  rewoundTo: checkpointSchema,
  backupCheckpoint: checkpointSchema,
  rewindCheckpoint: checkpointSchema,
  restoredFiles: z.array(z.string()),
  mode: rewindCheckpointModeSchema.optional(),
  excludedMessageCount: z.int().nonnegative().optional(),
  revertedMemoryIds: z.array(id).optional(),
});

export const deskRewindCheckpointPreviewSchema = z.strictObject({
  dryRun: z.literal(true),
  targetCheckpoint: checkpointSchema,
  fileChanges: z.array(
    z.strictObject({
      path: nonblankText,
      change: z.enum(["added", "modified", "deleted"]),
    }),
  ),
  excludedMessageCount: z.int().nonnegative(),
  excludedMessageSnippets: z.array(z.string()),
  perThreadCuts: z.array(rewindThreadCutSchema).optional(),
  agentMemoriesToRevert: z.array(
    z.strictObject({
      id,
      summary: z.string(),
      createdAt: timestamp,
    }),
  ),
});

export const deskUpdateTaskMetaBodySchema = z
  .strictObject({
    stage: nonblankText
      .refine((text) => !text.includes("\0"))
      .nullable()
      .optional(),
    bounce: z.boolean().optional(),
    note: z
      .string()
      .trim()
      .max(300)
      .refine((text) => !text.includes("\0"))
      .optional(),
    todos: z.array(taskTodoSchema).optional(),
    lifecycleMode: taskLifecycleModeSchema.optional(),
  })
  .refine(
    (value) =>
      value.stage !== undefined ||
      value.bounce !== undefined ||
      value.note !== undefined ||
      value.todos !== undefined ||
      value.lifecycleMode !== undefined,
    { message: "at least one field is required" },
  );

export const stageLoopViewSchema = baseStageLoopViewSchema.extend({
  workflowRuns: z.array(workflowRunSummarySchema).optional(),
});
export type StageLoopView = z.infer<typeof stageLoopViewSchema>;

export { deskContextTelemetrySchema, sessionHandoffResultSchema, taskMetaSchema };

export const deskListSchedulesResponseSchema = z.strictObject({
  schedules: z.array(scheduleSchema),
});

export const deskCreateScheduleBodySchema = z
  .strictObject({
    topicId: id,
    workerSessionId: id.nullable().optional(),
    kind: scheduleKindSchema,
    cronExpr: z.string().trim().min(1).max(64).nullable().optional(),
    runAt: timestamp.nullable().optional(),
    taskPrompt: z
      .string()
      .refine((text) => !text.includes("\0"))
      .optional(),
    workflowPresetId: workflowPresetIdSchema.nullable().optional(),
    workflowArgs: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .refine(
    (value) =>
      ((value.kind === "once" && Boolean(value.runAt) && !value.cronExpr) ||
        (value.kind === "recurring" && Boolean(value.cronExpr) && !value.runAt)) &&
      (Boolean(value.taskPrompt?.trim()) || Boolean(value.workflowPresetId)),
    {
      message:
        "once requires runAt; recurring requires cronExpr; taskPrompt or workflowPresetId is required",
    },
  );

export const deskUpdateScheduleBodySchema = z.strictObject({
  action: z.enum(["pause", "resume"]),
});

export const deskDeleteScheduleResponseSchema = z.strictObject({
  deleted: z.literal(true),
  scheduleId: id,
});

export const deskRunScheduleBodySchema = z.strictObject({
  digestInput: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskRunScheduleResponseSchema = z.strictObject({
  schedule: scheduleSchema,
  executed: z.boolean(),
  changed: z.boolean().optional(),
  attentionCreated: z.boolean(),
  reason: z.string().optional(),
  attentionItemId: id.optional(),
  workflowRunId: id.optional(),
});

export const deskSendMessageBodySchema = z
  .strictObject({
    submissionId: id,
    text: z.string().refine((text) => !text.includes("\0")),
    attachments: z.array(sha256HexSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
    topicId: id.optional(),
    mode: z.enum(["steer"]).optional(),
  })
  .refine(
    (body) =>
      body.text.trim().length > 0 ||
      (body.attachments !== undefined && body.attachments.length > 0),
    { message: "Either non-blank text or at least one attachment is required" },
  );

export const deskBlockedToolAttemptSchema = z.strictObject({
  toolName: id,
  code: id,
});

export const deskSendMessageResponseSchema = z.strictObject({
  userMessage: userMessageSchema,
  assistantMessage: assistantMessageSchema.nullable(),
  workerSession: workerSessionSchema.nullable(),
  attentionItem: attentionItemSchema.nullable(),
  blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
});

export const deskResolveAttentionDecisionSchema = z.enum([
  "approve",
  "cancel",
  "resolve",
  "dismiss",
  "reject",
]);

export const deskResolveAttentionBodySchema = z.strictObject({
  decision: deskResolveAttentionDecisionSchema,
  note: z.string().trim().max(500).optional(),
});

export const deskResolveAttentionResponseSchema = z.strictObject({
  attentionItem: attentionItemSchema,
  workerSession: workerSessionSchema.nullable(),
});

export const deskWorkerActionResponseSchema = z.strictObject({
  workerSession: workerSessionSchema,
});

export const forkPromoteStrategySchema = z.enum(["adopt_branch_tree", "strict_patch"]);

export const deskForkCheckpointResponseSchema = z.strictObject({
  forkedFromCheckpointId: id,
  snapshotId: id,
  workerSession: workerSessionSchema,
  clonedMessageCount: z.int().nonnegative(),
  promptDispatched: z.boolean(),
});

export const deskPromoteForkResponseSchema = z.strictObject({
  workerSession: workerSessionSchema,
  checkpoint: checkpointSchema,
  backupCheckpoint: checkpointSchema.nullable(),
  restoredFiles: z.array(z.string()),
  promotedMemoryIds: z.array(id),
  writeSet: z.array(checkpointFileChangeSchema),
});

export const deskDiscardForkResponseSchema = z.strictObject({
  discarded: z.literal(true),
  workerSession: workerSessionSchema,
  droppedSnapshotIds: z.array(id),
  droppedMemories: z.int().nonnegative(),
});

export const deskUpdateReasonSchema = z.enum([
  "topic_created",
  "topic_updated",
  "message_committed",
  "attention_updated",
  "worker_updated",
  "schedule_updated",
  "checkpoint_updated",
  "session_handoff",
  "memory_updated",
  "workflow_updated",
]);

export const deskSseEvents = {
  "desk.updated": z.strictObject({
    reason: deskUpdateReasonSchema,
    topicId: id.nullable(),
    threadId: id.nullable(),
    workerSessionId: id.nullable(),
    attentionItemId: id.nullable(),
  }),
  "desk.run_started": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
  }),
  "desk.thinking_delta": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    delta: z.string().min(1),
    reset: z.boolean().optional(),
  }),
  "desk.text_delta": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    delta: z.string().min(1),
    reset: z.boolean().optional(),
  }),
  "desk.tool_activity": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
    phase: z.enum(["started", "finished"]),
    toolName: id,
    phrase: z.string().min(1),
    detail: z.string().nullable(),
    isError: z.boolean().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  }),
  "desk.run_finished": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
    status: z.enum(["completed", "waiting_user", "stalled", "error", "interrupted"]),
    failureReason: runFailureSchema.optional(),
    failureDetail: z.string().max(400).optional(),
    blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
  }),
} as const;
