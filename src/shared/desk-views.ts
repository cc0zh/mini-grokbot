import { z } from "zod";
import {
  assistantMessageSchema,
  attentionItemSchema,
  contractCursor,
  contractId,
  contractTimestamp,
  deskRuntimeInfoSchema,
  deskWorkerSummarySchema,
  runSchema,
  scheduleKindSchema,
  scheduleSchema,
  secretarySessionSchema,
  topicSchema,
  userMessageSchema,
  workerSessionSchema,
} from "./domain.js";
import { publicSkillMetaSchema } from "./skill-schemas.js";
import { workflowPresetIdSchema, workflowRunSummarySchema } from "./workflow-schemas.js";
import {
  stageLoopViewSchema as baseStageLoopViewSchema,
  deskContextTelemetrySchema,
  deskTurnToolReceiptSchema,
  stageSubagentSummarySchema,
} from "./workspace-schemas.js";

const id = contractId;
const timestamp = contractTimestamp;
const cursor = contractCursor;

export const deskTopicViewSchema = topicSchema.extend({
  workers: z.array(deskWorkerSummarySchema),
  workflowRuns: z.array(workflowRunSummarySchema).default([]),
});

export const deskSnapshotSchema = z.strictObject({
  secretary: secretarySessionSchema,
  topics: z.array(deskTopicViewSchema),
  attentionItems: z.array(attentionItemSchema),
  schedules: z.array(scheduleSchema).default([]),
  runtime: deskRuntimeInfoSchema,
  supportsVision: z.boolean(),
  eventCursor: cursor,
  eventEpoch: id,
});

export const deskSessionSnapshotSchema = z.strictObject({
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

export const stageLoopViewSchema = baseStageLoopViewSchema.extend({
  workflowRuns: z.array(workflowRunSummarySchema).optional(),
});

export const deskCreateScheduleBodySchema = z
  .strictObject({
    topicId: id,
    workerSessionId: id.nullable().optional(),
    kind: scheduleKindSchema,
    cronExpr: z.string().trim().min(1).max(64).nullable().optional(),
    runAt: timestamp.nullable().optional(),
    taskPrompt: z
      .string()
      .refine((text) => !text.includes("\0"))
      .optional(),
    workflowPresetId: workflowPresetIdSchema.nullable().optional(),
    workflowArgs: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .refine(
    (value) =>
      ((value.kind === "once" && Boolean(value.runAt) && !value.cronExpr) ||
        (value.kind === "recurring" && Boolean(value.cronExpr) && !value.runAt)) &&
      (Boolean(value.taskPrompt?.trim()) || Boolean(value.workflowPresetId)),
    {
      message:
        "once requires runAt; recurring requires cronExpr; taskPrompt or workflowPresetId is required",
    },
  );

export const deskRunScheduleResponseSchema = z.strictObject({
  schedule: scheduleSchema,
  executed: z.boolean(),
  changed: z.boolean().optional(),
  attentionCreated: z.boolean(),
  reason: z.string().optional(),
  attentionItemId: id.optional(),
  workflowRunId: id.optional(),
});

export type DeskTopicView = z.infer<typeof deskTopicViewSchema>;
export type DeskSnapshot = z.infer<typeof deskSnapshotSchema>;
export type DeskSessionSnapshot = z.infer<typeof deskSessionSnapshotSchema>;
export type StageLoopView = z.infer<typeof stageLoopViewSchema>;
export type DeskCreateScheduleBody = z.infer<typeof deskCreateScheduleBodySchema>;
export type DeskRunScheduleResponse = z.infer<typeof deskRunScheduleResponseSchema>;
