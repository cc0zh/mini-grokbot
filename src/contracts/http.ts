import { z } from "zod";
import { contractId, scheduleSchema, standaloneSessionSchema } from "./domain.js";
import {
  createTopicBodySchema,
  deskBrowseDirectoriesResponseSchema,
  deskCreateScheduleBodySchema,
  deskCreateSessionBodySchema,
  deskDeleteScheduleResponseSchema,
  deskExplainFileResponseSchema,
  deskListCheckpointsResponseSchema,
  deskListSchedulesResponseSchema,
  deskResolveAttentionDecisionSchema,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskRunScheduleResponseSchema,
  deskSendMessageBodySchema,
  deskSendMessageResponseSchema,
  deskSessionSnapshotSchema,
  deskSnapshotSchema,
  deskSseEvents,
  deskTopicViewSchema,
  deskWorkerActionResponseSchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
  sessionHandoffResultSchema,
  stageLoopViewSchema,
  taskMetaSchema,
  updateTopicBodySchema,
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
import {
  rewindCheckpointModeSchema,
  taskLifecycleModeSchema,
  taskTodoSchema,
} from "./v2-schemas.js";

const id = contractId;
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));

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

export const deskActionBodySchema = z.union([
  z.strictObject({
    action: z.literal("resolve_attention"),
    attentionId: id,
    decision: deskResolveAttentionDecisionSchema,
    note: z.string().trim().max(500).optional(),
  }),
  z.strictObject({ action: z.literal("hand_back_worker"), workerId: id }),
  z.strictObject({ action: z.literal("stop_worker"), workerId: id }),
  z.strictObject({
    action: z.literal("handoff_session"),
    threadId: id,
    reason: z
      .string()
      .trim()
      .max(200)
      .refine((t) => !t.includes("\0"))
      .optional(),
  }),
  z.strictObject({
    action: z.literal("update_task_meta"),
    taskId: id,
    stage: nonblankText.nullable().optional(),
    bounce: z.boolean().optional(),
    todos: z.array(taskTodoSchema).optional(),
    lifecycleMode: taskLifecycleModeSchema.optional(),
  }),
  z.strictObject({
    action: z.literal("rewind_checkpoint"),
    checkpointId: id,
    note: z
      .string()
      .trim()
      .max(300)
      .refine((t) => !t.includes("\0"))
      .optional(),
    mode: rewindCheckpointModeSchema.optional(),
    dryRun: z.boolean().optional(),
    revertMemoryIds: z.array(id).max(100).optional(),
  }),
  z.strictObject({
    action: z.literal("open_workspace"),
    topicId: id,
    path: nonblankText,
  }),
  z.strictObject({
    action: z.literal("browse_directories"),
    path: z
      .string()
      .refine((t) => !t.includes("\0"))
      .optional(),
    showHidden: z.boolean().optional(),
  }),
  deskOpenMemoryMirrorBodySchema.and(z.object({ action: z.literal("open_memory_mirror") })),
]);

export const deskMutateMemoryBodySchema = z.union([
  deskCreateMemoryBodySchema.and(z.object({ action: z.literal("create") })),
  deskUpdateMemoryBodySchema.and(z.object({ action: z.literal("update"), memoryId: id })),
  z.strictObject({ action: z.literal("delete"), memoryId: id }),
]);

export const deskMutateScheduleBodySchema = z.union([
  deskCreateScheduleBodySchema.and(z.object({ action: z.literal("create") })),
  z.strictObject({ action: z.literal("pause"), scheduleId: id }),
  z.strictObject({ action: z.literal("resume"), scheduleId: id }),
  z.strictObject({ action: z.literal("delete"), scheduleId: id }),
  z.strictObject({
    action: z.literal("run"),
    scheduleId: id,
    digestInput: z
      .string()
      .refine((t) => !t.includes("\0"))
      .optional(),
  }),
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
    json: {
      200: z.union([
        deskWorkspaceTreeResponseSchema,
        deskListCheckpointsResponseSchema,
        deskExplainFileResponseSchema,
        stageLoopViewSchema,
      ]),
      400: apiError("invalid_path", "invalid_request"),
      403: apiError("desk_meta_forbidden"),
      ...commonErrors,
      404: apiError("topic_not_found"),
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
    json: { 201: standaloneSessionSchema, ...mutationErrors, 404: apiError("topic_not_found") },
  },
  deskSession: {
    method: "GET",
    path: "/api/v1/desk/sessions/:threadId",
    request: { headers: privateHeaders, params: threadParams, body: null },
    json: { 200: deskSessionSnapshotSchema, ...commonErrors, 404: apiError("thread_not_found") },
  },
  deskSendMessage: {
    method: "POST",
    path: "/api/v1/desk/sessions/:threadId/messages",
    request: { headers: privateHeaders, params: threadParams, body: deskSendMessageBodySchema },
    json: {
      200: deskSendMessageResponseSchema,
      ...mutationErrors,
      404: apiError("thread_not_found"),
      409: apiError("thread_busy", "worker_human_taken_over", "submission_conflict"),
    },
  },
  deskAction: {
    method: "POST",
    path: "/api/v1/desk/actions",
    request: { headers: privateHeaders, params: null, body: deskActionBodySchema },
    json: {
      200: z.union([
        deskResolveAttentionResponseSchema,
        deskWorkerActionResponseSchema,
        sessionHandoffResultSchema,
        taskMetaSchema,
        deskRewindCheckpointResponseSchema,
        deskRewindCheckpointPreviewSchema,
        deskWorkspaceOpenResponseSchema,
        deskBrowseDirectoriesResponseSchema,
        deskOpenMemoryMirrorResponseSchema,
      ]),
      ...mutationErrors,
      403: apiError("desk_meta_forbidden"),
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
      ),
      409: apiError(
        "attention_not_open",
        "worker_human_taken_over",
        "topic_not_found",
        "not_taken_over",
        "handoff_not_supported",
        "worker_running",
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
    json: {
      200: z.union([memoryItemSchema, deskDeleteMemoryResponseSchema]),
      201: memoryItemSchema,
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
    json: {
      200: z.union([
        scheduleSchema,
        deskDeleteScheduleResponseSchema,
        deskRunScheduleResponseSchema,
      ]),
      201: scheduleSchema,
      ...mutationErrors,
      404: apiError("topic_not_found", "schedule_not_found"),
      409: apiError("invalid_schedule_cadence", "cross_topic_denied", "schedule_already_completed"),
    },
  },
} as const;
