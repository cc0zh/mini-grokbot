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
  deskCreateScheduleBodySchema,
  deskDeleteScheduleResponseSchema,
  deskListSchedulesResponseSchema,
  deskRunScheduleResponseSchema,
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

const actionErrors = {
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
    "memory_not_found",
    "schedule_not_found",
  ),
  409: apiError(
    "attention_not_open",
    "worker_human_busy",
    "workflow_not_failed",
    "no_resumable_nodes",
    "invalid_schedule_cadence",
    "cross_topic_denied",
    "schedule_already_completed",
    "handoff_not_supported",
    "rewind_conflict",
    "worker_running",
    "coworker_cap_exceeded",
    "workflow_conflict",
    "workflow_invalid_state",
    "live_workspace_drift",
    "fork_not_active",
  ),
};
export type ActionMap = Record<string, { payload: z.ZodObject; responseSchema: z.ZodType }>;
export type ActionRequest<M extends ActionMap, A extends keyof M = keyof M> = {
  [K in A]: { action: K } & z.output<M[K]["payload"]>;
}[A];

export function hasKey<T extends object>(map: T, key: string): key is keyof T & string {
  return Object.hasOwn(map, key);
}

function actionEndpoint<const M extends ActionMap>(path: string, actions: M) {
  // Parse the selected strict payload without adding a discriminator to its schema.
  function parse<A extends keyof M>(action: A, raw: unknown): ActionRequest<M, A> | undefined {
    const entry = actions[action];
    if (!entry) return;
    const result = z.safeParse<M[A]["payload"]>(entry.payload, raw);
    if (result.success) return { ...result.data, action };
  }
  const body = z.unknown().transform<ActionRequest<M>>((input, ctx) => {
    if (input && typeof input === "object" && "action" in input) {
      const { action, ...raw } = input;
      const command = typeof action === "string" && hasKey(actions, action) && parse(action, raw);
      if (command) return command;
    }
    ctx.addIssue({ code: "custom", message: "Invalid action or payload" });
    return z.NEVER;
  });
  function response<A extends keyof M>(key: A): M[A]["responseSchema"] {
    const entry = actions[key];
    if (!entry) throw new Error(`Unknown action: ${String(key)}`);
    return entry.responseSchema;
  }
  return {
    method: "POST",
    path,
    actions,
    response,
    request: { headers: privateHeaders, params: null, body },
    json: actionErrors,
  } as const;
}

const workerId = z.strictObject({ workerId: id });
const workflowRunId = z.strictObject({ workflowRunId: id });
const scheduleId = z.strictObject({ scheduleId: id });
const operations = {
  deskAction: actionEndpoint("/api/v1/desk/actions", {
    consolidate_memory: {
      payload: z.strictObject({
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
      payload: z.strictObject({
        attentionId: id,
        decision: deskResolveAttentionDecisionSchema,
        note: z.string().trim().max(500).optional(),
      }),
      responseSchema: deskResolveAttentionResponseSchema,
    },
    stop_worker: {
      payload: z.strictObject({
        workerId: id,
        dismiss: z.boolean().optional(),
      }),
      responseSchema: deskWorkerActionResponseSchema,
    },
    dismiss_coworker: {
      payload: workerId,
      responseSchema: deskWorkerActionResponseSchema,
    },
    handoff_session: {
      payload: z.strictObject({
        threadId: id,
        reason: cleanTrimmed(200).optional(),
      }),
      responseSchema: sessionHandoffResultSchema,
    },
    reset_session_context: {
      payload: threadParams,
      responseSchema: sessionResetResultSchema,
    },
    rewind_session: {
      payload: z.strictObject({
        threadId: z.literal("secretary"),
        fromMessageId: id,
        dryRun: z.boolean().optional(),
        planId: id.optional(),
      }),
      responseSchema: secretaryRewindResultSchema,
    },
    update_task_meta: {
      payload: z.strictObject({
        taskId: id,
        stage: nonblankText.nullable().optional(),
        bounce: z.boolean().optional(),
        todos: z.array(taskTodoSchema).optional(),
        lifecycleMode: taskLifecycleModeSchema.optional(),
      }),
      responseSchema: taskMetaSchema,
    },
    rewind_checkpoint: {
      payload: z.strictObject({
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
      payload: z.strictObject({
        topicId: id,
        path: nonblankText,
      }),
      responseSchema: deskWorkspaceOpenResponseSchema,
    },
    browse_directories: {
      payload: z.strictObject({
        path: safeText.optional(),
        showHidden: z.boolean().optional(),
      }),
      responseSchema: deskBrowseDirectoriesResponseSchema,
    },
    open_memory_mirror: {
      payload: deskOpenMemoryMirrorBodySchema,
      responseSchema: deskOpenMemoryMirrorResponseSchema,
    },
    dispatch_workflow: {
      payload: z.strictObject({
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
      }),
      responseSchema: deskWorkflowActionResponseSchema,
    },
    promote_workflow_branch: {
      payload: z.strictObject({
        workflowRunId: id,
        branchKey: workflowBranchKeySchema,
        strategy: forkPromoteStrategySchema.optional(),
      }),
      responseSchema: deskWorkflowActionResponseSchema,
    },
    cancel_workflow: {
      payload: workflowRunId,
      responseSchema: deskWorkflowActionResponseSchema,
    },
    resume_workflow: {
      payload: workflowRunId,
      responseSchema: deskWorkflowActionResponseSchema,
    },
    fork_checkpoint: {
      payload: z.strictObject({
        checkpointId: id,
        name: nonblankText.max(80).optional(),
        prompt: nonblankText.optional(),
        agentType: agentTypeSchema.optional(),
      }),
      responseSchema: deskForkCheckpointResponseSchema,
    },
    promote_fork: {
      payload: z.strictObject({
        workerId: id,
        note: cleanTrimmed(300).optional(),
        strategy: forkPromoteStrategySchema.optional(),
      }),
      responseSchema: deskPromoteForkResponseSchema,
    },
    discard_fork: {
      payload: workerId,
      responseSchema: deskDiscardForkResponseSchema,
    },
  }),
  deskMutateMemory: actionEndpoint("/api/v1/desk/memory", {
    create: { payload: deskCreateMemoryBodySchema, responseSchema: memoryItemSchema },
    update: {
      payload: deskUpdateMemoryBodySchema.safeExtend({ memoryId: id }),
      responseSchema: memoryItemSchema,
    },
    delete: {
      payload: z.strictObject({ memoryId: id }),
      responseSchema: deskDeleteMemoryResponseSchema,
    },
  }),
  deskMutateSchedule: actionEndpoint("/api/v1/desk/schedules", {
    create: { payload: deskCreateScheduleBodySchema, responseSchema: scheduleSchema },
    pause: { payload: scheduleId, responseSchema: scheduleSchema },
    resume: { payload: scheduleId, responseSchema: scheduleSchema },
    delete: { payload: scheduleId, responseSchema: deskDeleteScheduleResponseSchema },
    run: {
      payload: scheduleId.extend({ digestInput: safeText.optional() }),
      responseSchema: deskRunScheduleResponseSchema,
    },
  }),
};

export const deskActions = operations.deskAction.actions;
export type DeskActionName = keyof typeof deskActions;
export type DeskActionOf<A extends DeskActionName> = ActionRequest<typeof deskActions, A>;
export type DeskActionResult<A extends DeskActionName> = z.output<
  (typeof deskActions)[A]["responseSchema"]
>;
export type ScheduleChange = Exclude<
  ActionRequest<typeof operations.deskMutateSchedule.actions>,
  { action: "run" }
>;
export type ActionEndpoint<M extends ActionMap> = ReturnType<typeof actionEndpoint<M>>;

function view<P extends z.ZodObject, R extends z.ZodType, E extends object>(
  path: string,
  params: P,
  response: R,
  errors: E,
) {
  return {
    method: "GET",
    path,
    request: { headers: privateHeaders, params, body: null },
    json: { 200: response, ...commonErrors, ...errors },
  } as const;
}

const projectPath = "/api/v1/desk/projects/:topicId";
const projectErrors = {
  400: apiError("invalid_path", "invalid_request"),
  403: apiError("desk_meta_forbidden", "cross_topic_denied"),
  404: apiError("topic_not_found", "snapshot_not_found", "workspace_not_bound"),
};
const project = <P extends z.ZodRawShape, R extends z.ZodType>(query: P, response: R) =>
  view(projectPath, z.object({ topicId: id, ...query }), response, projectErrors);
const filePath = z.string().catch(""); // Missing paths fall through to the domain's invalid_path.
export const deskProjectViews = {
  tree: project({}, deskWorkspaceTreeResponseSchema),
  checkpoints: project({}, deskListCheckpointsResponseSchema),
  explain: project({ path: filePath }, deskExplainFileResponseSchema),
  "stage-loop": project({}, stageLoopViewSchema),
  workflows: project({}, deskListWorkflowsResponseSchema),
  "snapshot-diff": project(
    {
      snapshotId: z.string().trim().min(1),
      path: filePath,
      against: z.enum(["base", "live"]).optional(),
    },
    deskSnapshotFileDiffResponseSchema,
  ),
};

const optionalText = z.string().trim().min(1).optional().catch(undefined);
export const deskGetRoutes = {
  deskSnapshot: view("/api/v1/desk", z.object({}), deskSnapshotSchema, {}),
  deskSession: view(
    "/api/v1/desk/sessions/:threadId",
    z.object({
      threadId: id,
      topicId: optionalText,
      peers: z.string().optional(),
    }),
    deskSessionSnapshotSchema,
    { 404: apiError("thread_not_found") },
  ),
  deskListMemory: view(
    "/api/v1/desk/memory",
    z.object({
      scope: z.enum(["global", "topic", "all"]).optional().catch(undefined),
      kind: z.enum(["rule", "experience", "all"]).optional().catch(undefined),
      status: z.enum(["active", "superseded", "all"]).optional().catch(undefined),
      topicId: optionalText,
      q: optionalText,
      limit: z.string().optional(),
    }),
    deskListMemoryResponseSchema,
    {},
  ),
  deskListSchedules: view(
    "/api/v1/desk/schedules",
    z.object({ topicId: z.string().optional() }),
    deskListSchedulesResponseSchema,
    {},
  ),
  deskWorkspaceFile: view(
    `${projectPath}/file`,
    z.object({ topicId: id, path: filePath }),
    deskWorkspaceFileResponseSchema,
    {
      400: apiError("invalid_path"),
      403: apiError("desk_meta_forbidden"),
      404: apiError("topic_not_found", "workspace_not_bound", "file_not_found"),
    },
  ),
};

// Keep the schema, input and result indexed by the same key even during dynamic dispatch.
const allViews = { ...deskGetRoutes, ...deskProjectViews };
type Views = typeof allViews;
export type DeskViewName = keyof Views;
export type DeskViewParams = { [V in DeskViewName]: z.output<Views[V]["request"]["params"]> };
export type DeskViewInput<V extends DeskViewName> = keyof DeskViewParams[V] extends never
  ? Record<string, never>
  : DeskViewParams[V];
export type DeskViewResult = { [V in DeskViewName]: z.output<Views[V]["json"][200]> };
export const deskViews: {
  [V in DeskViewName]: {
    request: { params: z.ZodType<DeskViewParams[V]> };
    json: { 200: z.ZodType<DeskViewResult[V]> } & Partial<
      Record<400 | 403 | 404, z.ZodType<{ error: { code: string } }>>
    >;
  };
} = allViews;

export function deskViewUrl<V extends DeskViewName>(name: V, input: DeskViewInput<V>): string {
  let path = allViews[name].path;
  const query = hasKey(deskProjectViews, name) ? [`view=${encodeURIComponent(name)}`] : [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || !hasKey(allViews[name].request.params.shape, key)) continue;
    if (path.includes(`:${key}`)) path = path.replace(`:${key}`, encodeURIComponent(value));
    else if (value !== "") query.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  return query.length ? `${path}?${query.join("&")}` : path;
}

export const httpEndpoints = {
  ...deskGetRoutes,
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
  ...operations,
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
