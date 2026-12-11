import { z } from "zod";
import {
  assistantMessageSchema,
  attentionItemSchema,
  capabilityPackIdSchema,
  contractCursor,
  contractId,
  contractNonblankText,
  contractTimestamp,
  runSchema,
  scheduleKindSchema,
  scheduleSchema,
  secretarySessionSchema,
  sessionKindSchema,
  standaloneSessionSchema,
  topicSchema,
  userMessageSchema,
  workerSessionSchema,
} from "./domain.js";
import { workflowRunSummarySchema } from "./workflow-schemas.js";
import {
  stageLoopViewSchema as baseStageLoopViewSchema,
  checkpointSchema,
  deskContextTelemetrySchema,
  deskSnapshotFileDiffResponseSchema,
  fileExplainEntrySchema,
  rewindCheckpointModeSchema,
  rewindThreadCutSchema,
  sessionHandoffResultSchema,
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
});

export const deskRuntimeInfoSchema = z.strictObject({
  aiMode: z.literal("live"),
  modelId: z.string().nullable(),
});

export const deskSnapshotSchema = z.strictObject({
  secretary: secretarySessionSchema,
  standaloneSessions: z.array(standaloneSessionSchema).default([]),
  topics: z.array(deskTopicViewSchema),
  attentionItems: z.array(attentionItemSchema),
  schedules: z.array(scheduleSchema).default([]),
  runtime: deskRuntimeInfoSchema,
  eventCursor: cursor,
  eventEpoch: id,
});

export const deskSessionSnapshotSchema = z.strictObject({
  session: z.union([secretarySessionSchema, standaloneSessionSchema, workerSessionSchema]),
  topic: topicSchema.nullable(),
  messages: z.array(z.union([userMessageSchema, assistantMessageSchema])),
  attentionItems: z.array(attentionItemSchema),
  latestRun: runSchema.nullable(),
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
  stages: z
    .array(nonblankText.refine((text) => !text.includes("\0")))
    .max(16)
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
    stages: z
      .array(nonblankText.refine((text) => !text.includes("\0")))
      .max(16)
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
      value.stages !== undefined ||
      value.archived !== undefined,
    { message: "at least one field is required" },
  );

export const deskCreateSessionBodySchema = z.strictObject({
  name: nonblankText
    .refine((text) => !text.includes("\0"))
    .max(80)
    .optional(),
  topicId: id.nullable().optional(),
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
    taskPrompt: nonblankText.refine((text) => !text.includes("\0")),
  })
  .refine(
    (value) =>
      (value.kind === "once" && Boolean(value.runAt) && !value.cronExpr) ||
      (value.kind === "recurring" && Boolean(value.cronExpr) && !value.runAt),
    { message: "once requires runAt; recurring requires cronExpr" },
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
});

export const deskSendMessageBodySchema = z.strictObject({
  submissionId: id,
  text: nonblankText.refine((text) => !text.includes("\0")),
  topicId: id.optional(),
  mode: z.enum(["steer"]).optional(),
});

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
  "desk.text_delta": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    delta: z.string().min(1),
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
    blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
  }),
} as const;
