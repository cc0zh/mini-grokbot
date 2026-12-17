import type { z } from "zod";
import type {
  DeskCreateScheduleBody,
  DeskRunScheduleResponse,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "./desk-views.js";
import type {
  CreateTopicBody,
  DeskBlockedToolAttempt,
  DeskCreateSessionBody,
  DeskDiscardForkResponse,
  DeskForkCheckpointResponse,
  DeskHandoffSessionBody,
  DeskPromoteForkResponse,
  DeskResolveAttentionBody,
  DeskResolveAttentionResponse,
  DeskRewindCheckpointBody,
  DeskRewindCheckpointResponse,
  DeskRuntimeInfo,
  DeskSendMessageBody,
  DeskSendMessageResponse,
  DeskSseEvent,
  DeskSseEventName,
  DeskUpdateTaskMetaBody,
  DeskWorkerActionResponse,
  DeskWorkerSummary,
  UpdateTopicBody,
} from "./domain.js";
import type {
  deskDeleteScheduleResponseSchema,
  deskExplainFileResponseSchema,
  deskListCheckpointsResponseSchema,
  deskListSchedulesResponseSchema,
  deskRunScheduleBodySchema,
  deskUpdateScheduleBodySchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenBodySchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
} from "./http-schemas.js";
import type {
  DeskResolveAttentionDecision,
  DeskUpdateReason,
  ForkPromoteStrategy,
} from "./session-state.js";

export type DeskWorkspaceTreeResponse = z.infer<typeof deskWorkspaceTreeResponseSchema>;
export type DeskWorkspaceFileResponse = z.infer<typeof deskWorkspaceFileResponseSchema>;
export type DeskWorkspaceOpenBody = z.infer<typeof deskWorkspaceOpenBodySchema>;
export type DeskWorkspaceOpenResponse = z.infer<typeof deskWorkspaceOpenResponseSchema>;
export type DeskListCheckpointsResponse = z.infer<typeof deskListCheckpointsResponseSchema>;
export type DeskExplainFileResponse = z.infer<typeof deskExplainFileResponseSchema>;
export type DeskListSchedulesResponse = z.infer<typeof deskListSchedulesResponseSchema>;
export type DeskUpdateScheduleBody = z.infer<typeof deskUpdateScheduleBodySchema>;
export type DeskDeleteScheduleResponse = z.infer<typeof deskDeleteScheduleResponseSchema>;
export type DeskRunScheduleBody = z.infer<typeof deskRunScheduleBodySchema>;

export type {
  CreateTopicBody,
  DeskBlockedToolAttempt,
  DeskCreateScheduleBody,
  DeskCreateSessionBody,
  DeskDiscardForkResponse,
  DeskForkCheckpointResponse,
  DeskHandoffSessionBody,
  DeskPromoteForkResponse,
  DeskResolveAttentionBody,
  DeskResolveAttentionDecision,
  DeskResolveAttentionResponse,
  DeskRewindCheckpointBody,
  DeskRewindCheckpointResponse,
  DeskRunScheduleResponse,
  DeskRuntimeInfo,
  DeskSendMessageBody,
  DeskSendMessageResponse,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskSseEvent,
  DeskSseEventName,
  DeskTopicView,
  DeskUpdateReason,
  DeskUpdateTaskMetaBody,
  DeskWorkerActionResponse,
  DeskWorkerSummary,
  ForkPromoteStrategy,
  UpdateTopicBody,
};
