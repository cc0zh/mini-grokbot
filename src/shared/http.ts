import { z } from "zod";
import { agentTypeSchema } from "./agent-primitives.js";
import {
  attachmentParamsSchema,
  deskAttachmentMetaSchema,
  deskUploadAttachmentBodySchema,
} from "./attachment-schemas.js";
import {
  deskCreateScheduleBodySchema,
  deskRunScheduleResponseSchema,
  deskSessionSnapshotSchema,
  deskSnapshotSchema,
  deskTopicViewSchema,
  stageLoopViewSchema,
} from "./desk-views.js";
import {
  contractId,
  createTopicBodySchema,
  deskCreateSessionBodySchema,
  deskDiscardForkResponseSchema,
  deskForkCheckpointResponseSchema,
  deskPromoteForkResponseSchema,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskSendMessageBodySchema,
  deskSendMessageResponseSchema,
  deskSseEvents,
  deskWorkerActionResponseSchema,
  scheduleSchema,
  updateTopicBodySchema,
  workerSessionSchema,
} from "./domain.js";
import {
  deskBrowseDirectoriesResponseSchema,
  deskDeleteScheduleResponseSchema,
  deskExplainFileResponseSchema,
  deskListCheckpointsResponseSchema,
  deskListSchedulesResponseSchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
} from "./http-schemas.js";
import {
  deskCreateMemoryBodySchema,
  deskDeleteMemoryResponseSchema,
  deskListMemoryResponseSchema,
  deskOpenMemoryMirrorBodySchema,
  deskOpenMemoryMirrorResponseSchema,
  deskUpdateMemoryBodySchema,
  memoryItemSchema,
} from "./memory-schemas.js";
import { deskResolveAttentionDecisionSchema, forkPromoteStrategySchema } from "./session-state.js";
import {
  deskListWorkflowsResponseSchema,
  deskWorkflowActionResponseSchema,
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  workflowBlueprintSchema,
  workflowBranchKeySchema,
  workflowPresetIdSchema,
} from "./workflow-schemas.js";
import {
  deskSnapshotFileDiffResponseSchema,
  rewindCheckpointModeSchema,
  sessionHandoffResultSchema,
  taskLifecycleModeSchema,
  taskMetaSchema,
  taskTodoSchema,
} from "./workspace-schemas.js";

const id = contractId;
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
const threadParams = z.strictObject({ threadId: id });
const topicParams = z.strictObject({ topicId: id });

export const deskDispatchWorkflowActionSchema = z.strictObject({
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

export const deskPromoteWorkflowBranchActionSchema = z.strictObject({
  action: z.literal("promote_workflow_branch"),
  workflowRunId: id,
  branchKey: workflowBranchKeySchema,
  strategy: forkPromoteStrategySchema.optional(),
});

export const deskCancelWorkflowActionSchema = z.strictObject({
  action: z.literal("cancel_workflow"),
  workflowRunId: id,
});

export const deskResumeWorkflowActionSchema = z.strictObject({
  action: z.literal("resume_workflow"),
  workflowRunId: id,
});

export const deskDismissCoworkerActionSchema = z.strictObject({
  action: z.literal("dismiss_coworker"),
  workerId: id,
});

export const deskForkCheckpointActionSchema = z.strictObject({
  action: z.literal("fork_checkpoint"),
  checkpointId: id,
  name: nonblankText.max(80).optional(),
  prompt: nonblankText.optional(),
  agentType: agentTypeSchema.optional(),
});

export const deskPromoteForkActionSchema = z.strictObject({
  action: z.literal("promote_fork"),
  workerId: id,
  note: cleanTrimmed(300).optional(),
  strategy: forkPromoteStrategySchema.optional(),
});

export const deskDiscardForkActionSchema = z.strictObject({
  action: z.literal("discard_fork"),
  workerId: id,
});

export const deskActions = {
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

export const deskActionBodySchema = z.union([
  deskActions.resolve_attention.requestSchema,
  deskActions.stop_worker.requestSchema,
  deskActions.dismiss_coworker.requestSchema,
  deskActions.handoff_session.requestSchema,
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

export const deskMutateMemoryBodySchema = z.union([
  deskMemoryActions.create.requestSchema,
  deskMemoryActions.update.requestSchema,
  deskMemoryActions.delete.requestSchema,
]);

export const deskScheduleActions = {
  create: {
    requestSchema: deskCreateScheduleBodySchema.and(z.object({ action: z.literal("create") })),
    responseSchema: scheduleSchema,
  },
  pause: {
    requestSchema: z.strictObject({ action: z.literal("pause"), scheduleId: id }),
    responseSchema: scheduleSchema,
  },
  resume: {
    requestSchema: z.strictObject({ action: z.literal("resume"), scheduleId: id }),
    responseSchema: scheduleSchema,
  },
  delete: {
    requestSchema: z.strictObject({ action: z.literal("delete"), scheduleId: id }),
    responseSchema: deskDeleteScheduleResponseSchema,
  },
  run: {
    requestSchema: z.strictObject({
      action: z.literal("run"),
      scheduleId: id,
      digestInput: z
        .string()
        .refine((t) => !t.includes("\0"))
        .optional(),
    }),
    responseSchema: deskRunScheduleResponseSchema,
  },
} as const;

export const deskMutateScheduleBodySchema = z.union([
  deskScheduleActions.create.requestSchema,
  deskScheduleActions.pause.requestSchema,
  deskScheduleActions.resume.requestSchema,
  deskScheduleActions.delete.requestSchema,
  deskScheduleActions.run.requestSchema,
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
