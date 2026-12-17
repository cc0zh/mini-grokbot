import { z } from "zod";
import {
  deskCreateScheduleBodySchema,
  deskRunScheduleResponseSchema,
  deskSessionSnapshotSchema,
  deskSnapshotSchema,
  deskTopicViewSchema,
  type StageLoopView,
  stageLoopViewSchema,
} from "./desk-views.js";
import {
  contractId,
  contractNonblankText,
  createTopicBodySchema,
  deskBlockedToolAttemptSchema,
  deskCreateSessionBodySchema,
  deskDiscardForkResponseSchema,
  deskForkCheckpointResponseSchema,
  deskHandoffSessionBodySchema,
  deskPromoteForkResponseSchema,
  deskResolveAttentionBodySchema,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointBodySchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskRuntimeInfoSchema,
  deskSendMessageBodySchema,
  deskSendMessageResponseSchema,
  deskSseEvents,
  deskUpdateTaskMetaBodySchema,
  deskWorkerActionResponseSchema,
  deskWorkerSummarySchema,
  scheduleSchema,
  updateTopicBodySchema,
} from "./domain.js";
import {
  deskResolveAttentionDecisionSchema,
  deskUpdateReasonSchema,
  forkPromoteStrategySchema,
} from "./session-state.js";
import {
  checkpointSchema,
  deskContextTelemetrySchema,
  deskSnapshotFileDiffResponseSchema,
  fileExplainEntrySchema,
  sessionHandoffResultSchema,
  taskMetaSchema,
  workspaceEntrySchema,
  workspacePreviewSchema,
} from "./workspace-schemas.js";

const id = contractId;
const nonblankText = contractNonblankText;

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

export const deskListSchedulesResponseSchema = z.strictObject({
  schedules: z.array(scheduleSchema),
});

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

export {
  createTopicBodySchema,
  deskBlockedToolAttemptSchema,
  deskContextTelemetrySchema,
  deskCreateScheduleBodySchema,
  deskCreateSessionBodySchema,
  deskDiscardForkResponseSchema,
  deskForkCheckpointResponseSchema,
  deskHandoffSessionBodySchema,
  deskPromoteForkResponseSchema,
  deskResolveAttentionBodySchema,
  deskResolveAttentionDecisionSchema,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointBodySchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskRunScheduleResponseSchema,
  deskRuntimeInfoSchema,
  deskSendMessageBodySchema,
  deskSendMessageResponseSchema,
  deskSessionSnapshotSchema,
  deskSnapshotFileDiffResponseSchema,
  deskSnapshotSchema,
  deskSseEvents,
  deskTopicViewSchema,
  deskUpdateReasonSchema,
  deskUpdateTaskMetaBodySchema,
  deskWorkerActionResponseSchema,
  deskWorkerSummarySchema,
  forkPromoteStrategySchema,
  type StageLoopView,
  sessionHandoffResultSchema,
  stageLoopViewSchema,
  taskMetaSchema,
  updateTopicBodySchema,
};
