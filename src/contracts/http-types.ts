import type { z } from "zod";
import type {
  createTopicBodySchema,
  deskBlockedToolAttemptSchema,
  deskCreateScheduleBodySchema,
  deskCreateSessionBodySchema,
  deskDeleteScheduleResponseSchema,
  deskDiscardForkResponseSchema,
  deskExplainFileResponseSchema,
  deskForkCheckpointResponseSchema,
  deskHandoffSessionBodySchema,
  deskListCheckpointsResponseSchema,
  deskListSchedulesResponseSchema,
  deskPromoteForkResponseSchema,
  deskResolveAttentionBodySchema,
  deskResolveAttentionDecisionSchema,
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
  deskUpdateReasonSchema,
  deskUpdateScheduleBodySchema,
  deskUpdateTaskMetaBodySchema,
  deskWorkerActionResponseSchema,
  deskWorkerSummarySchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenBodySchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
  forkPromoteStrategySchema,
  updateTopicBodySchema,
} from "./http-schemas.js";

export type DeskWorkerSummary = z.infer<typeof deskWorkerSummarySchema>;
export type DeskTopicView = z.infer<typeof deskTopicViewSchema>;
export type DeskRuntimeInfo = z.infer<typeof import("./http-schemas.js").deskRuntimeInfoSchema>;
export type DeskSnapshot = z.infer<typeof deskSnapshotSchema>;
export type DeskSessionSnapshot = z.infer<typeof deskSessionSnapshotSchema>;
export type CreateTopicBody = z.infer<typeof createTopicBodySchema>;
export type UpdateTopicBody = z.infer<typeof updateTopicBodySchema>;
export type DeskCreateSessionBody = z.infer<typeof deskCreateSessionBodySchema>;
export type DeskHandoffSessionBody = z.infer<typeof deskHandoffSessionBodySchema>;
export type DeskWorkspaceTreeResponse = z.infer<typeof deskWorkspaceTreeResponseSchema>;
export type DeskWorkspaceFileResponse = z.infer<typeof deskWorkspaceFileResponseSchema>;
export type DeskWorkspaceOpenBody = z.infer<typeof deskWorkspaceOpenBodySchema>;
export type DeskWorkspaceOpenResponse = z.infer<typeof deskWorkspaceOpenResponseSchema>;
export type DeskListCheckpointsResponse = z.infer<typeof deskListCheckpointsResponseSchema>;
export type DeskExplainFileResponse = z.infer<typeof deskExplainFileResponseSchema>;
export type DeskRewindCheckpointBody = z.infer<typeof deskRewindCheckpointBodySchema>;
export type DeskRewindCheckpointResponse = z.infer<typeof deskRewindCheckpointResponseSchema>;
export type DeskUpdateTaskMetaBody = z.infer<typeof deskUpdateTaskMetaBodySchema>;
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
export type ForkPromoteStrategy = z.infer<typeof forkPromoteStrategySchema>;
export type DeskForkCheckpointResponse = z.infer<typeof deskForkCheckpointResponseSchema>;
export type DeskPromoteForkResponse = z.infer<typeof deskPromoteForkResponseSchema>;
export type DeskDiscardForkResponse = z.infer<typeof deskDiscardForkResponseSchema>;
export type DeskUpdateReason = z.infer<typeof deskUpdateReasonSchema>;
export type DeskSseEventName = keyof typeof deskSseEvents;
export type DeskSseEvent = {
  [Name in DeskSseEventName]: {
    id: number;
    event: Name;
    data: z.infer<(typeof deskSseEvents)[Name]>;
  };
}[DeskSseEventName];
