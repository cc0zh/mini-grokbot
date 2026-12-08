import type { z } from "zod";
import type {
  createTopicBodySchema,
  deskApplyPageChangeBodySchema,
  deskBlockedToolAttemptSchema,
  deskCreatePageAnnotationBodySchema,
  deskCreateScheduleBodySchema,
  deskCreateTopicPageBodySchema,
  deskDeletePageResponseSchema,
  deskDeleteScheduleResponseSchema,
  deskExportPageMarkdownResponseSchema,
  deskListSchedulesResponseSchema,
  deskPageDetailSchema,
  deskPageSummarySchema,
  deskResolveAttentionBodySchema,
  deskResolveAttentionDecisionSchema,
  deskResolveAttentionResponseSchema,
  deskResolvePageSuggestionBodySchema,
  deskResolveTopicDecisionBodySchema,
  deskResolveTopicDecisionResponseSchema,
  deskReverifyTopicClaimBodySchema,
  deskReverifyTopicClaimResponseSchema,
  deskRevertPageBlockBodySchema,
  deskRunScheduleBodySchema,
  deskRunScheduleResponseSchema,
  deskRuntimeInfoSchema,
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
  deskUpdateReasonSchema,
  deskUpdateScheduleBodySchema,
  deskUserEditPageBlockBodySchema,
  deskUserMutatePageBlocksBodySchema,
  deskWorkerActionResponseSchema,
  deskWorkerSummarySchema,
  updateTopicBodySchema,
} from "./http-schemas.js";

export type DeskPageSummary = z.infer<typeof deskPageSummarySchema>;
export type DeskWorkerSummary = z.infer<typeof deskWorkerSummarySchema>;
export type DeskTopicView = z.infer<typeof deskTopicViewSchema>;
export type DeskRuntimeInfo = z.infer<typeof deskRuntimeInfoSchema>;
export type DeskSnapshot = z.infer<typeof deskSnapshotSchema>;
export type DeskSessionSnapshot = z.infer<typeof deskSessionSnapshotSchema>;
export type CreateTopicBody = z.infer<typeof createTopicBodySchema>;
export type UpdateTopicBody = z.infer<typeof updateTopicBodySchema>;
export type DeskDeletePageResponse = z.infer<typeof deskDeletePageResponseSchema>;
export type DeskExportPageMarkdownResponse = z.infer<typeof deskExportPageMarkdownResponseSchema>;
export type DeskListSchedulesResponse = z.infer<typeof deskListSchedulesResponseSchema>;
export type DeskCreateScheduleBody = z.infer<typeof deskCreateScheduleBodySchema>;
export type DeskUpdateScheduleBody = z.infer<typeof deskUpdateScheduleBodySchema>;
export type DeskDeleteScheduleResponse = z.infer<typeof deskDeleteScheduleResponseSchema>;
export type DeskRunScheduleBody = z.infer<typeof deskRunScheduleBodySchema>;
export type DeskRunScheduleResponse = z.infer<typeof deskRunScheduleResponseSchema>;
export type DeskSendMessageBody = z.infer<typeof deskSendMessageBodySchema>;
export type DeskBlockedToolAttempt = z.infer<typeof deskBlockedToolAttemptSchema>;
export type DeskSendMessageResponse = z.infer<typeof deskSendMessageResponseSchema>;
export type DeskResolveAttentionDecision = z.infer<typeof deskResolveAttentionDecisionSchema>;
export type DeskResolveAttentionBody = z.infer<typeof deskResolveAttentionBodySchema>;
export type DeskResolveAttentionResponse = z.infer<typeof deskResolveAttentionResponseSchema>;
export type DeskWorkerActionResponse = z.infer<typeof deskWorkerActionResponseSchema>;
export type DeskPageDetail = z.infer<typeof deskPageDetailSchema>;
export type DeskSetPageCheckStateBody = z.infer<typeof deskSetPageCheckStateBodySchema>;
export type DeskCreatePageAnnotationBody = z.infer<typeof deskCreatePageAnnotationBodySchema>;
export type DeskSubmitPageAnnotationsBody = z.infer<typeof deskSubmitPageAnnotationsBodySchema>;
export type DeskSubmitPageAnnotationsResponse = z.infer<
  typeof deskSubmitPageAnnotationsResponseSchema
>;
export type DeskApplyPageChangeBody = z.infer<typeof deskApplyPageChangeBodySchema>;
export type DeskCreateTopicPageBody = z.infer<typeof deskCreateTopicPageBodySchema>;
export type DeskUpdatePageMetaBody = z.infer<typeof deskUpdatePageMetaBodySchema>;
export type DeskUserEditPageBlockBody = z.infer<typeof deskUserEditPageBlockBodySchema>;
export type DeskUserMutatePageBlocksBody = z.infer<typeof deskUserMutatePageBlocksBodySchema>;
export type DeskRevertPageBlockBody = z.infer<typeof deskRevertPageBlockBodySchema>;
export type DeskResolvePageSuggestionBody = z.infer<typeof deskResolvePageSuggestionBodySchema>;
export type DeskResolveTopicDecisionBody = z.infer<typeof deskResolveTopicDecisionBodySchema>;
export type DeskResolveTopicDecisionResponse = z.infer<
  typeof deskResolveTopicDecisionResponseSchema
>;
export type DeskSupersedeTopicDecisionBody = z.infer<typeof deskSupersedeTopicDecisionBodySchema>;
export type DeskSupersedeTopicDecisionResponse = z.infer<
  typeof deskSupersedeTopicDecisionResponseSchema
>;
export type DeskTopicTrackActionBody = z.infer<typeof deskTopicTrackActionBodySchema>;
export type DeskTopicTrackActionResponse = z.infer<typeof deskTopicTrackActionResponseSchema>;
export type DeskReverifyTopicClaimBody = z.infer<typeof deskReverifyTopicClaimBodySchema>;
export type DeskReverifyTopicClaimResponse = z.infer<typeof deskReverifyTopicClaimResponseSchema>;
export type DeskUpdateReason = z.infer<typeof deskUpdateReasonSchema>;
export type DeskSseEventName = keyof typeof deskSseEvents;
export type DeskSseEvent = {
  [Name in DeskSseEventName]: {
    id: number;
    event: Name;
    data: z.infer<(typeof deskSseEvents)[Name]>;
  };
}[DeskSseEventName];
