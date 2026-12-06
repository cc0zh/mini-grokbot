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
  "escalate_to_secretary",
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
      409: apiError("cannot_delete_last_block"),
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
export type DeskCreateTopicPageBody = z.infer<typeof deskCreateTopicPageBodySchema>;
export type DeskUserEditPageBlockBody = z.infer<typeof deskUserEditPageBlockBodySchema>;
export type DeskUserMutatePageBlocksBody = z.infer<typeof deskUserMutatePageBlocksBodySchema>;
export type DeskRevertPageBlockBody = z.infer<typeof deskRevertPageBlockBodySchema>;
export type DeskResolvePageSuggestionBody = z.infer<typeof deskResolvePageSuggestionBodySchema>;
export type DeskUpdateReason = z.infer<typeof deskUpdateReasonSchema>;
export type DeskSseEventName = keyof typeof deskSseEvents;
export type DeskSseEvent = {
  [Name in DeskSseEventName]: {
    id: number;
    event: Name;
    data: z.infer<(typeof deskSseEvents)[Name]>;
  };
}[DeskSseEventName];
