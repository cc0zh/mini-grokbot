import { z } from "zod";
import {
  attentionItemSchema,
  botMessageSchema,
  capabilityPackIdSchema,
  contractCursor,
  contractId,
  contractNonblankText,
  contractTimestamp,
  contractVersion,
  pageAnnotationSchema,
  pageBlockMutationSchema,
  pageBlockRevisionSchema,
  pageBlockSuggestionSchema,
  pageCheckStateSchema,
  pageKindSchema,
  runSchema,
  scheduleKindSchema,
  scheduleSchema,
  secretarySessionSchema,
  sessionKindSchema,
  topicClaimSchema,
  topicDecisionSchema,
  topicPageSchema,
  topicSchema,
  topicSurfaceSnapshotSchema,
  topicTrackSchema,
  userMessageSchema,
  workerSessionSchema,
} from "./domain.js";

const id = contractId;
const timestamp = contractTimestamp;
const nonblankText = contractNonblankText;
const cursor = contractCursor;
const version = contractVersion;

export const deskPageSummarySchema = z.strictObject({
  id,
  topicId: id,
  threadId: id.nullable(),
  kind: pageKindSchema.default("hub"),
  title: nonblankText,
  version,
  updatedAt: timestamp,
  blockCount: z.int().nonnegative(),
  preview: z.string(),
});

export const deskWorkerSummarySchema = workerSessionSchema.extend({
  pageId: id.nullable(),
  activeRunId: id.nullable(),
});

export const deskTopicViewSchema = topicSchema.extend({
  workers: z.array(deskWorkerSummarySchema),
  pages: z.array(deskPageSummarySchema),
});

export const deskRuntimeInfoSchema = z.strictObject({
  aiMode: z.literal("live"),
  modelId: z.string().nullable(),
});

export const deskSnapshotSchema = z.strictObject({
  secretary: secretarySessionSchema,
  topics: z.array(deskTopicViewSchema),
  attentionItems: z.array(attentionItemSchema),
  schedules: z.array(scheduleSchema).default([]),
  runtime: deskRuntimeInfoSchema,
  eventCursor: cursor,
  eventEpoch: id,
});

export const deskSessionSnapshotSchema = z.strictObject({
  session: z.union([secretarySessionSchema, workerSessionSchema]),
  topic: topicSchema.nullable(),
  messages: z.array(z.union([userMessageSchema, botMessageSchema])),
  page: topicPageSchema.nullable(),
  attentionItems: z.array(attentionItemSchema),
  latestRun: runSchema.nullable(),
  eventCursor: cursor,
  eventEpoch: id,
});

export const createTopicBodySchema = z.strictObject({
  title: nonblankText.refine((text) => !text.includes("\0")),
  capabilityPackIds: z
    .array(capabilityPackIdSchema)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
  autoDispatch: z.boolean().optional(),
  memoryDoc: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const updateTopicBodySchema = z
  .strictObject({
    title: nonblankText.refine((text) => !text.includes("\0")).optional(),
    memoryDoc: z
      .string()
      .refine((text) => !text.includes("\0"))
      .optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined || value.memoryDoc !== undefined || value.archived !== undefined,
    { message: "at least one field is required" },
  );

export const deskDeletePageResponseSchema = z.strictObject({
  deleted: z.literal(true),
  pageId: id,
  topicId: id,
});

export const deskExportPageMarkdownResponseSchema = z.strictObject({
  pageId: id,
  title: z.string(),
  filename: z.string(),
  markdown: z.string(),
});

export const deskListSchedulesResponseSchema = z.strictObject({
  schedules: z.array(scheduleSchema),
});

export const deskCreateScheduleBodySchema = z
  .strictObject({
    topicId: id,
    workerSessionId: id.nullable().optional(),
    kind: scheduleKindSchema,
    cronExpr: z.string().trim().min(1).max(64).nullable().optional(),
    runAt: timestamp.nullable().optional(),
    taskPrompt: nonblankText.refine((text) => !text.includes("\0")),
  })
  .refine(
    (value) =>
      (value.kind === "once" && Boolean(value.runAt) && !value.cronExpr) ||
      (value.kind === "recurring" && Boolean(value.cronExpr) && !value.runAt),
    { message: "once requires runAt; recurring requires cronExpr" },
  );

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

export const deskRunScheduleResponseSchema = z.strictObject({
  schedule: scheduleSchema,
  executed: z.boolean(),
  changed: z.boolean().optional(),
  attentionCreated: z.boolean(),
  reason: z.string().optional(),
  attentionItemId: id.optional(),
});

export const deskSendMessageBodySchema = z.strictObject({
  submissionId: id,
  text: nonblankText.refine((text) => !text.includes("\0")),
  topicId: id.optional(),
});

export const deskBlockedToolAttemptSchema = z.strictObject({
  toolName: id,
  code: id,
});

export const deskSendMessageResponseSchema = z.strictObject({
  userMessage: userMessageSchema,
  assistantMessage: botMessageSchema.nullable(),
  workerSession: workerSessionSchema.nullable(),
  attentionItem: attentionItemSchema.nullable(),
  blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
});

export const deskResolveAttentionDecisionSchema = z.enum([
  "approve",
  "cancel",
  "resolve",
  "dismiss",
]);

export const deskResolveAttentionBodySchema = z.strictObject({
  decision: deskResolveAttentionDecisionSchema,
  note: z.string().trim().max(500).optional(),
});

export const deskResolveAttentionResponseSchema = z.strictObject({
  attentionItem: attentionItemSchema,
  workerSession: workerSessionSchema.nullable(),
});

export const deskWorkerActionResponseSchema = z.strictObject({
  workerSession: workerSessionSchema,
});

export const deskPageDetailSchema = topicPageSchema.extend({
  checkStates: z.array(pageCheckStateSchema),
  annotations: z.array(pageAnnotationSchema),
  revisions: z.array(pageBlockRevisionSchema).default([]),
  suggestions: z.array(pageBlockSuggestionSchema).default([]),
  lastChangedBlockIds: z.array(id),
  lastChangeSummary: z.string(),
});

export const deskCreateTopicPageBodySchema = z.strictObject({
  kind: pageKindSchema.default("subpage"),
  title: nonblankText.refine((text) => !text.includes("\0")),
  blocks: z
    .array(z.string().refine((text) => !text.includes("\0")))
    .min(1)
    .optional(),
});

export const deskUserEditPageBlockBodySchema = z
  .strictObject({
    text: z
      .string()
      .refine((text) => !text.includes("\0"))
      .optional(),
    locked: z.boolean().optional(),
    expectedBlockVersion: version.optional(),
  })
  .refine((value) => value.text !== undefined || value.locked !== undefined, {
    message: "text or locked is required",
  });

export const deskUpdatePageMetaBodySchema = z
  .strictObject({
    title: nonblankText.refine((text) => !text.includes("\0")).optional(),
    makeHub: z.literal(true).optional(),
  })
  .refine((value) => value.title !== undefined || value.makeHub === true, {
    message: "title or makeHub is required",
  });

export const deskUserMutatePageBlocksBodySchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("insert_block"),
    afterBlockId: id.nullable(),
    text: z.string().refine((text) => !text.includes("\0")),
  }),
  z.strictObject({
    operation: z.literal("delete_block"),
    blockId: id,
  }),
  z.strictObject({
    operation: z.literal("reorder_blocks"),
    orderedBlockIds: z.array(id).min(1),
  }),
]);

export const deskRevertPageBlockBodySchema = z.strictObject({
  revisionId: id.optional(),
});

export const deskResolvePageSuggestionBodySchema = z.strictObject({
  decision: z.enum(["accept", "dismiss"]),
});

export const deskSetPageCheckStateBodySchema = z.strictObject({
  checked: z.boolean(),
});

export const deskCreatePageAnnotationBodySchema = z.strictObject({
  blockId: id,
  body: nonblankText.refine((text) => !text.includes("\0")),
});

export const deskSubmitPageAnnotationsBodySchema = z.strictObject({
  submissionId: id,
});

export const deskSubmitPageAnnotationsResponseSchema = z.strictObject({
  submittedAnnotationIds: z.array(id),
  userMessage: userMessageSchema,
  assistantMessage: botMessageSchema.nullable(),
  attentionItem: attentionItemSchema.nullable(),
  blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
});

export const deskApplyPageChangeBodySchema = z.strictObject({
  workerSessionId: id,
  change: pageBlockMutationSchema,
  changeSummary: z
    .string()
    .max(160)
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskResolveTopicDecisionBodySchema = z.strictObject({
  chosenOptionId: id.optional(),
  decisionText: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
  rationale: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
  dispatchFollowup: z.boolean().optional(),
});

export const deskResolveTopicDecisionResponseSchema = z.strictObject({
  decision: topicDecisionSchema,
  surface: topicSurfaceSnapshotSchema,
  dispatchedWorkerSessionId: id.nullable(),
});

export const deskSupersedeTopicDecisionBodySchema = z.strictObject({
  question: nonblankText.refine((text) => !text.includes("\0")).optional(),
  decisionText: nonblankText.refine((text) => !text.includes("\0")),
  rationale: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
  dispatchFollowup: z.boolean().optional(),
});

export const deskSupersedeTopicDecisionResponseSchema = z.strictObject({
  supersededDecision: topicDecisionSchema,
  newDecision: topicDecisionSchema,
  surface: topicSurfaceSnapshotSchema,
  dispatchedWorkerSessionId: id.nullable(),
});

export const deskTopicTrackActionBodySchema = z.strictObject({
  action: z.enum(["run", "unblock", "mark_done"]),
  note: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskTopicTrackActionResponseSchema = z.strictObject({
  track: topicTrackSchema,
  surface: topicSurfaceSnapshotSchema,
  dispatchedWorkerSessionId: id.nullable(),
});

export const deskReverifyTopicClaimBodySchema = z.strictObject({
  note: z
    .string()
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskReverifyTopicClaimResponseSchema = z.strictObject({
  claim: topicClaimSchema,
  surface: topicSurfaceSnapshotSchema,
  dispatchedWorkerSessionId: id.nullable(),
});

export const deskUpdateReasonSchema = z.enum([
  "topic_created",
  "topic_updated",
  "message_committed",
  "attention_updated",
  "worker_updated",
  "page_updated",
  "schedule_updated",
  "surface_updated",
]);

export const deskSseEvents = {
  "desk.updated": z.strictObject({
    reason: deskUpdateReasonSchema,
    topicId: id.nullable(),
    threadId: id.nullable(),
    workerSessionId: id.nullable(),
    attentionItemId: id.nullable(),
    pageId: id.nullable(),
  }),
  "desk.run_started": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
  }),
  "desk.text_delta": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    delta: z.string().min(1),
  }),
  "desk.tool_activity": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
    phase: z.enum(["started", "finished"]),
    toolName: id,
    phrase: z.string().min(1),
    detail: z.string().nullable(),
    isError: z.boolean().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  }),
  "desk.run_finished": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
    status: z.enum(["completed", "waiting_user", "stalled", "error", "interrupted"]),
    blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
  }),
} as const;
