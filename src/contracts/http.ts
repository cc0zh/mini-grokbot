import { z } from "zod";
import { contractId, scheduleSchema, standaloneSessionSchema } from "./domain.js";
import {
  createTopicBodySchema,
  deskCreateScheduleBodySchema,
  deskCreateSessionBodySchema,
  deskDeleteScheduleResponseSchema,
  deskExplainFileResponseSchema,
  deskHandoffSessionBodySchema,
  deskListCheckpointsResponseSchema,
  deskListSchedulesResponseSchema,
  deskResolveAttentionBodySchema,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointBodySchema,
  deskRewindCheckpointResponseSchema,
  deskRunScheduleBodySchema,
  deskRunScheduleResponseSchema,
  deskSendMessageBodySchema,
  deskSendMessageResponseSchema,
  deskSessionSnapshotSchema,
  deskSnapshotSchema,
  deskSseEvents,
  deskTopicViewSchema,
  deskUpdateScheduleBodySchema,
  deskUpdateTaskMetaBodySchema,
  deskWorkerActionResponseSchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenBodySchema,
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

const id = contractId;

const apiError = <const Codes extends readonly string[]>(...codes: Codes) =>
  z.strictObject({ error: z.strictObject({ code: z.enum(codes) }) });
const commonErrors = {
  401: apiError("unauthorized"),
  500: apiError("internal_error"),
};
const threadErrors = { ...commonErrors, 404: apiError("thread_not_found") };
const privateHeaders = z.object({ authorization: z.string().regex(/^Bearer \S+$/i) });
const threadParams = z.strictObject({ threadId: id });
const mutationErrors = { 400: apiError("invalid_request"), ...commonErrors };

export const httpEndpoints = {
  deskSnapshot: {
    method: "GET",
    path: "/api/v1/desk",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: deskSnapshotSchema, ...commonErrors },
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
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: updateTopicBodySchema,
    },
    json: {
      200: deskTopicViewSchema,
      ...mutationErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskSession: {
    method: "GET",
    path: "/api/v1/desk/sessions/:threadId",
    request: { headers: privateHeaders, params: threadParams, body: null },
    json: { 200: deskSessionSnapshotSchema, ...threadErrors },
  },
  deskCreateSession: {
    method: "POST",
    path: "/api/v1/desk/sessions",
    request: { headers: privateHeaders, params: null, body: deskCreateSessionBodySchema },
    json: {
      201: standaloneSessionSchema,
      ...mutationErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskHandoffSession: {
    method: "POST",
    path: "/api/v1/desk/sessions/:threadId/handoff",
    request: {
      headers: privateHeaders,
      params: threadParams,
      body: deskHandoffSessionBodySchema,
    },
    json: {
      200: sessionHandoffResultSchema,
      ...mutationErrors,
      404: apiError("thread_not_found"),
      409: apiError("handoff_not_supported"),
    },
  },
  deskWorkspaceTree: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId/workspace/tree",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: null,
    },
    json: {
      200: deskWorkspaceTreeResponseSchema,
      ...commonErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskWorkspaceFile: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId/workspace/file",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: null,
    },
    json: {
      200: deskWorkspaceFileResponseSchema,
      400: apiError("invalid_path"),
      403: apiError("desk_meta_forbidden"),
      ...commonErrors,
      404: apiError("topic_not_found", "workspace_not_bound", "file_not_found"),
    },
  },
  deskWorkspaceOpen: {
    method: "POST",
    path: "/api/v1/desk/projects/:topicId/workspace/open",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: deskWorkspaceOpenBodySchema,
    },
    json: {
      200: deskWorkspaceOpenResponseSchema,
      ...mutationErrors,
      403: apiError("desk_meta_forbidden"),
      404: apiError("topic_not_found", "workspace_not_bound", "file_not_found"),
    },
  },
  deskListCheckpoints: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId/checkpoints",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: null,
    },
    json: {
      200: deskListCheckpointsResponseSchema,
      ...commonErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskExplainFile: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId/explain",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: null,
    },
    json: {
      200: deskExplainFileResponseSchema,
      400: apiError("invalid_path"),
      403: apiError("desk_meta_forbidden"),
      ...commonErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskRewindCheckpoint: {
    method: "POST",
    path: "/api/v1/desk/checkpoints/:checkpointId/rewind",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ checkpointId: id }),
      body: deskRewindCheckpointBodySchema,
    },
    json: {
      200: deskRewindCheckpointResponseSchema,
      ...mutationErrors,
      404: apiError("checkpoint_not_found", "workspace_not_bound", "manifest_missing"),
    },
  },
  deskStageLoopView: {
    method: "GET",
    path: "/api/v1/desk/projects/:topicId/stage-loop",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: null,
    },
    json: {
      200: stageLoopViewSchema,
      ...commonErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskUpdateTaskMeta: {
    method: "PATCH",
    path: "/api/v1/desk/tasks/:taskId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ taskId: id }),
      body: deskUpdateTaskMetaBodySchema,
    },
    json: {
      200: taskMetaSchema,
      ...mutationErrors,
      404: apiError("task_not_found"),
    },
  },
  deskListMemory: {
    method: "GET",
    path: "/api/v1/desk/memory",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: deskListMemoryResponseSchema, ...commonErrors },
  },
  deskCreateMemory: {
    method: "POST",
    path: "/api/v1/desk/memory",
    request: { headers: privateHeaders, params: null, body: deskCreateMemoryBodySchema },
    json: {
      201: memoryItemSchema,
      ...mutationErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskUpdateMemory: {
    method: "PATCH",
    path: "/api/v1/desk/memory/:memoryId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ memoryId: id }),
      body: deskUpdateMemoryBodySchema,
    },
    json: {
      200: memoryItemSchema,
      ...mutationErrors,
      404: apiError("memory_not_found"),
    },
  },
  deskDeleteMemory: {
    method: "DELETE",
    path: "/api/v1/desk/memory/:memoryId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ memoryId: id }),
      body: null,
    },
    json: {
      200: deskDeleteMemoryResponseSchema,
      ...commonErrors,
      404: apiError("memory_not_found"),
    },
  },
  deskOpenMemoryMirror: {
    method: "POST",
    path: "/api/v1/desk/memory/open-mirror",
    request: {
      headers: privateHeaders,
      params: null,
      body: deskOpenMemoryMirrorBodySchema,
    },
    json: {
      200: deskOpenMemoryMirrorResponseSchema,
      ...mutationErrors,
      404: apiError("topic_not_found", "workspace_not_bound", "file_not_found"),
    },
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
  deskResolveAttention: {
    method: "POST",
    path: "/api/v1/desk/attention/:attentionId/resolve",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ attentionId: id }),
      body: deskResolveAttentionBodySchema,
    },
    json: {
      200: deskResolveAttentionResponseSchema,
      ...mutationErrors,
      404: apiError("attention_not_found"),
      409: apiError("attention_not_open", "worker_human_taken_over", "topic_not_found"),
    },
  },
  deskHandBackWorker: {
    method: "POST",
    path: "/api/v1/desk/workers/:workerId/hand-back",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ workerId: id }),
      body: null,
    },
    json: {
      200: deskWorkerActionResponseSchema,
      ...commonErrors,
      404: apiError("worker_not_found"),
      409: apiError("not_taken_over"),
    },
  },
  deskStopWorker: {
    method: "POST",
    path: "/api/v1/desk/workers/:workerId/stop",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ workerId: id }),
      body: null,
    },
    json: {
      200: deskWorkerActionResponseSchema,
      ...commonErrors,
      404: apiError("worker_not_found"),
      409: apiError("worker_human_taken_over"),
    },
  },
  deskListSchedules: {
    method: "GET",
    path: "/api/v1/desk/schedules",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: deskListSchedulesResponseSchema, ...commonErrors },
  },
  deskCreateSchedule: {
    method: "POST",
    path: "/api/v1/desk/schedules",
    request: { headers: privateHeaders, params: null, body: deskCreateScheduleBodySchema },
    json: {
      201: scheduleSchema,
      ...mutationErrors,
      404: apiError("topic_not_found"),
      409: apiError("invalid_schedule_cadence", "cross_topic_denied"),
    },
  },
  deskUpdateSchedule: {
    method: "PATCH",
    path: "/api/v1/desk/schedules/:scheduleId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ scheduleId: id }),
      body: deskUpdateScheduleBodySchema,
    },
    json: {
      200: scheduleSchema,
      ...mutationErrors,
      404: apiError("schedule_not_found"),
      409: apiError("schedule_already_completed"),
    },
  },
  deskDeleteSchedule: {
    method: "DELETE",
    path: "/api/v1/desk/schedules/:scheduleId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ scheduleId: id }),
      body: null,
    },
    json: {
      200: deskDeleteScheduleResponseSchema,
      ...commonErrors,
      404: apiError("schedule_not_found"),
    },
  },
  deskRunScheduleNow: {
    method: "POST",
    path: "/api/v1/desk/schedules/:scheduleId/run",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ scheduleId: id }),
      body: deskRunScheduleBodySchema,
    },
    json: {
      200: deskRunScheduleResponseSchema,
      ...mutationErrors,
      404: apiError("schedule_not_found"),
    },
  },
  deskEvents: {
    method: "GET",
    path: "/api/v1/desk/events",
    request: {
      headers: privateHeaders.extend({
        "last-event-id": z.string().max(128).optional(),
      }),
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
} as const;
