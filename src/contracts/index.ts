import { z } from "zod";

export const RUN_TIMEOUT_MS = 90_000;
export const CHAIN_TIMEOUT_MS = 360_000;
export const MAX_WORKER_RECEIPT_SUMMARY = 300;
const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);
const cursor = z.int().nonnegative();
const version = z.int().positive();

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
]);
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
export const threadBotSchema = botSchema.extend({ removed: z.literal(true).optional() });
export const botMemoryResponseSchema = z.strictObject({
  botId: botIdSchema,
  content: botMemorySchema,
  updatedAt: timestamp.nullable(),
});
const memberIdsSchema = z
  .array(botIdSchema)
  .max(MAX_BOTS)
  .refine((ids) => new Set(ids).size === ids.length);
export const botOrderSchema = memberIdsSchema.min(1);

const groupFields = { name: nonblankText, botIds: botOrderSchema };
// Soft deletion can leave an existing group without any available members.
export const groupSchema = z.strictObject({ id, name: groupFields.name, botIds: memberIdsSchema });

export const threadSchema = z.strictObject({ id, createdAt: timestamp });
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

export const pageBlockSchema = z.strictObject({ id, text: z.string() });
export const pageSchema = z.strictObject({
  id,
  threadId: id,
  version,
  // Array order is the committed block order. Text is literal, not HTML or Markdown.
  blocks: z.array(pageBlockSchema).min(1),
  updatedAt: timestamp,
  updatedByRunId: id,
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

export const workspaceSchema = z.strictObject({
  bots: z.array(botSchema),
  groups: z.array(groupSchema),
});
export const threadSnapshotSchema = z.strictObject({
  thread: threadSchema,
  name: groupFields.name,
  memberIds: memberIdsSchema,
  bots: z.array(threadBotSchema),
  messages: z.array(messageSchema),
  // The latest Run, including a failed Run so retry remains available after refresh.
  latestRun: runSchema.nullable(),
  page: pageSchema.nullable(),
  // Snapshot (including current drafts) and cursor come from the same DB view.
  eventCursor: cursor,
  eventEpoch: id,
  drafts: z.array(z.strictObject({ runId: id, botId: botIdSchema, text: z.string() })),
});

export const submitRunSchema = z.union([
  z.strictObject({ submissionId: id, text: nonblankText }),
  z.strictObject({ submissionId: id, retryRunId: id }),
]);
export const submittedRunSchema = z.strictObject({ run: runSchema, input: userMessageSchema });
export const steerRunSchema = z.strictObject({ submissionId: id, text: nonblankText });
export const steeredRunSchema = z.strictObject({ run: runSchema, message: userMessageSchema });

export const deskPageSummarySchema = z.strictObject({
  id,
  topicId: id,
  threadId: id,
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

export const deskSnapshotSchema = z.strictObject({
  secretary: secretarySessionSchema,
  topics: z.array(deskTopicViewSchema),
  attentionItems: z.array(attentionItemSchema),
  eventCursor: cursor,
  eventEpoch: id,
});

export const deskSessionSnapshotSchema = z.strictObject({
  session: z.union([secretarySessionSchema, workerSessionSchema]),
  topic: topicSchema.nullable(),
  messages: z.array(messageSchema),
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
  lastChangedBlockIds: z.array(id),
  lastChangeSummary: z.string(),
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

export const deskUpdateReasonSchema = z.enum([
  "topic_created",
  "message_committed",
  "attention_updated",
  "worker_updated",
  "page_updated",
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

// Each named event uses JSON data and a positive decimal SSE id, monotonic within its thread.
// A reconnect replays events with ids strictly greater than Last-Event-ID; keepalives are comments.
export const sseEvents = {
  "run.accepted": z.strictObject({ run: runningRunSchema, input: userMessageSchema }),
  "run.bot_started": z.strictObject({ runId: id, botId: botIdSchema }),
  "run.tool_started": z.strictObject({
    runId: id,
    botId: botIdSchema,
    toolName: id,
    phrase: z.string().min(1),
  }),
  "run.tool_finished": z.strictObject({
    runId: id,
    botId: botIdSchema,
    toolName: id,
    durationMs: z.number().int().nonnegative(),
    success: z.boolean(),
  }),
  "run.text_delta": z.strictObject({ runId: id, botId: botIdSchema, text: z.string().min(1) }),
  "message.committed": messageSchema,
  // A changed page is only published with the successfully committed Run, otherwise null.
  "run.completed": z.strictObject({
    run: completedRunSchema,
    page: pageSchema.nullable(),
    nextRun: runningRunSchema.nullable(),
  }),
  "run.failed": failedRunSchema,
} as const;

export const mentionErrorSchema = z.enum([
  "missing_mention",
  "unknown_mention",
  "multiple_mentions",
]);
const apiError = <const Codes extends readonly string[]>(...codes: Codes) =>
  z.strictObject({ error: z.strictObject({ code: z.enum(codes) }) });
const commonErrors = {
  401: apiError("unauthorized"),
  500: apiError("internal_error"),
};
const threadErrors = { ...commonErrors, 404: apiError("thread_not_found") };
const privateHeaders = z.object({ authorization: z.string().regex(/^Bearer \S+$/i) });
const threadParams = z.strictObject({ threadId: id });
const botParams = z.strictObject({ botId: botIdSchema });
const groupParams = z.strictObject({ groupId: id });
const botNotFound = { 404: apiError("bot_not_found") };
const groupNotFound = { 404: apiError("group_not_found") };
const mutationErrors = { 400: apiError("invalid_request"), ...commonErrors };

export const httpEndpoints = {
  workspace: {
    method: "GET",
    path: "/api/v1/workspace",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: workspaceSchema, ...commonErrors },
  },
  createBot: {
    method: "POST",
    path: "/api/v1/bots",
    request: {
      headers: privateHeaders,
      params: null,
      body: z.strictObject({
        ...botFields,
        roleSummary: botRoleSummarySchema.optional().default(""),
        allowedTools: botAllowedToolsSchema.optional().default([...DEFAULT_BOT_TOOLS]),
      }),
    },
    json: { 201: botSchema, ...mutationErrors, 409: apiError("bot_name_taken") },
  },
  getBotMemory: {
    method: "GET",
    path: "/api/v1/bots/:botId/memory",
    request: { headers: privateHeaders, params: botParams, body: null },
    json: { 200: botMemoryResponseSchema, ...commonErrors, ...botNotFound },
  },
  updateBotMemory: {
    method: "PUT",
    path: "/api/v1/bots/:botId/memory",
    request: {
      headers: privateHeaders,
      params: botParams,
      body: z.strictObject({ content: botMemorySchema }),
    },
    json: {
      200: botMemoryResponseSchema,
      ...mutationErrors,
      ...botNotFound,
      409: apiError("bot_busy"),
    },
  },
  updateBot: {
    method: "PATCH",
    path: "/api/v1/bots/:botId",
    request: {
      headers: privateHeaders,
      params: botParams,
      body: z
        .strictObject(botFields)
        .partial()
        .refine((data) => Object.keys(data).length > 0),
    },
    json: {
      200: botSchema,
      ...mutationErrors,
      ...botNotFound,
      409: apiError("bot_name_taken"),
    },
  },
  deleteBot: {
    method: "DELETE",
    path: "/api/v1/bots/:botId",
    request: { headers: privateHeaders, params: botParams, body: null },
    json: {
      200: z.strictObject({ id: botIdSchema }),
      ...commonErrors,
      ...botNotFound,
      409: apiError("bot_busy"),
    },
  },
  createGroup: {
    method: "POST",
    path: "/api/v1/groups",
    request: { headers: privateHeaders, params: null, body: z.strictObject(groupFields) },
    json: { 201: groupSchema, ...mutationErrors, 409: apiError("bot_unavailable") },
  },
  updateGroup: {
    method: "PATCH",
    path: "/api/v1/groups/:groupId",
    request: {
      headers: privateHeaders,
      params: groupParams,
      body: z
        .strictObject(groupFields)
        .partial()
        .refine((data) => Object.keys(data).length > 0),
    },
    json: {
      200: groupSchema,
      ...mutationErrors,
      ...groupNotFound,
      409: apiError("bot_unavailable", "thread_busy"),
    },
  },
  thread: {
    method: "GET",
    path: "/api/v1/threads/:threadId",
    request: { headers: privateHeaders, params: threadParams, body: null },
    json: { 200: threadSnapshotSchema, ...threadErrors },
  },
  submitRun: {
    method: "POST",
    path: "/api/v1/threads/:threadId/runs",
    request: { headers: privateHeaders, params: threadParams, body: submitRunSchema },
    // 202 accepts a new Run; 200 replays the same submission. Compare the exact text or retry ID.
    // A retry names a failed Run in this thread, reuses its input, and needs a new submission ID.
    json: {
      200: submittedRunSchema,
      202: submittedRunSchema,
      400: apiError("invalid_request"),
      ...commonErrors,
      404: apiError("thread_not_found", "run_not_found"),
      409: apiError(
        "thread_busy",
        "submission_conflict",
        "run_not_failed",
        "run_not_retryable",
        "bot_unavailable",
        "legacy_run_requires_resubmit",
      ),
      422: apiError(...mentionErrorSchema.options),
    },
  },
  cancelRun: {
    method: "POST",
    path: "/api/v1/threads/:threadId/runs/:runId/cancel",
    request: { headers: privateHeaders, params: threadParams.extend({ runId: id }), body: null },
    // 200 means the failure is committed; the thread is free to accept another submission.
    json: {
      200: failedRunSchema,
      ...commonErrors,
      404: apiError("thread_not_found", "run_not_found"),
      409: apiError("run_not_running"),
    },
  },
  steerRun: {
    method: "POST",
    path: "/api/v1/threads/:threadId/runs/:runId/steer",
    request: {
      headers: privateHeaders,
      params: threadParams.extend({ runId: id }),
      body: steerRunSchema,
    },
    json: {
      200: steeredRunSchema,
      400: apiError("invalid_request"),
      ...commonErrors,
      404: apiError("thread_not_found", "run_not_found"),
      409: apiError("run_not_running", "submission_conflict"),
    },
  },
  events: {
    method: "GET",
    path: "/api/v1/threads/:threadId/events",
    request: {
      headers: privateHeaders.extend({
        "last-event-id": z.string().max(128).optional(),
      }),
      params: threadParams,
      body: null,
    },
    // Absent Last-Event-ID starts from 0. The connection does not own the Run's lifetime.
    sse: { 200: { contentType: "text/event-stream", events: sseEvents } },
    json: {
      400: apiError("invalid_event_cursor"),
      409: apiError("event_cursor_reset"),
      ...threadErrors,
    },
  },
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

export type BotId = z.infer<typeof botIdSchema>;
export type BotToolId = z.infer<typeof botToolIdSchema>;
export type Bot = z.infer<typeof botSchema>;
export type BotMemoryResponse = z.infer<typeof botMemoryResponseSchema>;
export type ThreadBot = z.infer<typeof threadBotSchema>;
export type BotOrder = z.infer<typeof botOrderSchema>;
export type Group = z.infer<typeof groupSchema>;
export type CreateBot = z.infer<typeof httpEndpoints.createBot.request.body>;
export type UpdateBot = z.infer<typeof httpEndpoints.updateBot.request.body>;
export type DeleteBot = z.infer<typeof httpEndpoints.deleteBot.request.params>;
export type DeletedBot = z.infer<(typeof httpEndpoints.deleteBot.json)[200]>;
export type CreateGroup = z.infer<typeof httpEndpoints.createGroup.request.body>;
export type UpdateGroup = z.infer<typeof httpEndpoints.updateGroup.request.body>;
export type Thread = z.infer<typeof threadSchema>;
export type UserMessage = z.infer<typeof userMessageSchema>;
export type BotMessage = z.infer<typeof botMessageSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunningRun = z.infer<typeof runningRunSchema>;
export type CompletedRun = z.infer<typeof completedRunSchema>;
export type FailedRun = z.infer<typeof failedRunSchema>;
export type RunFailure = z.infer<typeof runFailureSchema>;
export type PageBlock = z.infer<typeof pageBlockSchema>;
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
export type Workspace = z.infer<typeof workspaceSchema>;
export type ThreadSnapshot = z.infer<typeof threadSnapshotSchema>;
export type SubmitRun = z.infer<typeof submitRunSchema>;
export type SubmittedRun = z.infer<typeof submittedRunSchema>;
export type SteerRun = z.infer<typeof steerRunSchema>;
export type SteeredRun = z.infer<typeof steeredRunSchema>;
export type SseEventName = keyof typeof sseEvents;
export type SseEvent = {
  [Name in SseEventName]: { id: number; event: Name; data: z.infer<(typeof sseEvents)[Name]> };
}[SseEventName];
export type DeskPageSummary = z.infer<typeof deskPageSummarySchema>;
export type DeskWorkerSummary = z.infer<typeof deskWorkerSummarySchema>;
export type DeskTopicView = z.infer<typeof deskTopicViewSchema>;
export type DeskSnapshot = z.infer<typeof deskSnapshotSchema>;
export type DeskSessionSnapshot = z.infer<typeof deskSessionSnapshotSchema>;
export type CreateTopicBody = z.infer<typeof createTopicBodySchema>;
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
export type DeskUpdateReason = z.infer<typeof deskUpdateReasonSchema>;
export type DeskSseEventName = keyof typeof deskSseEvents;
export type DeskSseEvent = {
  [Name in DeskSseEventName]: {
    id: number;
    event: Name;
    data: z.infer<(typeof deskSseEvents)[Name]>;
  };
}[DeskSseEventName];
