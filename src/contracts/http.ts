import { z } from "zod";
import {
  contractId,
  pageAnnotationSchema,
  pageCheckStateSchema,
  scheduleSchema,
  topicSurfaceSnapshotSchema,
} from "./domain.js";
import {
  createTopicBodySchema,
  deskApplyPageChangeBodySchema,
  deskCreatePageAnnotationBodySchema,
  deskCreateScheduleBodySchema,
  deskCreateTopicPageBodySchema,
  deskDeletePageResponseSchema,
  deskDeleteScheduleResponseSchema,
  deskExportPageMarkdownResponseSchema,
  deskListSchedulesResponseSchema,
  deskPageDetailSchema,
  deskResolveAttentionBodySchema,
  deskResolveAttentionResponseSchema,
  deskResolvePageSuggestionBodySchema,
  deskResolveTopicDecisionBodySchema,
  deskResolveTopicDecisionResponseSchema,
  deskReverifyTopicClaimBodySchema,
  deskReverifyTopicClaimResponseSchema,
  deskRevertPageBlockBodySchema,
  deskRunScheduleBodySchema,
  deskRunScheduleResponseSchema,
  deskSendMessageBodySchema,
  deskSendMessageResponseSchema,
  deskSessionSnapshotSchema,
  deskSetPageCheckStateBodySchema,
  deskSnapshotSchema,
  deskSseEvents,
  deskSubmitPageAnnotationsBodySchema,
  deskSubmitPageAnnotationsResponseSchema,
  deskSupersedeTopicDecisionBodySchema,
  deskSupersedeTopicDecisionResponseSchema,
  deskTopicTrackActionBodySchema,
  deskTopicTrackActionResponseSchema,
  deskTopicViewSchema,
  deskUpdatePageMetaBodySchema,
  deskUpdateScheduleBodySchema,
  deskUserEditPageBlockBodySchema,
  deskUserMutatePageBlocksBodySchema,
  deskWorkerActionResponseSchema,
  updateTopicBodySchema,
} from "./http-schemas.js";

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
  deskGetPage: {
    method: "GET",
    path: "/api/v1/desk/pages/:pageId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: null,
    },
    json: {
      200: deskPageDetailSchema,
      ...commonErrors,
      404: apiError("page_not_found"),
    },
  },
  deskDeletePage: {
    method: "DELETE",
    path: "/api/v1/desk/pages/:pageId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: null,
    },
    json: {
      200: deskDeletePageResponseSchema,
      ...commonErrors,
      404: apiError("page_not_found"),
      409: apiError("cannot_delete_hub_page"),
    },
  },
  deskExportPageMarkdown: {
    method: "GET",
    path: "/api/v1/desk/pages/:pageId/export",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: null,
    },
    json: {
      200: deskExportPageMarkdownResponseSchema,
      ...commonErrors,
      404: apiError("page_not_found"),
    },
  },
  deskSetPageCheckState: {
    method: "PUT",
    path: "/api/v1/desk/pages/:pageId/checkstates/:blockId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id, blockId: id }),
      body: deskSetPageCheckStateBodySchema,
    },
    json: {
      200: pageCheckStateSchema,
      ...mutationErrors,
      404: apiError("page_not_found", "unknown_block"),
    },
  },
  deskCreatePageAnnotation: {
    method: "POST",
    path: "/api/v1/desk/pages/:pageId/annotations",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: deskCreatePageAnnotationBodySchema,
    },
    json: {
      201: pageAnnotationSchema,
      ...mutationErrors,
      404: apiError("page_not_found", "unknown_block"),
    },
  },
  deskDeletePageAnnotation: {
    method: "DELETE",
    path: "/api/v1/desk/pages/:pageId/annotations/:annotationId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id, annotationId: id }),
      body: null,
    },
    json: {
      200: z.strictObject({ id }),
      ...commonErrors,
      404: apiError("page_not_found", "annotation_not_found"),
    },
  },
  deskSubmitPageAnnotations: {
    method: "POST",
    path: "/api/v1/desk/pages/:pageId/annotations/submit",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: deskSubmitPageAnnotationsBodySchema,
    },
    json: {
      200: deskSubmitPageAnnotationsResponseSchema,
      ...mutationErrors,
      404: apiError("page_not_found"),
      409: apiError(
        "no_open_annotations",
        "thread_busy",
        "worker_human_taken_over",
        "submission_conflict",
      ),
    },
  },
  deskApplyPageChange: {
    method: "POST",
    path: "/api/v1/desk/pages/:pageId/changes",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: deskApplyPageChangeBodySchema,
    },
    json: {
      200: deskPageDetailSchema,
      ...mutationErrors,
      403: apiError("secretary_forbidden", "cross_topic_denied", "capability_not_mounted"),
      404: apiError("page_not_found", "worker_not_found", "unknown_block"),
      409: apiError("stale_version", "cannot_delete_last_block"),
    },
  },
  deskCreateTopicPage: {
    method: "POST",
    path: "/api/v1/desk/topics/:topicId/pages",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: deskCreateTopicPageBodySchema,
    },
    json: {
      201: deskPageDetailSchema,
      ...mutationErrors,
      404: apiError("topic_not_found"),
      409: apiError("hub_page_exists"),
    },
  },
  deskUpdatePageMeta: {
    method: "PATCH",
    path: "/api/v1/desk/pages/:pageId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: deskUpdatePageMetaBodySchema,
    },
    json: {
      200: deskPageDetailSchema,
      ...mutationErrors,
      404: apiError("page_not_found"),
    },
  },
  deskUserEditPageBlock: {
    method: "PATCH",
    path: "/api/v1/desk/pages/:pageId/blocks/:blockId",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id, blockId: id }),
      body: deskUserEditPageBlockBodySchema,
    },
    json: {
      200: deskPageDetailSchema,
      ...mutationErrors,
      404: apiError("page_not_found", "unknown_block"),
      409: apiError("stale_block_version"),
    },
  },
  deskUserMutatePageBlocks: {
    method: "POST",
    path: "/api/v1/desk/pages/:pageId/blocks",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id }),
      body: deskUserMutatePageBlocksBodySchema,
    },
    json: {
      200: deskPageDetailSchema,
      ...mutationErrors,
      404: apiError("page_not_found", "unknown_block"),
      409: apiError("cannot_delete_last_block", "invalid_block_order"),
    },
  },
  deskRevertPageBlock: {
    method: "POST",
    path: "/api/v1/desk/pages/:pageId/blocks/:blockId/revert",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id, blockId: id }),
      body: deskRevertPageBlockBodySchema,
    },
    json: {
      200: deskPageDetailSchema,
      ...mutationErrors,
      404: apiError("page_not_found", "unknown_block", "revision_not_found"),
    },
  },
  deskResolvePageSuggestion: {
    method: "POST",
    path: "/api/v1/desk/pages/:pageId/suggestions/:suggestionId/resolve",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ pageId: id, suggestionId: id }),
      body: deskResolvePageSuggestionBodySchema,
    },
    json: {
      200: deskPageDetailSchema,
      ...mutationErrors,
      404: apiError("page_not_found", "suggestion_not_found"),
      409: apiError("suggestion_not_open"),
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
  deskGetTopicSurface: {
    method: "GET",
    path: "/api/v1/desk/topics/:topicId/surface",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id }),
      body: null,
    },
    json: {
      200: topicSurfaceSnapshotSchema,
      ...commonErrors,
      404: apiError("topic_not_found"),
    },
  },
  deskResolveTopicDecision: {
    method: "POST",
    path: "/api/v1/desk/topics/:topicId/decisions/:decisionId/resolve",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id, decisionId: id }),
      body: deskResolveTopicDecisionBodySchema,
    },
    json: {
      200: deskResolveTopicDecisionResponseSchema,
      ...mutationErrors,
      404: apiError("topic_not_found", "decision_not_found"),
      409: apiError("decision_not_open", "invalid_option", "worker_human_taken_over"),
    },
  },
  deskSupersedeTopicDecision: {
    method: "POST",
    path: "/api/v1/desk/topics/:topicId/decisions/:decisionId/supersede",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id, decisionId: id }),
      body: deskSupersedeTopicDecisionBodySchema,
    },
    json: {
      200: deskSupersedeTopicDecisionResponseSchema,
      ...mutationErrors,
      404: apiError("topic_not_found", "decision_not_found"),
      409: apiError("decision_already_superseded", "worker_human_taken_over"),
    },
  },
  deskTopicTrackAction: {
    method: "POST",
    path: "/api/v1/desk/topics/:topicId/tracks/:trackId/action",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id, trackId: id }),
      body: deskTopicTrackActionBodySchema,
    },
    json: {
      200: deskTopicTrackActionResponseSchema,
      ...mutationErrors,
      404: apiError("topic_not_found", "track_not_found"),
      409: apiError("worker_human_taken_over"),
    },
  },
  deskReverifyTopicClaim: {
    method: "POST",
    path: "/api/v1/desk/topics/:topicId/claims/:claimId/reverify",
    request: {
      headers: privateHeaders,
      params: z.strictObject({ topicId: id, claimId: id }),
      body: deskReverifyTopicClaimBodySchema,
    },
    json: {
      200: deskReverifyTopicClaimResponseSchema,
      ...mutationErrors,
      404: apiError("topic_not_found", "claim_not_found"),
      409: apiError("worker_human_taken_over"),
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
