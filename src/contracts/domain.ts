import { z } from "zod";

export const RUN_TIMEOUT_MS = 90_000;
export const CHAIN_TIMEOUT_MS = 360_000;
export const MAX_WORKER_RECEIPT_SUMMARY = 300;
export const contractId = z.string().min(1);
export const contractTimestamp = z.iso.datetime();
export const contractNonblankText = z.string().refine((text) => text.trim().length > 0);
export const contractCursor = z.int().nonnegative();
export const contractVersion = z.int().positive();

const id = contractId;
const timestamp = contractTimestamp;
const nonblankText = contractNonblankText;
const version = contractVersion;

export const botIdSchema = id;
export const botNameSchema = z.string().regex(/^[\p{L}\p{N}_-]{1,20}$/u);
export const botNameKey = (name: string) => name.normalize("NFKC").toLowerCase();
export const botColorSchema = z.enum(["blue", "teal", "green", "orange", "pink", "purple"]);
export const MAX_BOTS = 10;
export const MAX_BOT_INSTRUCTIONS = 2000;
export const MAX_BOT_ROLE_SUMMARY = 120;
export const MAX_BOT_MEMORY_BYTES = 4096;
const utf8Encoder = new TextEncoder();
export const utf8ByteLength = (text: string) => utf8Encoder.encode(text).length;
export const botToolIdSchema = z.enum(["write_page", "write_memory"]);
export const DEFAULT_BOT_TOOLS = ["write_page", "write_memory"] as const;
export const sessionKindSchema = z.enum(["secretary", "worker"]);
export const workerStateSchema = z.enum([
  "idle",
  "running",
  "waiting_user",
  "human_taken_over",
  "paused",
  "done",
  "stalled",
]);
export const attentionItemTypeSchema = z.enum([
  "APPROVAL_DISPATCH",
  "NEED_DECISION",
  "READY_FOR_REVIEW",
  "STALLED_OR_ERROR",
]);
export const attentionItemStatusSchema = z.enum(["open", "resolved", "dismissed"]);
export const scheduleKindSchema = z.enum(["once", "recurring"]);
export const scheduleStatusSchema = z.enum(["active", "paused", "completed"]);
export const capabilityPackIdSchema = z.enum(["topic_memory", "web_search_fetch", "topic_page_rw"]);
export const secretaryToolIdSchema = z.enum([
  "dispatch_worker",
  "stop_worker",
  "get_worker_receipt",
  "manage_schedule",
  "list_topics",
]);
export const workerToolIdSchema = z.enum([
  "write_page",
  "read_page",
  "write_memory",
  "read_topic_memory",
  "web_search",
  "web_fetch",
  "request_user_decision",
  "escalate_to_secretary",
  "record_topic_decision",
  "upsert_topic_track",
  "upsert_topic_claim",
]);
export const topicDecisionStatusSchema = z.enum(["open", "pinned", "superseded"]);
export const topicTrackStatusSchema = z.enum(["todo", "running", "blocked", "done"]);
export const topicClaimStatusSchema = z.enum(["verified", "unverified", "stale"]);
export const workerReceiptStatusSchema = z.enum([
  "done",
  "waiting_user",
  "stalled",
  "error",
  "interrupted",
]);
export const SECRETARY_TOOL_IDS = secretaryToolIdSchema.options;
export const SECRETARY_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_TOOL_IDS);
export const WORKER_TOOL_IDS = workerToolIdSchema.options;
export const V1_CAPABILITY_PACK_IDS = capabilityPackIdSchema.options;
export const botAllowedToolsSchema = z
  .array(botToolIdSchema)
  .refine((ids) => new Set(ids).size === ids.length);
export const botMemorySchema = z
  .string()
  .refine((text) => !text.includes("\0") && utf8ByteLength(text) <= MAX_BOT_MEMORY_BYTES);
export const botRoleSummarySchema = z
  .string()
  .refine((text) => !text.includes("\0") && [...text].length <= MAX_BOT_ROLE_SUMMARY);
const receiptPlainText = nonblankText.refine(
  (text) =>
    !text.includes("\0") &&
    [...text].length <= MAX_WORKER_RECEIPT_SUMMARY &&
    !/<[a-zA-Z!/][^>]*>/.test(text) &&
    !text.includes("```"),
);
export const workerReceiptSchema = z.strictObject({
  status: workerReceiptStatusSchema,
  summary: receiptPlainText,
  page_id: id.optional(),
  needs_user_input: receiptPlainText.optional(),
  blocker: receiptPlainText.optional(),
});
const botFields = {
  name: botNameSchema,
  color: botColorSchema,
  roleSummary: botRoleSummarySchema,
  instructions: z
    .string()
    .refine((text) => !text.includes("\0") && [...text].length <= MAX_BOT_INSTRUCTIONS),
  allowedTools: botAllowedToolsSchema,
};
export const botSchema = z.strictObject({ id: botIdSchema, ...botFields });
const memberIdsSchema = z
  .array(botIdSchema)
  .max(MAX_BOTS)
  .refine((ids) => new Set(ids).size === ids.length);
export const botOrderSchema = memberIdsSchema.min(1);

const messageFields = { id, text: nonblankText, createdAt: timestamp };
export const userMessageSchema = z.strictObject({ ...messageFields, author: z.literal("user") });
export const botMessageSchema = z.strictObject({
  ...messageFields,
  author: z.literal("bot"),
  botId: botIdSchema,
  runId: id,
});
export const messageSchema = z.discriminatedUnion("author", [userMessageSchema, botMessageSchema]);

export const runFailureSchema = z.enum([
  "timeout",
  "model_error",
  "model_config",
  "model_output_truncated",
  "interrupted",
  "internal_error",
  "context_overflow",
]);
export const runStatusSchema = z.enum(["running", "completed", "failed"]);
const runFields = {
  id,
  inputMessageId: id,
  botIds: botOrderSchema,
  startedAt: timestamp,
};
export const runningRunSchema = z.strictObject({
  ...runFields,
  status: z.literal(runStatusSchema.enum.running),
  activeBotId: botIdSchema.nullable(),
  handoffChainId: id,
  hop: z.int().nonnegative(),
});
export const completedRunSchema = z.strictObject({
  ...runFields,
  status: z.literal(runStatusSchema.enum.completed),
  endedAt: timestamp,
  handoffChainId: id,
  // Historical DBs created when MAX_HANDOFF_HOPS was higher may contain terminal rows above the current cap.
  hop: z.int().nonnegative(),
});
export const failedRunSchema = z.strictObject({
  ...runFields,
  status: z.literal(runStatusSchema.enum.failed),
  endedAt: timestamp,
  reason: runFailureSchema,
  handoffChainId: id,
  hop: z.int().nonnegative(),
});
export const runSchema = z.discriminatedUnion("status", [
  runningRunSchema,
  completedRunSchema,
  failedRunSchema,
]);

export const pageKindSchema = z.enum(["hub", "subpage"]);
export const pageBlockEditorSchema = z.enum(["user", "coworker"]);
export const pageBlockSuggestionStatusSchema = z.enum(["open", "accepted", "dismissed"]);

export const pageBlockSchema = z.strictObject({
  id,
  text: z.string(),
  blockVersion: version.default(1),
  lastEditedBy: pageBlockEditorSchema.default("coworker"),
  locked: z.boolean().default(false),
});
export const pageSchema = z.strictObject({
  id,
  threadId: id.nullable(),
  kind: pageKindSchema.default("hub"),
  title: z.string().default(""),
  version,
  // Array order is the committed block order.
  blocks: z.array(pageBlockSchema).min(1),
  updatedAt: timestamp,
  updatedByRunId: id.nullable(),
});
export const topicPageSchema = pageSchema.extend({ topicId: id });
export const topicSchema = z.strictObject({
  id,
  title: nonblankText.refine((text) => !text.includes("\0")),
  capabilityPackIds: z
    .array(capabilityPackIdSchema)
    .refine((ids) => new Set(ids).size === ids.length),
  autoDispatch: z.boolean(),
  memoryDoc: z.string().refine((text) => !text.includes("\0")),
  archivedAt: timestamp.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const workerSessionSchema = z.strictObject({
  id,
  name: nonblankText.refine((text) => !text.includes("\0")),
  sessionKind: z.literal("worker"),
  topicId: id,
  parentThreadId: id.nullable(),
  workerState: workerStateSchema,
  lastReceipt: workerReceiptSchema.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const secretarySessionSchema = z.strictObject({
  id,
  name: nonblankText.refine((text) => !text.includes("\0")),
  sessionKind: z.literal("secretary"),
  topicId: z.null(),
  parentThreadId: z.null(),
  workerState: z.null(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const attentionItemSchema = z.strictObject({
  id,
  type: attentionItemTypeSchema,
  status: attentionItemStatusSchema,
  topicId: id,
  workerSessionId: id.nullable(),
  pageId: id.nullable(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: timestamp,
  updatedAt: timestamp,
  resolvedAt: timestamp.nullable(),
});
export const pageCheckStateSchema = z.strictObject({
  pageId: id,
  blockId: id,
  checked: z.boolean(),
  updatedAt: timestamp,
});
export const pageAnnotationStatusSchema = z.enum(["open", "submitted", "resolved"]);
export const pageAnnotationSchema = z.strictObject({
  id,
  pageId: id,
  blockId: id,
  body: nonblankText.refine((text) => !text.includes("\0")),
  status: pageAnnotationStatusSchema,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const pageBlockRevisionSchema = z.strictObject({
  id,
  pageId: id,
  blockId: id,
  prevText: z.string(),
  nextText: z.string(),
  editedBy: pageBlockEditorSchema,
  reason: z.string(),
  runId: id.nullable(),
  createdAt: timestamp,
});
export const pageBlockSuggestionSchema = z.strictObject({
  id,
  pageId: id,
  blockId: id,
  proposedText: z.string(),
  reason: z.string(),
  status: pageBlockSuggestionStatusSchema,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const scheduleSchema = z.strictObject({
  id,
  topicId: id,
  workerSessionId: id.nullable(),
  kind: scheduleKindSchema,
  cronExpr: z.string().nullable(),
  runAt: timestamp.nullable(),
  taskPrompt: nonblankText.refine((text) => !text.includes("\0")),
  status: scheduleStatusSchema,
  lastDigestHash: z.string().nullable(),
  lastRunAt: timestamp.nullable(),
  nextRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const topicDecisionOptionSchema = z.strictObject({
  id,
  label: nonblankText,
  tradeoff: z.string().default(""),
});

export const topicDecisionSchema = z.strictObject({
  id,
  topicId: id,
  status: topicDecisionStatusSchema,
  question: nonblankText,
  chosenOptionId: id.nullable().default(null),
  decisionText: z.string().default(""),
  rationale: z.string().default(""),
  options: z.array(topicDecisionOptionSchema).max(4).default([]),
  supersededById: id.nullable().default(null),
  updatedAt: timestamp,
});

export const topicTrackSchema = z.strictObject({
  id,
  topicId: id,
  title: nonblankText,
  status: topicTrackStatusSchema,
  workerSessionId: id.nullable().default(null),
  blockerReason: z.string().nullable().default(null),
  nextAction: z.string().default(""),
  updatedAt: timestamp,
});

export const topicClaimSchema = z.strictObject({
  id,
  topicId: id,
  statement: nonblankText,
  sourceUrl: z.string().nullable().default(null),
  sourceLabel: z.string().default(""),
  status: topicClaimStatusSchema,
  checkedAt: timestamp,
});

export const topicSurfaceSnapshotSchema = z.strictObject({
  topicId: id,
  decisions: z.array(topicDecisionSchema),
  tracks: z.array(topicTrackSchema),
  claims: z.array(topicClaimSchema),
});

export const pageBlockMutationSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("replace_block"),
    expectedVersion: version,
    blockId: id,
    text: z.string(),
  }),
  z.strictObject({
    operation: z.literal("insert_block"),
    expectedVersion: version,
    afterBlockId: id.nullable(),
    text: z.string(),
  }),
  z.strictObject({
    operation: z.literal("delete_block"),
    expectedVersion: version,
    blockId: id,
  }),
]);

export const pageChangeSchema = z.discriminatedUnion("operation", [
  // Storage assigns stable page and block IDs when the creating Run completes.
  z.strictObject({ operation: z.literal("create"), blocks: z.array(z.string()).min(1) }),
  z.strictObject({
    operation: z.literal("replace_block"),
    expectedVersion: version,
    blockId: id,
    text: z.string(),
  }),
  z.strictObject({
    operation: z.literal("insert_block"),
    expectedVersion: version,
    afterBlockId: id.nullable(),
    text: z.string(),
  }),
  z.strictObject({
    operation: z.literal("delete_block"),
    expectedVersion: version,
    blockId: id,
  }),
]);

export const pageWriteResultSchema = z.discriminatedUnion("accepted", [
  z.strictObject({
    accepted: z.literal(true),
    pageId: id.optional(),
    version: version.optional(),
    blockId: id.optional(),
    blockIds: z.array(id).optional(),
  }),
  z.strictObject({
    accepted: z.literal(false),
    code: z.enum([
      "inactive_run",
      "page_exists",
      "page_not_found",
      "stale_version",
      "unknown_block",
      "cannot_delete_last_block",
      "change_already_staged",
    ]),
  }),
]);

export const memoryWriteResultSchema = z.discriminatedUnion("accepted", [
  z.strictObject({ accepted: z.literal(true) }),
  z.strictObject({
    accepted: z.literal(false),
    code: z.enum(["inactive_run", "memory_already_staged", "memory_too_large"]),
  }),
]);

export type BotId = z.infer<typeof botIdSchema>;
export type BotToolId = z.infer<typeof botToolIdSchema>;
export type Bot = z.infer<typeof botSchema>;
export type UserMessage = z.infer<typeof userMessageSchema>;
export type BotMessage = z.infer<typeof botMessageSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunningRun = z.infer<typeof runningRunSchema>;
export type CompletedRun = z.infer<typeof completedRunSchema>;
export type FailedRun = z.infer<typeof failedRunSchema>;
export type RunFailure = z.infer<typeof runFailureSchema>;
export type PageKind = z.infer<typeof pageKindSchema>;
export type PageBlockEditor = z.infer<typeof pageBlockEditorSchema>;
export type PageBlockSuggestionStatus = z.infer<typeof pageBlockSuggestionStatusSchema>;
export type PageBlock = z.infer<typeof pageBlockSchema>;
export type PageBlockRevision = z.infer<typeof pageBlockRevisionSchema>;
export type PageBlockSuggestion = z.infer<typeof pageBlockSuggestionSchema>;
export type Page = z.infer<typeof pageSchema>;
export type TopicPage = z.infer<typeof topicPageSchema>;
export type PageBlockMutation = z.infer<typeof pageBlockMutationSchema>;
export type PageChange = z.infer<typeof pageChangeSchema>;
export type PageWriteResult = z.infer<typeof pageWriteResultSchema>;
export type MemoryWriteResult = z.infer<typeof memoryWriteResultSchema>;
export type SessionKind = z.infer<typeof sessionKindSchema>;
export type WorkerState = z.infer<typeof workerStateSchema>;
export type AttentionItemType = z.infer<typeof attentionItemTypeSchema>;
export type AttentionItemStatus = z.infer<typeof attentionItemStatusSchema>;
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;
export type CapabilityPackId = z.infer<typeof capabilityPackIdSchema>;
export type SecretaryToolId = z.infer<typeof secretaryToolIdSchema>;
export type WorkerToolId = z.infer<typeof workerToolIdSchema>;
export type ToolId = SecretaryToolId | WorkerToolId;
export type WorkerReceiptStatus = z.infer<typeof workerReceiptStatusSchema>;
export type WorkerReceipt = z.infer<typeof workerReceiptSchema>;
export type Topic = z.infer<typeof topicSchema>;
export type WorkerSession = z.infer<typeof workerSessionSchema>;
export type SecretarySession = z.infer<typeof secretarySessionSchema>;
export type AttentionItem = z.infer<typeof attentionItemSchema>;
export type PageCheckState = z.infer<typeof pageCheckStateSchema>;
export type PageAnnotationStatus = z.infer<typeof pageAnnotationStatusSchema>;
export type PageAnnotation = z.infer<typeof pageAnnotationSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
export type TopicDecisionStatus = z.infer<typeof topicDecisionStatusSchema>;
export type TopicTrackStatus = z.infer<typeof topicTrackStatusSchema>;
export type TopicClaimStatus = z.infer<typeof topicClaimStatusSchema>;
export type TopicDecisionOption = z.infer<typeof topicDecisionOptionSchema>;
export type TopicDecision = z.infer<typeof topicDecisionSchema>;
export type TopicTrack = z.infer<typeof topicTrackSchema>;
export type TopicClaim = z.infer<typeof topicClaimSchema>;
export type TopicSurfaceSnapshot = z.infer<typeof topicSurfaceSnapshotSchema>;
