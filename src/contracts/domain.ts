import { z } from "zod";
import { taskLifecycleModeSchema, taskMetaSchema } from "./workspace-schemas.js";

declare const EPOCH_FENCE_BRAND: unique symbol;

/**
 * Compile-time branded epoch fencing token ("Make Illegal States Unrepresentable").
 * Minted only at turn admission or verified read boundaries so mid-turn mutations cannot forge epochs.
 */
export interface EpochFenceToken {
  readonly [EPOCH_FENCE_BRAND]: true;
  readonly threadId: string;
  readonly expectedEpoch: number;
}

export function mintEpochFenceToken(threadId: string, expectedEpoch: number): EpochFenceToken {
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new RangeError("EpochFenceToken requires a non-empty threadId");
  }
  if (!Number.isInteger(expectedEpoch) || expectedEpoch < 0) {
    throw new RangeError(
      `EpochFenceToken requires non-negative integer epoch (got ${expectedEpoch})`,
    );
  }
  return Object.freeze({ threadId, expectedEpoch }) as EpochFenceToken;
}

export const RUN_TIMEOUT_MS = 240_000;
export const CHAIN_TIMEOUT_MS = 360_000;
export const MAX_WORKER_RECEIPT_SUMMARY = 1200;
export const ALL_TOPICS_ID = "__all__";
export const DESK_DISPATCH_MARKER = "[[desk-dispatch]]";
export const DESK_DISPATCH_END_MARKER = "[[/desk-dispatch]]";
export const DESK_UPDATES_OPEN_TAG = "<desk-updates";
export const DESK_UPDATES_CLOSE_TAG = "</desk-updates>";
export const DESK_STEER_OPEN_TAG = "<steer>";
export const DESK_STEER_CLOSE_TAG = "</steer>";

export const runOwnerKindSchema = z.enum(["human", "secretary", "schedule", "system"]);
export type RunOwnerKind = z.infer<typeof runOwnerKindSchema>;

export const mailboxSignalKindSchema = z.enum([
  "human_turn",
  "steered_receipt",
  "parent_notice",
  "worker_dispatch",
  "worker_ask_relay",
]);
export type MailboxSignalKind = z.infer<typeof mailboxSignalKindSchema>;

export const contractId = z.string().min(1);
export const contractTimestamp = z.iso.datetime();
export const contractNonblankText = z.string().refine((text) => text.trim().length > 0);
export const contractCursor = z.int().nonnegative();
export const contractVersion = z.int().positive();

const id = contractId;
const timestamp = contractTimestamp;
const nonblankText = contractNonblankText;

const utf8Encoder = new TextEncoder();
export const utf8ByteLength = (text: string) => utf8Encoder.encode(text).length;

/** Heuristic inspired by rakazo's weighted text estimate; not a provider tokenizer. */
export function estimateTextTokens(text: string): number {
  let latin = 0;
  let other = 0;
  for (const character of text) {
    if (character <= "\x7f" || /\p{Script=Latin}/u.test(character)) latin++;
    else other++;
  }
  return Math.min(Math.ceil(latin / 3.3 + other * 1.25), utf8ByteLength(text));
}

/** Single canonical message-list token estimator shared across prompt trimming, telemetry, and compaction. */
export function estimateMessageListTokens(messages: readonly { readonly text: string }[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 6 + estimateTextTokens(msg.text);
  }
  return total;
}

export const sessionKindSchema = z.enum(["secretary", "standalone", "worker"]);
export const sessionLoopTerminalStatusSchema = z.enum([
  "completed",
  "truncated",
  "aborted",
  "error",
]);
export type SessionLoopTerminalStatus = z.infer<typeof sessionLoopTerminalStatusSchema>;

export type SessionActivityKind =
  | "turn_start"
  | "turn_end"
  | "tool_execution_start"
  | "tool_execution_update"
  | "tool_execution_end"
  | "text_start"
  | "text_delta"
  | "thinking_start"
  | "thinking_delta"
  | "toolcall_start"
  | "toolcall_delta";
export type SessionProgressCause = "model" | "text" | "tool";
export type SessionActivityType = SessionActivityKind;

export interface SessionActivityEvent {
  kind: SessionActivityKind;
  cause: SessionProgressCause;
  toolName?: string;
  toolCallId?: string;
  at: number;
}

export const workerStateSchema = z.enum([
  "idle",
  "running",
  "waiting_user",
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

export const capabilityPackIdSchema = z.enum([
  "topic_memory",
  "web_search_fetch",
  "project_fs",
  "project_exec",
]);

export const secretaryControlToolIdSchema = z.enum([
  "create_topic",
  "dispatch_worker",
  "steer_worker",
  "stop_worker",
  "get_worker_receipt",
  "session_stats",
  "session_activity",
  "session_read",
  "reply_worker_ask",
  "manage_schedule",
  "list_topics",
]);

export const secretaryToolIdSchema = z.enum([
  "create_topic",
  "dispatch_worker",
  "steer_worker",
  "stop_worker",
  "get_worker_receipt",
  "session_stats",
  "session_activity",
  "session_read",
  "inspect_receipt",
  "reply_worker_ask",
  "manage_schedule",
  "list_topics",
  "memory_search",
  "memory_upsert",
]);

export const workerToolIdSchema = z.enum([
  "memory_search",
  "memory_read",
  "memory_upsert",
  "web_search",
  "web_fetch",
  "list_project_files",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "grep_project_files",
  "find_project_files",
  "run_project_script",
  "inspect_receipt",
  "explore_mark",
  "explore_fold",
  "update_task_progress",
  "ask",
]);

export const workerReceiptStatusSchema = z.enum([
  "done",
  "waiting_user",
  "stalled",
  "error",
  "interrupted",
]);

export const SECRETARY_CONTROL_TOOL_IDS = secretaryControlToolIdSchema.options;
export const SECRETARY_CONTROL_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_CONTROL_TOOL_IDS);
export const SECRETARY_TOOL_IDS = secretaryToolIdSchema.options;
export const SECRETARY_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_TOOL_IDS);
export const WORKER_TOOL_IDS = workerToolIdSchema.options;
export const CAPABILITY_PACK_IDS = capabilityPackIdSchema.options;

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
  needs_user_input: receiptPlainText.optional(),
  blocker: receiptPlainText.optional(),
  changedFiles: z
    .array(
      z
        .string()
        .min(1)
        .max(260)
        .refine((t) => !t.includes("\0")),
    )
    .max(32)
    .optional(),
  verification: receiptPlainText.optional(),
  unverified: receiptPlainText.optional(),
});

const messageFields = { id, text: nonblankText, createdAt: timestamp };
export const userMessageSchema = z.strictObject({ ...messageFields, author: z.literal("user") });
export const assistantMessageSchema = z.strictObject({
  ...messageFields,
  author: z.literal("assistant"),
  runId: id,
});
export const messageSchema = z.discriminatedUnion("author", [
  userMessageSchema,
  assistantMessageSchema,
]);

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
  ownerKind: runOwnerKindSchema.default("system"),
  startedAt: timestamp,
};

export const runningRunSchema = z.strictObject({
  ...runFields,
  status: z.literal(runStatusSchema.enum.running),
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

export const topicSchema = z.strictObject({
  id,
  title: nonblankText.refine((text) => !text.includes("\0")),
  capabilityPackIds: z
    .array(capabilityPackIdSchema)
    .refine((ids) => new Set(ids).size === ids.length),
  autoDispatch: z.boolean(),
  memoryDoc: z
    .string()
    .refine((text) => !text.includes("\0"))
    .default(""),
  workspacePath: z
    .string()
    .refine((text) => !text.includes("\0"))
    .nullable()
    .default(null),
  stages: z
    .array(nonblankText.refine((text) => !text.includes("\0")))
    .max(16)
    .default([]),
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
  taskMeta: taskMetaSchema.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const standaloneSessionSchema = z.strictObject({
  id,
  name: nonblankText.refine((text) => !text.includes("\0")),
  sessionKind: z.literal("standalone"),
  topicId: id.nullable(),
  parentThreadId: id.nullable(),
  workerState: z.null(),
  handoffSummary: z.string().nullable().default(null),
  archivedAt: timestamp.nullable().default(null),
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
  handoffSummary: z.string().nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});

const attentionBaseFields = {
  id,
  status: attentionItemStatusSchema,
  topicId: id,
  workerSessionId: id.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  resolvedAt: timestamp.nullable(),
};

export const approvalDispatchPayloadSchema = z.strictObject({
  requestedBy: z.enum(["secretary", "schedule"]).optional(),
  task: z.string().optional(),
  taskPrompt: z.string().optional(),
  brief: z.string().optional(),
  prompt: z.string().optional(),
  stage: z.string().optional(),
  scheduleId: z.string().optional(),
  kind: scheduleKindSchema.optional(),
  digestHash: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
  lifecycleMode: taskLifecycleModeSchema.optional(),
  originSessionId: z.string().optional(),
  originMessageId: z.string().optional(),
  originText: z.string().optional(),
  summary: z.string().optional(),
});

export const needDecisionPayloadSchema = z.strictObject({
  kind: z.enum(["user_decision", "cross_topic_escalation", "once", "recurring"]).optional(),
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  question: z.string().optional(),
  needs_user_input: z.string().optional(),
  options: z.array(z.string()).optional(),
  blocker: z.string().optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  unverified: z.string().optional(),
  reason: z.string().optional(),
  targetTopicHint: z.string().optional(),
  suggestedAction: z.string().optional(),
  originalTask: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  scheduleId: z.string().optional(),
  digestHash: z.string().optional(),
  taskPrompt: z.string().optional(),
  prompt: z.string().optional(),
  task: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
});

export const readyForReviewPayloadSchema = z.strictObject({
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  needs_user_input: z.string().optional(),
  blocker: z.string().optional(),
  options: z.array(z.string()).optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  unverified: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  originalTask: z.string().optional(),
  stage: z.string().optional(),
  rewindNotice: z.string().optional(),
});

export const stalledOrErrorPayloadSchema = z.strictObject({
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  needs_user_input: z.string().optional(),
  blocker: z.string().optional(),
  options: z.array(z.string()).optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  unverified: z.string().optional(),
  originalTask: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  scheduleId: z.string().optional(),
  kind: scheduleKindSchema.optional(),
  digestHash: z.string().optional(),
  taskPrompt: z.string().optional(),
  prompt: z.string().optional(),
  task: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
});

export const attentionItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("APPROVAL_DISPATCH"),
    payload: approvalDispatchPayloadSchema,
  }),
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("NEED_DECISION"),
    payload: needDecisionPayloadSchema,
  }),
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("READY_FOR_REVIEW"),
    payload: readyForReviewPayloadSchema,
  }),
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("STALLED_OR_ERROR"),
    payload: stalledOrErrorPayloadSchema,
  }),
]);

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

export type UserMessage = z.infer<typeof userMessageSchema>;
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunningRun = z.infer<typeof runningRunSchema>;
export type CompletedRun = z.infer<typeof completedRunSchema>;
export type FailedRun = z.infer<typeof failedRunSchema>;
export type RunFailure = z.infer<typeof runFailureSchema>;
export type SessionKind = z.infer<typeof sessionKindSchema>;
export type WorkerState = z.infer<typeof workerStateSchema>;
export type AttentionItemType = z.infer<typeof attentionItemTypeSchema>;
export type AttentionItemStatus = z.infer<typeof attentionItemStatusSchema>;
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;
export type CapabilityPackId = z.infer<typeof capabilityPackIdSchema>;
export type SecretaryControlToolId = z.infer<typeof secretaryControlToolIdSchema>;
export type SecretaryToolId = z.infer<typeof secretaryToolIdSchema>;
export type WorkerToolId = z.infer<typeof workerToolIdSchema>;
export type ToolId = SecretaryToolId | WorkerToolId;
export type WorkerReceiptStatus = z.infer<typeof workerReceiptStatusSchema>;
export type WorkerReceipt = z.infer<typeof workerReceiptSchema>;
export type Topic = z.infer<typeof topicSchema>;
export type WorkerSession = z.infer<typeof workerSessionSchema>;
export type StandaloneSession = z.infer<typeof standaloneSessionSchema>;
export type SecretarySession = z.infer<typeof secretarySessionSchema>;
export type ApprovalDispatchPayload = z.infer<typeof approvalDispatchPayloadSchema>;
export type NeedDecisionPayload = z.infer<typeof needDecisionPayloadSchema>;
export type ReadyForReviewPayload = z.infer<typeof readyForReviewPayloadSchema>;
export type StalledOrErrorPayload = z.infer<typeof stalledOrErrorPayloadSchema>;
export interface AttentionPayloadMap {
  APPROVAL_DISPATCH: ApprovalDispatchPayload;
  NEED_DECISION: NeedDecisionPayload;
  READY_FOR_REVIEW: ReadyForReviewPayload;
  STALLED_OR_ERROR: StalledOrErrorPayload;
}
export type AttentionCreateInput = {
  [K in AttentionItemType]: {
    readonly type: K;
    readonly topicId: string;
    readonly workerSessionId?: string | null;
    readonly payload?: AttentionPayloadMap[K];
  };
}[AttentionItemType];
export type AttentionItem = z.infer<typeof attentionItemSchema>;
export type Schedule = z.infer<typeof scheduleSchema>;
