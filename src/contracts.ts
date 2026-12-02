import { z } from "zod";

export const RUN_TIMEOUT_MS = 90_000;
export const botIdSchema = z.enum(["chief-of-staff", "briefing-analyst"]);
export const botSchema = z.strictObject({
  id: botIdSchema,
  name: z.string().min(1),
  mention: z.string().startsWith("@").min(2),
});

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);
const cursor = z.int().nonnegative();
const version = z.int().positive();

export const botOrderSchema = z.union([
  z.tuple([botIdSchema]),
  z.tuple([botIdSchema, botIdSchema]).refine(([first, second]) => first !== second),
]);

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

export const runFailureSchema = z.enum(["timeout", "model_error", "interrupted", "internal_error"]);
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
});
export const completedRunSchema = z.strictObject({
  ...runFields,
  status: z.literal(runStatusSchema.enum.completed),
  endedAt: timestamp,
});
export const failedRunSchema = z.strictObject({
  ...runFields,
  status: z.literal(runStatusSchema.enum.failed),
  endedAt: timestamp,
  reason: runFailureSchema,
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
});

export const pageChangeSchema = z.discriminatedUnion("operation", [
  // Storage assigns stable page and block IDs when the creating Run completes.
  z.strictObject({ operation: z.literal("create"), blocks: z.array(z.string()).min(1) }),
  z.strictObject({
    operation: z.literal("replace_block"),
    expectedVersion: version,
    blockId: id,
    text: z.string(),
  }),
]);

export const pageWriteResultSchema = z.discriminatedUnion("accepted", [
  z.strictObject({ accepted: z.literal(true) }),
  z.strictObject({
    accepted: z.literal(false),
    code: z.enum([
      "forbidden",
      "inactive_run",
      "page_exists",
      "page_not_found",
      "stale_version",
      "unknown_block",
      "change_already_staged",
    ]),
  }),
]);

export const workspaceSchema = z.strictObject({
  defaultThreadId: id,
  bots: z.tuple([botSchema, botSchema]),
});
export const threadSnapshotSchema = z.strictObject({
  thread: threadSchema,
  messages: z.array(messageSchema),
  // The latest Run, including a failed Run so retry remains available after refresh.
  latestRun: runSchema.nullable(),
  page: pageSchema.nullable(),
  // Snapshot (including current drafts) and cursor come from the same DB view.
  eventCursor: cursor,
  drafts: z.array(z.strictObject({ runId: id, botId: botIdSchema, text: z.string() })),
});

export const submitRunSchema = z.union([
  z.strictObject({ submissionId: id, text: nonblankText }),
  z.strictObject({ submissionId: id, retryRunId: id }),
]);
export const submittedRunSchema = z.strictObject({ run: runSchema, input: userMessageSchema });

// Each named event uses JSON data and a positive decimal SSE id, monotonic within its thread.
// A reconnect replays events with ids strictly greater than Last-Event-ID; keepalives are comments.
export const sseEvents = {
  "run.accepted": z.strictObject({ run: runningRunSchema, input: userMessageSchema }),
  "run.bot_started": z.strictObject({ runId: id, botId: botIdSchema }),
  "run.text_delta": z.strictObject({ runId: id, botId: botIdSchema, text: z.string().min(1) }),
  "message.committed": botMessageSchema,
  // A changed page is only published with the successfully committed Run, otherwise null.
  "run.completed": z.strictObject({ run: completedRunSchema, page: pageSchema.nullable() }),
  "run.failed": failedRunSchema,
} as const;

export const mentionErrorSchema = z.enum(["missing_mention", "unknown_mention"]);
const apiError = <const Codes extends readonly string[]>(...codes: Codes) =>
  z.strictObject({ error: z.strictObject({ code: z.enum(codes) }) });
const commonErrors = {
  401: apiError("unauthorized"),
  500: apiError("internal_error"),
};
const threadErrors = { ...commonErrors, 404: apiError("thread_not_found") };
const privateHeaders = z.object({ authorization: z.string().regex(/^Bearer \S+$/i) });
const threadParams = z.strictObject({ threadId: id });

export const httpEndpoints = {
  workspace: {
    method: "GET",
    path: "/api/v1/workspace",
    request: { headers: privateHeaders, params: null, body: null },
    json: { 200: workspaceSchema, ...commonErrors },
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
      409: apiError("thread_busy", "submission_conflict", "run_not_failed"),
      422: apiError(...mentionErrorSchema.options),
    },
  },
  events: {
    method: "GET",
    path: "/api/v1/threads/:threadId/events",
    request: {
      headers: privateHeaders.extend({
        "last-event-id": z.string().regex(/^\d+$/).transform(Number).pipe(cursor).optional(),
      }),
      params: threadParams,
      body: null,
    },
    // Absent Last-Event-ID starts from 0. The connection does not own the Run's lifetime.
    sse: { 200: { contentType: "text/event-stream", events: sseEvents } },
    json: { 400: apiError("invalid_event_cursor"), ...threadErrors },
  },
} as const;

export type BotId = z.infer<typeof botIdSchema>;
export type Bot = z.infer<typeof botSchema>;
export type BotOrder = z.infer<typeof botOrderSchema>;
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
export type PageChange = z.infer<typeof pageChangeSchema>;
export type PageWriteResult = z.infer<typeof pageWriteResultSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type ThreadSnapshot = z.infer<typeof threadSnapshotSchema>;
export type SubmitRun = z.infer<typeof submitRunSchema>;
export type SubmittedRun = z.infer<typeof submittedRunSchema>;
export type SseEventName = keyof typeof sseEvents;
export type SseEvent = {
  [Name in SseEventName]: { id: number; event: Name; data: z.infer<(typeof sseEvents)[Name]> };
}[SseEventName];
