import { z } from "zod";
import { agentTypeSchema, capabilityPackIdSchema } from "./agent-primitives.js";
import {
  attachmentParamsSchema,
  deskAttachmentMetaSchema,
  deskUploadAttachmentBodySchema,
  MAX_MESSAGE_ATTACHMENTS,
  sha256HexSchema,
} from "./attachment-schemas.js";
import { attentionItemSchema, deskResolveAttentionDecisionSchema } from "./attention-protocol.js";
import {
  deskCreateMemoryBodySchema,
  deskDeleteMemoryResponseSchema,
  deskListMemoryResponseSchema,
  deskOpenMemoryMirrorBodySchema,
  deskOpenMemoryMirrorResponseSchema,
  deskUpdateMemoryBodySchema,
  memoryConsolidationStatusSchema,
  memoryItemSchema,
} from "./memory-protocol.js";
import {
  deskListSchedulesResponseSchema,
  deskMutateScheduleBodySchema,
  deskScheduleActions,
  scheduleSchema,
} from "./schedule-protocol.js";
import {
  assistantMessageSchema,
  deskBlockedToolAttemptSchema,
  deskRuntimeInfoSchema,
  deskSseEvents,
  deskWorkerSummarySchema,
  runSchema,
  secretarySessionSchema,
  taskLifecycleModeSchema,
  taskMetaSchema,
  taskStageVisitStatusSchema,
  taskTodoSchema,
  topicSchema,
  userMessageSchema,
  workerSessionSchema,
} from "./session-protocol.js";
import { publicSkillMetaSchema } from "./skill-protocol.js";
import {
  deskListWorkflowsResponseSchema,
  deskWorkflowActionResponseSchema,
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  workflowBlueprintSchema,
  workflowBranchKeySchema,
  workflowPresetIdSchema,
  workflowRunSummarySchema,
} from "./workflow-protocol.js";
import {
  checkpointFileChangeSchema,
  checkpointSchema,
  deskBrowseDirectoriesResponseSchema,
  deskExplainFileResponseSchema,
  deskListCheckpointsResponseSchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskSnapshotFileDiffResponseSchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
  forkPromoteStrategySchema,
  rewindCheckpointModeSchema,
} from "./workspace-protocol.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const cursor = z.int().nonnegative();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));
const cleanTrimmed = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((t) => !t.includes("\0"));

const apiError = <const Codes extends readonly string[]>(...codes: Codes) =>
  z.strictObject({ error: z.strictObject({ code: z.enum(codes) }) });
const commonErrors = {
  401: apiError("unauthorized"),
  500: apiError("internal_error"),
};
const mutationErrors = { 400: apiError("invalid_request"), ...commonErrors };
const privateHeaders = z.object({ authorization: z.string().regex(/^Bearer \S+$/i) });
const safeText = z.string().refine((text) => !text.includes("\0"));
const threadParams = z.strictObject({ threadId: id });
const topicParams = z.strictObject({ topicId: id });

const stageSubagentModeSchema = z.enum(["scout", "subworker"]);
export type StageSubagentMode = z.infer<typeof stageSubagentModeSchema>;

const deskTurnToolReceiptSchema = z.strictObject({
  receiptId: id,
  runId: id,
  seq: z.int().positive(),
  toolName: nonblankText,
  argsSummary: safeText,
  argsJson: safeText,
  ok: z.boolean(),
  durationMs: z.int().nonnegative(),
  byteLen: z.int().nonnegative(),
  lineCount: z.int().nonnegative(),
  targetPath: safeText,
  isReadTool: z.boolean(),
  outputPreview: safeText,
  createdAt: timestamp,
});
export type DeskTurnToolReceipt = z.infer<typeof deskTurnToolReceiptSchema>;

const stageSubagentSummarySchema = z.strictObject({
  threadId: id,
  name: nonblankText,
  agentType: agentTypeSchema.default("worker"),
  mode: stageSubagentModeSchema,
  status: z.string(),
  snapshotId: id.nullable().default(null),
  summary: z.string().default(""),
  blocker: z.string().nullable().default(null),
  thinkingText: safeText.nullable().default(null),
  receiptIds: z.array(id).default([]),
  toolReceipts: z.array(deskTurnToolReceiptSchema).default([]),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type StageSubagentSummary = z.infer<typeof stageSubagentSummarySchema>;

const sessionHandoffResultSchema = z.strictObject({
  rolled: z.boolean(),
  previousSessionId: id,
  activeSessionId: id,
  handoffSummary: z.string().nullable(),
  estimatedTokens: z.int().nonnegative(),
});
export type SessionHandoffResult = z.infer<typeof sessionHandoffResultSchema>;

const sessionResetResultSchema = z.strictObject({
  threadId: id,
  segmentId: id,
  reason: z.literal("user_reset"),
  epoch: z.int().nonnegative(),
  messagesBefore: z.int().nonnegative(),
  handoffSummary: z.string(),
  resetNote: z.string(),
});
export type SessionResetResult = z.infer<typeof sessionResetResultSchema>;
const secretaryRewindResultSchema = z.strictObject({
  threadId: z.literal("secretary"),
  fromMessageId: id,
  anchorMessageId: id.nullable(),
  deletedMessageIds: z.array(id),
  affectedTurnIds: z.array(id),
  subsequentUserMessageIds: z.array(id),
  planId: id,
  committed: z.boolean(),
  epoch: z.int().nonnegative(),
});
export type SecretaryRewindResult = z.infer<typeof secretaryRewindResultSchema>;

const contextSegmentIdSchema = z.enum([
  "messages",
  "system_prompt",
  "system_tools",
  "capability_tools",
  "rules",
  "memory_context",
  "subagents",
]);
export type ContextSegmentId = z.infer<typeof contextSegmentIdSchema>;

const contextSegmentDetailSchema = z.strictObject({
  id,
  label: nonblankText,
  meta: safeText.optional(),
  tokens: z.int().nonnegative(),
});
export type ContextSegmentDetail = z.infer<typeof contextSegmentDetailSchema>;

const contextSegmentSchema = z.strictObject({
  id: contextSegmentIdSchema,
  label: nonblankText,
  tokens: z.int().nonnegative(),
  details: z.array(contextSegmentDetailSchema).default([]),
});
export type ContextSegment = z.infer<typeof contextSegmentSchema>;

const contextPeerSessionSchema = z.strictObject({
  threadId: id,
  name: nonblankText,
  sessionKind: z.enum(["secretary", "coworker", "subagent"]),
  roleTag: z.enum(["调度", "执行"]),
  topicId: id.nullable(),
  topicTitle: safeText.nullable(),
  workerState: z.string().nullable(),
  isCurrent: z.boolean(),
  usedTokens: z.int().nonnegative(),
  contextWindow: z.int().positive(),
});
export type ContextPeerSession = z.infer<typeof contextPeerSessionSchema>;

export const deskContextTelemetrySchema = z.strictObject({
  footprint: z.strictObject({
    source: z.enum(["provider_anchor", "local_estimate"]),
    inputTokens: z.int().nonnegative(),
    serializedBytes: z.int().nonnegative(),
    anchoredPromptTokens: z.int().nonnegative().optional(),
    estimatedSuffixTokens: z.int().nonnegative().optional(),
  }),
  compaction: z.strictObject({
    phase: z.enum(["idle", "running", "ready"]),
    generation: z.int().optional(),
    trigger: z
      .enum(["model_switch", "soft_line", "tool_result_watermark", "hard_line", "provider_limit"])
      .optional(),
    coverBefore: z.string().nullable().optional(),
    backoff: z.strictObject({ count: z.int(), reason: z.string(), until: z.number() }).optional(),
    fallbacks: z.strictObject({ tool_call: z.int(), empty_text: z.int(), input_overflow: z.int() }),
    effectiveWindow: z.int().nonnegative(),
    softLine: z.int().nonnegative(),
    hardLine: z.int().nonnegative(),
    providerInputLimit: z.int().nonnegative(),
    rebuildBudget: z.int().nonnegative(),
    outputReserveTokens: z.int().nonnegative(),
  }),
  modelId: z.string().nullable(),
  roleLabel: nonblankText,
  contextWindow: z.int().positive(),
  outputReserveTokens: z.int().nonnegative(),
  usedTokens: z.int().nonnegative(),
  remainingTokens: z.int().nonnegative(),
  cachedPrefixTokens: z.int().nonnegative(),
  newInputTokens: z.int().nonnegative(),
  historyIncluded: z.int().nonnegative(),
  historyOmitted: z.int().nonnegative(),
  rollThresholdTokens: z.int().positive().nullable(),
  segments: z.array(contextSegmentSchema),
  peerSessions: z.array(contextPeerSessionSchema),
});
export type DeskContextTelemetry = z.infer<typeof deskContextTelemetrySchema>;

const deskTopicViewSchema = topicSchema.extend({
  workers: z.array(deskWorkerSummarySchema),
  workflowRuns: z.array(workflowRunSummarySchema).default([]),
});

const deskSnapshotSchema = z.strictObject({
  secretary: secretarySessionSchema,
  topics: z.array(deskTopicViewSchema),
  attentionItems: z.array(attentionItemSchema),
  schedules: z.array(scheduleSchema).default([]),
  runtime: deskRuntimeInfoSchema,
  supportsVision: z.boolean(),
  eventCursor: cursor,
  eventEpoch: id,
});

const deskSessionSnapshotSchema = z.strictObject({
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

const stageLoopStatusBucketSchema = z.enum(["waiting_user", "in_progress", "bounced", "done"]);

const stageLoopNodeNoteSchema = z.strictObject({
  at: timestamp,
  status: taskStageVisitStatusSchema,
  note: z.string(),
});

const stageLoopReviewStateSchema = z.enum(["none", "pending_review", "approved", "rejected"]);

const stageLoopNodeSchema = z.strictObject({
  stage: nonblankText,
  status: z.enum(["passed", "active", "bounced", "done"]),
  visitedCount: z.int().positive(),
  bounceCount: z.int().nonnegative(),
  lastEnteredAt: timestamp,
  checkpointId: id.nullable(),
  intentSummary: z.string().nullable(),
  decisionNotes: z.string().nullable(),
  linkedFiles: z.array(z.string()),
  notes: z.array(stageLoopNodeNoteSchema).default([]),
});

const stageLoopItemSchema = z.strictObject({
  taskId: id,
  topicId: id.optional(),
  topicTitle: z.string().optional(),
  title: nonblankText,
  lifecycleMode: taskLifecycleModeSchema,
  workerState: z.string(),
  bucket: stageLoopStatusBucketSchema,
  reviewState: stageLoopReviewStateSchema.default("none"),
  pendingReviewAttentionId: id.nullable().default(null),
  staleHours: z.number().nonnegative().default(0),
  currentStage: nonblankText.nullable(),
  bounceCount: z.int().nonnegative(),
  summary: z.string(),
  originSessionId: id.nullable(),
  originMessageId: id.nullable(),
  originText: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  nodes: z.array(stageLoopNodeSchema),
  linkedFiles: z.array(z.string()),
  checkpoints: z.array(checkpointSchema),
  subagents: z.array(stageSubagentSummarySchema).default([]),
});

const stageLoopCountsSchema = z.strictObject({
  waitingUser: z.int().nonnegative(),
  pendingReview: z.int().nonnegative().default(0),
  inProgress: z.int().nonnegative(),
  bounced: z.int().nonnegative(),
  done: z.int().nonnegative(),
  total: z.int().nonnegative(),
});

const stageLoopViewSchema = z.strictObject({
  projectId: id,
  projectTitle: nonblankText,
  workspacePath: z.string().nullable(),
  stages: z.array(nonblankText),
  counts: stageLoopCountsSchema,
  stageCounts: z.record(z.string(), z.int().nonnegative()),
  items: z.array(stageLoopItemSchema),
  workflowRuns: z.array(workflowRunSummarySchema).optional(),
});

const createTopicBodySchema = z.strictObject({
  title: nonblankText,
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

const updateTopicBodySchema = z
  .strictObject({
    title: nonblankText.optional(),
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

const deskCreateSessionBodySchema = z.strictObject({
  topicId: id,
  name: nonblankText.max(80).optional(),
  agentType: agentTypeSchema.optional(),
});

const deskSendMessageBodySchema = z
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

const deskSendMessageResponseSchema = z.strictObject({
  userMessage: userMessageSchema,
  assistantMessage: assistantMessageSchema.nullable(),
  workerSession: workerSessionSchema.nullable(),
  attentionItem: attentionItemSchema.nullable(),
  blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
});

const deskResolveAttentionResponseSchema = z.strictObject({
  attentionItem: attentionItemSchema,
  workerSession: workerSessionSchema.nullable(),
});

const deskWorkerActionResponseSchema = z.strictObject({
  workerSession: workerSessionSchema,
});

const deskForkCheckpointResponseSchema = z.strictObject({
  forkedFromCheckpointId: id,
  snapshotId: id,
  workerSession: workerSessionSchema,
  clonedMessageCount: z.int().nonnegative(),
  promptDispatched: z.boolean(),
});

const deskPromoteForkResponseSchema = z.strictObject({
  workerSession: workerSessionSchema,
  checkpoint: checkpointSchema,
  backupCheckpoint: checkpointSchema.nullable(),
  restoredFiles: z.array(z.string()),
  promotedMemoryIds: z.array(id),
  writeSet: z.array(checkpointFileChangeSchema),
});

const deskDiscardForkResponseSchema = z.strictObject({
  discarded: z.literal(true),
  workerSession: workerSessionSchema,
  droppedSnapshotIds: z.array(id),
  droppedMemories: z.int().nonnegative(),
});

const deskDispatchWorkflowActionSchema = z.strictObject({
  action: z.literal("dispatch_workflow"),
  topicId: id,
  baseSnapshotId: id.optional(),
  presetId: workflowPresetIdSchema.optional(),
  blueprint: workflowBlueprintSchema.optional(),
  title: nonblankText.optional(),
  prompt: nonblankText.optional(),
  verifyCommand: nonblankText.optional(),
  branches: z.array(nonblankText).min(2).max(MAX_FORK_BRANCHES).optional(),
  maxBounces: z.int().min(1).max(MAX_LOOP_BOUNCES).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});

const deskPromoteWorkflowBranchActionSchema = z.strictObject({
  action: z.literal("promote_workflow_branch"),
  workflowRunId: id,
  branchKey: workflowBranchKeySchema,
  strategy: forkPromoteStrategySchema.optional(),
});

const deskCancelWorkflowActionSchema = z.strictObject({
  action: z.literal("cancel_workflow"),
  workflowRunId: id,
});

const deskResumeWorkflowActionSchema = z.strictObject({
  action: z.literal("resume_workflow"),
  workflowRunId: id,
});

const deskDismissCoworkerActionSchema = z.strictObject({
  action: z.literal("dismiss_coworker"),
  workerId: id,
});

const deskForkCheckpointActionSchema = z.strictObject({
  action: z.literal("fork_checkpoint"),
  checkpointId: id,
  name: nonblankText.max(80).optional(),
  prompt: nonblankText.optional(),
  agentType: agentTypeSchema.optional(),
});

const deskPromoteForkActionSchema = z.strictObject({
  action: z.literal("promote_fork"),
  workerId: id,
  note: cleanTrimmed(300).optional(),
  strategy: forkPromoteStrategySchema.optional(),
});

const deskDiscardForkActionSchema = z.strictObject({
  action: z.literal("discard_fork"),
  workerId: id,
});

export const deskActions = {
  consolidate_memory: {
    requestSchema: z.strictObject({
      action: z.literal("consolidate_memory"),
      force: z.boolean().optional(),
    }),
    responseSchema: z.strictObject({
      status: memoryConsolidationStatusSchema,
      lint: z.int().nonnegative(),
      afterLint: z.int().nonnegative(),
      created: z.int().nonnegative(),
      deadLetters: z.int().nonnegative(),
    }),
  },
  resolve_attention: {
    requestSchema: z.strictObject({
      action: z.literal("resolve_attention"),
      attentionId: id,
      decision: deskResolveAttentionDecisionSchema,
      note: z.string().trim().max(500).optional(),
    }),
    responseSchema: deskResolveAttentionResponseSchema,
  },
  stop_worker: {
    requestSchema: z.strictObject({
      action: z.literal("stop_worker"),
      workerId: id,
      dismiss: z.boolean().optional(),
    }),
    responseSchema: deskWorkerActionResponseSchema,
  },
  dismiss_coworker: {
    requestSchema: deskDismissCoworkerActionSchema,
    responseSchema: deskWorkerActionResponseSchema,
  },
  handoff_session: {
    requestSchema: z.strictObject({
      action: z.literal("handoff_session"),
      threadId: id,
      reason: cleanTrimmed(200).optional(),
    }),
    responseSchema: sessionHandoffResultSchema,
  },
  reset_session_context: {
    requestSchema: z.strictObject({ action: z.literal("reset_session_context"), threadId: id }),
    responseSchema: sessionResetResultSchema,
  },
  rewind_session: {
    requestSchema: z.strictObject({
      action: z.literal("rewind_session"),
      threadId: z.literal("secretary"),
      fromMessageId: id,
      dryRun: z.boolean().optional(),
      planId: id.optional(),
    }),
    responseSchema: secretaryRewindResultSchema,
  },
  update_task_meta: {
    requestSchema: z.strictObject({
      action: z.literal("update_task_meta"),
      taskId: id,
      stage: nonblankText.nullable().optional(),
      bounce: z.boolean().optional(),
      todos: z.array(taskTodoSchema).optional(),
      lifecycleMode: taskLifecycleModeSchema.optional(),
    }),
    responseSchema: taskMetaSchema,
  },
  rewind_checkpoint: {
    requestSchema: z.strictObject({
      action: z.literal("rewind_checkpoint"),
      checkpointId: id,
      note: cleanTrimmed(300).optional(),
      mode: rewindCheckpointModeSchema.optional(),
      dryRun: z.boolean().optional(),
      revertMemoryIds: z.array(id).max(100).optional(),
    }),
    responseSchema: z.union([
      deskRewindCheckpointResponseSchema,
      deskRewindCheckpointPreviewSchema,
    ]),
  },
  open_workspace: {
    requestSchema: z.strictObject({
      action: z.literal("open_workspace"),
      topicId: id,
      path: nonblankText,
    }),
    responseSchema: deskWorkspaceOpenResponseSchema,
  },
  browse_directories: {
    requestSchema: z.strictObject({
      action: z.literal("browse_directories"),
      path: z
        .string()
        .refine((t) => !t.includes("\0"))
        .optional(),
      showHidden: z.boolean().optional(),
    }),
    responseSchema: deskBrowseDirectoriesResponseSchema,
  },
  open_memory_mirror: {
    requestSchema: deskOpenMemoryMirrorBodySchema.and(
      z.object({ action: z.literal("open_memory_mirror") }),
    ),
    responseSchema: deskOpenMemoryMirrorResponseSchema,
  },
  dispatch_workflow: {
    requestSchema: deskDispatchWorkflowActionSchema,
    responseSchema: deskWorkflowActionResponseSchema,
  },
  promote_workflow_branch: {
    requestSchema: deskPromoteWorkflowBranchActionSchema,
    responseSchema: deskWorkflowActionResponseSchema,
  },
  cancel_workflow: {
    requestSchema: deskCancelWorkflowActionSchema,
    responseSchema: deskWorkflowActionResponseSchema,
  },
  resume_workflow: {
    requestSchema: deskResumeWorkflowActionSchema,
    responseSchema: deskWorkflowActionResponseSchema,
  },
  fork_checkpoint: {
    requestSchema: deskForkCheckpointActionSchema,
    responseSchema: deskForkCheckpointResponseSchema,
  },
  promote_fork: {
    requestSchema: deskPromoteForkActionSchema,
    responseSchema: deskPromoteForkResponseSchema,
  },
  discard_fork: {
    requestSchema: deskDiscardForkActionSchema,
    responseSchema: deskDiscardForkResponseSchema,
  },
} as const;

export type DeskActionName = keyof typeof deskActions;
export type DeskActionOf<A extends DeskActionName> = z.output<
  (typeof deskActions)[A]["requestSchema"]
>;
export type DeskActionResult<A extends DeskActionName> = z.output<
  (typeof deskActions)[A]["responseSchema"]
>;

const deskActionBodySchema = z.union([
  deskActions.consolidate_memory.requestSchema,
  deskActions.resolve_attention.requestSchema,
  deskActions.stop_worker.requestSchema,
  deskActions.dismiss_coworker.requestSchema,
  deskActions.handoff_session.requestSchema,
  deskActions.reset_session_context.requestSchema,
  deskActions.rewind_session.requestSchema,
  deskActions.update_task_meta.requestSchema,
  deskActions.rewind_checkpoint.requestSchema,
  deskActions.open_workspace.requestSchema,
  deskActions.browse_directories.requestSchema,
  deskActions.open_memory_mirror.requestSchema,
  deskActions.dispatch_workflow.requestSchema,
  deskActions.promote_workflow_branch.requestSchema,
  deskActions.cancel_workflow.requestSchema,
  deskActions.resume_workflow.requestSchema,
  deskActions.fork_checkpoint.requestSchema,
  deskActions.promote_fork.requestSchema,
  deskActions.discard_fork.requestSchema,
]);

export const deskProjectViews = {
  tree: deskWorkspaceTreeResponseSchema,
  checkpoints: deskListCheckpointsResponseSchema,
  explain: deskExplainFileResponseSchema,
  "stage-loop": stageLoopViewSchema,
  workflows: deskListWorkflowsResponseSchema,
  "snapshot-diff": deskSnapshotFileDiffResponseSchema,
} as const;

export const deskMemoryActions = {
  create: {
    requestSchema: deskCreateMemoryBodySchema.and(z.object({ action: z.literal("create") })),
    responseSchema: memoryItemSchema,
  },
  update: {
    requestSchema: deskUpdateMemoryBodySchema.and(
      z.object({ action: z.literal("update"), memoryId: id }),
    ),
    responseSchema: memoryItemSchema,
  },
  delete: {
    requestSchema: z.strictObject({ action: z.literal("delete"), memoryId: id }),
    responseSchema: deskDeleteMemoryResponseSchema,
  },
} as const;

const deskMutateMemoryBodySchema = z.union([
  deskMemoryActions.create.requestSchema,
  deskMemoryActions.update.requestSchema,
  deskMemoryActions.delete.requestSchema,
]);

export const httpEndpoints = {
  deskSnapshot: {
    method: "GET",
    path: "/api/v1/desk",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: deskSnapshotSchema, ...commonErrors },
  },
  deskEvents: {
    method: "GET",
    path: "/api/v1/desk/events",
    request: {
      headers: privateHeaders.extend({ "last-event-id": z.string().max(128).optional() }),
      params: null,
      body: null,
    },
    sse: { 200: { contentType: "text/event-stream", events: deskSseEvents } },
    json: {
      400: apiError("invalid_event_cursor"),
      409: apiError("event_cursor_reset"),
      ...commonErrors,
    },
  },
  createTopic: {
    method: "POST",
    path: "/api/v1/desk/topics",
    request: { headers: privateHeaders, params: null, body: createTopicBodySchema },
    json: { 201: deskTopicViewSchema, ...mutationErrors },
  },
  updateTopic: {
    method: "PATCH",
    path: "/api/v1/desk/topics/:topicId",
    request: { headers: privateHeaders, params: topicParams, body: updateTopicBodySchema },
    json: { 200: deskTopicViewSchema, ...mutationErrors, 404: apiError("topic_not_found") },
  },
  deskProjectView: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId",
    request: { headers: privateHeaders, params: topicParams, body: null },
    views: deskProjectViews,
    json: {
      400: apiError("invalid_path", "invalid_request"),
      403: apiError("desk_meta_forbidden", "cross_topic_denied"),
      ...commonErrors,
      404: apiError("topic_not_found", "snapshot_not_found", "workspace_not_bound"),
    },
  },
  deskWorkspaceFile: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId/file",
    request: { headers: privateHeaders, params: topicParams, body: null },
    json: {
      200: deskWorkspaceFileResponseSchema,
      400: apiError("invalid_path"),
      403: apiError("desk_meta_forbidden"),
      ...commonErrors,
      404: apiError("topic_not_found", "workspace_not_bound", "file_not_found"),
    },
  },
  deskCreateSession: {
    method: "POST",
    path: "/api/v1/desk/sessions",
    request: { headers: privateHeaders, params: null, body: deskCreateSessionBodySchema },
    json: {
      201: workerSessionSchema,
      ...mutationErrors,
      404: apiError("topic_not_found"),
      409: apiError("coworker_cap_exceeded"),
    },
  },
  deskSession: {
    method: "GET",
    path: "/api/v1/desk/sessions/:threadId",
    request: { headers: privateHeaders, params: threadParams, body: null },
    json: { 200: deskSessionSnapshotSchema, ...commonErrors, 404: apiError("thread_not_found") },
  },
  deskUploadAttachment: {
    method: "POST",
    path: "/api/v1/desk/attachments",
    request: {
      headers: privateHeaders,
      params: null,
      body: deskUploadAttachmentBodySchema.nullable(),
    },
    json: {
      200: deskAttachmentMetaSchema,
      400: apiError("invalid_request", "unsupported_image_format", "image_dimensions_exceeded"),
      413: apiError("image_too_large"),
      ...commonErrors,
    },
  },
  deskGetAttachment: {
    method: "GET",
    path: "/api/v1/desk/attachments/:sha256",
    request: { headers: privateHeaders, params: attachmentParamsSchema, body: null },
    json: {
      ...commonErrors,
      400: apiError("invalid_request"),
      404: apiError("attachment_not_found"),
    },
  },
  deskSendMessage: {
    method: "POST",
    path: "/api/v1/desk/sessions/:threadId/messages",
    request: { headers: privateHeaders, params: threadParams, body: deskSendMessageBodySchema },
    json: {
      200: deskSendMessageResponseSchema,
      400: apiError("invalid_request", "attachment_not_found"),
      ...commonErrors,
      404: apiError("thread_not_found"),
      409: apiError("thread_busy", "submission_conflict", "coworker_dismissed"),
    },
  },
  deskAction: {
    method: "POST",
    path: "/api/v1/desk/actions",
    request: { headers: privateHeaders, params: null, body: deskActionBodySchema },
    actions: deskActions,
    json: {
      ...mutationErrors,
      403: apiError("desk_meta_forbidden", "readonly_sandbox_violation"),
      404: apiError(
        "attention_not_found",
        "worker_not_found",
        "thread_not_found",
        "task_not_found",
        "checkpoint_not_found",
        "topic_not_found",
        "workspace_not_bound",
        "manifest_missing",
        "file_not_found",
        "workflow_not_found",
        "branch_not_found",
        "snapshot_not_found",
      ),
      409: apiError(
        "attention_not_open",
        "worker_human_busy",
        "topic_not_found",
        "handoff_not_supported",
        "rewind_conflict",
        "worker_running",
        "coworker_cap_exceeded",
        "workflow_conflict",
        "workflow_invalid_state",
        "live_workspace_drift",
        "fork_not_active",
      ),
    },
  },
  deskListMemory: {
    method: "GET",
    path: "/api/v1/desk/memory",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: deskListMemoryResponseSchema, ...commonErrors },
  },
  deskMutateMemory: {
    method: "POST",
    path: "/api/v1/desk/memory",
    request: { headers: privateHeaders, params: null, body: deskMutateMemoryBodySchema },
    actions: deskMemoryActions,
    json: {
      ...mutationErrors,
      404: apiError("topic_not_found", "memory_not_found"),
    },
  },
  deskListSchedules: {
    method: "GET",
    path: "/api/v1/desk/schedules",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: deskListSchedulesResponseSchema, ...commonErrors },
  },
  deskMutateSchedule: {
    method: "POST",
    path: "/api/v1/desk/schedules",
    request: { headers: privateHeaders, params: null, body: deskMutateScheduleBodySchema },
    actions: deskScheduleActions,
    json: {
      ...mutationErrors,
      404: apiError("topic_not_found", "schedule_not_found"),
      409: apiError("invalid_schedule_cadence", "cross_topic_denied", "schedule_already_completed"),
    },
  },
} as const;

export type DeskTopicView = z.infer<typeof deskTopicViewSchema>;
export type DeskSnapshot = z.infer<typeof deskSnapshotSchema>;
export type DeskSessionSnapshot = z.infer<typeof deskSessionSnapshotSchema>;
export type StageLoopStatusBucket = z.infer<typeof stageLoopStatusBucketSchema>;
export type StageLoopNode = z.infer<typeof stageLoopNodeSchema>;
export type StageLoopItem = z.infer<typeof stageLoopItemSchema>;
export type StageLoopCounts = z.infer<typeof stageLoopCountsSchema>;
export type StageLoopView = z.infer<typeof stageLoopViewSchema>;
export type CreateTopicBody = z.infer<typeof createTopicBodySchema>;
export type UpdateTopicBody = z.infer<typeof updateTopicBodySchema>;
export type DeskCreateSessionBody = z.infer<typeof deskCreateSessionBodySchema>;
export type DeskSendMessageBody = z.infer<typeof deskSendMessageBodySchema>;
export type DeskSendMessageResponse = z.infer<typeof deskSendMessageResponseSchema>;
export type DeskResolveAttentionResponse = z.infer<typeof deskResolveAttentionResponseSchema>;
export type DeskForkCheckpointResponse = z.infer<typeof deskForkCheckpointResponseSchema>;
export type DeskPromoteForkResponse = z.infer<typeof deskPromoteForkResponseSchema>;
export type DeskDiscardForkResponse = z.infer<typeof deskDiscardForkResponseSchema>;
