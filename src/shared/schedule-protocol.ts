import { z } from "zod";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);
const SCHEDULE_PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const scheduleKindSchema = z.enum(["once", "recurring"]);
export const scheduleStatusSchema = z.enum(["active", "paused", "completed"]);

export const scheduleSchema = z.strictObject({
  id,
  topicId: id,
  workerSessionId: id.nullable(),
  kind: scheduleKindSchema,
  cronExpr: z.string().nullable(),
  runAt: timestamp.nullable(),
  taskPrompt: nonblankText.refine((text) => !text.includes("\0")),
  workflowPresetId: z.string().min(1).nullable().default(null),
  workflowArgs: z.record(z.string(), z.unknown()).nullable().default(null),
  status: scheduleStatusSchema,
  lastDigestHash: z.string().nullable(),
  lastRunAt: timestamp.nullable(),
  nextRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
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
    workflowPresetId: z
      .string()
      .regex(SCHEDULE_PRESET_ID_RE, "presetId must match /^[a-z0-9][a-z0-9_-]{0,63}$/")
      .nullable()
      .optional(),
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

export const deskListSchedulesResponseSchema = z.strictObject({
  schedules: z.array(scheduleSchema),
});

export const deskDeleteScheduleResponseSchema = z.strictObject({
  deleted: z.literal(true),
  scheduleId: id,
});

export const deskRunScheduleResponseSchema = z.strictObject({
  schedule: scheduleSchema,
  executed: z.boolean(),
  changed: z.boolean().optional(),
  attentionCreated: z.boolean(),
  reason: z.string().optional(),
  attentionItemId: id.optional(),
  workflowRunId: id.optional(),
});

export type ScheduleKind = z.infer<typeof scheduleKindSchema>;
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
export type DeskCreateScheduleBody = z.infer<typeof deskCreateScheduleBodySchema>;
export type DeskRunScheduleResponse = z.infer<typeof deskRunScheduleResponseSchema>;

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

export type ScheduleChange = Exclude<
  z.infer<typeof deskMutateScheduleBodySchema>,
  { action: "run" }
>;
