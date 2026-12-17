import { z } from "zod";
import { agentTypeSchema, capabilityPackIdSchema } from "./agent-primitives.js";
import { MAX_MESSAGE_ATTACHMENTS, sha256HexSchema } from "./attachment-schemas.js";
import {
  type DeskQueuedUpdateKind,
  deskResolveAttentionDecisionSchema,
  deskRunFinishedStatusSchema,
  deskUpdateReasonSchema,
  messageSenderKindSchema,
  runFailureSchema,
  runOwnerKindSchema,
  runStatusSchema,
  sessionKindSchema,
  type VerificationStatus,
  verificationStatusSchema,
  workerReceiptStatusSchema,
  workerStateSchema,
} from "./session-state.js";
import { skillNameListSchema } from "./skill-schemas.js";
import {
  checkpointFileChangeSchema,
  checkpointSchema,
  rewindCheckpointModeSchema,
  rewindThreadCutSchema,
  taskLifecycleModeSchema,
  taskMetaSchema,
  taskTodoSchema,
} from "./workspace-schemas.js";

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

export const DEFAULT_IDLE_MODEL_MS = 120_000;
export const RUN_LEASE_MS = 240_000;
export const RUN_TIMEOUT_MS = RUN_LEASE_MS;
export const RUN_MAX_TIMEOUT_MS = 900_000;
export const CHAIN_TIMEOUT_MS = 1_200_000;
export const MAX_WORKER_RECEIPT_SUMMARY = 1200;
export const ALL_TOPICS_ID = "__all__";
export const DESK_DISPATCH_MARKER = "[[desk-dispatch]]";
export const DESK_DISPATCH_END_MARKER = "[[/desk-dispatch]]";
export const DESK_UPDATES_OPEN_TAG = "<desk-updates";
export const DESK_UPDATES_CLOSE_TAG = "</desk-updates>";
export const DESK_STEER_OPEN_TAG = "<steer>";
export const DESK_STEER_CLOSE_TAG = "</steer>";

export const contractId = z.string().min(1);
export const contractTimestamp = z.iso.datetime();
export const contractNonblankText = z.string().refine((text) => text.trim().length > 0);
export const contractCursor = z.int().nonnegative();
export const contractVersion = z.int().positive();

const id = contractId;
const timestamp = contractTimestamp;
const nonblankText = contractNonblankText;

export function escapePromptData(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeXmlAttr(value: string): string {
  return escapePromptData(value).replaceAll('"', "&quot;");
}

export function wrapUntrustedContent(source: string, content: string): string {
  return `<untrusted-content source="${escapeXmlAttr(source)}">${escapePromptData(content)}</untrusted-content>`;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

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

/**
 * Single canonical message-list token estimator shared across prompt trimming, telemetry, and compaction.
 * Never counts `thinkingText` (thinking traces are strictly excluded from subsequent LLM prompt history).
 */
export function estimateMessageListTokens(messages: readonly { readonly text: string }[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 6 + estimateTextTokens(msg.text);
  }
  return total;
}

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
  | "toolcall_delta"
  | "stream_keepalive";
export type SessionProgressCause = "model" | "text" | "tool";
export type SessionActivityType = SessionActivityKind;

export interface SessionActivityEvent {
  kind: SessionActivityKind;
  cause: SessionProgressCause;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  targetKey?: string;
  observationHash?: string;
  at: number;
}

export interface DeskToolActivityEvent {
  phase: "started" | "finished";
  toolName: string;
  phrase: string;
  detail: string | null;
  isError?: boolean;
  durationMs?: number;
}

export interface TopicWorkflowBranchBrief {
  readonly branchKey: string;
  readonly label: string;
  readonly snapshotId: string;
  readonly status: string;
  readonly changedFiles: readonly string[];
}

export interface TopicWorkflowSummaryItem {
  workflowRunId: string;
  title: string;
  presetId: string | null;
  status: string;
  stoppedByUser?: boolean | undefined;
  derivedFromSnapshotId?: string | null | undefined;
  derivedFromBranchKey?: string | null | undefined;
  branches?: readonly TopicWorkflowBranchBrief[] | undefined;
}

export interface DeskQueuedUpdate {
  kind: DeskQueuedUpdateKind;
  wakeSecretary: boolean;
  targetSessionId?: string | null;
  topicId: string;
  topicTitle: string;
  workerSessionId: string | null;
  workerName: string | null;
  workflowRunId?: string | null;
  summary: string;
  report?: string;
  blocker: string | null;
  reason?: string | null;
  needsUserInput?: string | null;
  decisionOptions?: readonly string[];
  recommendedIndex?: number | null;
  askId?: string | null;
  receiptIds?: readonly string[];
  retryBudget?: number;
  checkpointId?: string | null;
  originalTask?: string;
  changedFiles?: readonly string[];
  verification?: string | null;
  verificationStatus?: VerificationStatus;
  treeVerified?: boolean;
  verifiedTreeSha256?: string | null;
  unverified?: string | null;
  timestamp: string;
}

export interface RawCheckpointRelay {
  id: string;
  stage: string | null;
  kind: string;
  intentSummary: string;
  decisionNotes: string;
  files: string[];
  createdAt: string;
}

export const attentionItemTypeSchema = z.enum([
  "APPROVAL_DISPATCH",
  "NEED_DECISION",
  "READY_FOR_REVIEW",
  "STALLED_OR_ERROR",
]);
export const attentionItemStatusSchema = z.enum(["open", "resolved", "dismissed"]);
export const scheduleKindSchema = z.enum(["once", "recurring"]);
export const scheduleStatusSchema = z.enum(["active", "paused", "completed"]);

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
  verificationStatus: verificationStatusSchema.optional(),
  treeVerified: z.boolean().optional(),
  verifiedTreeSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  unverified: receiptPlainText.optional(),
});

const messageFields = { id, text: nonblankText, createdAt: timestamp };
export const userMessageSchema = z.strictObject({
  ...messageFields,
  author: z.literal("user"),
  senderKind: messageSenderKindSchema.default("user"),
});
export const assistantMessageSchema = z.strictObject({
  ...messageFields,
  author: z.literal("assistant"),
  runId: id,
  senderKind: messageSenderKindSchema.default("coworker"),
  thinkingText: z.string().nullable().default(null),
});
export const messageSchema = z.discriminatedUnion("author", [
  userMessageSchema,
  assistantMessageSchema,
]);

export const rawLlmUsageSchema = z.strictObject({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheReadTokens: z.int().nonnegative(),
  cacheWriteTokens: z.int().nonnegative(),
});
export type RawLlmUsage = z.infer<typeof rawLlmUsageSchema>;

const runFields = {
  id,
  inputMessageId: id,
  ownerKind: runOwnerKindSchema.default("system"),
  startedAt: timestamp,
  usage: rawLlmUsageSchema.optional(),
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
  detail: z.string().max(400).optional(),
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
  archivedAt: timestamp.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});

const topicExecutorFields = {
  id,
  name: nonblankText.refine((text) => !text.includes("\0")),
  agentType: agentTypeSchema.default("general"),
  topicId: id,
  parentThreadId: id.nullable(),
  workflowRunId: id.nullable().default(null),
  workflowNodeId: id.nullable().default(null),
  dismissedAt: z.int().nonnegative().nullable().default(null),
  handoffSummary: z.string().nullable().default(null),
  workerState: workerStateSchema,
  lastReceipt: workerReceiptSchema.nullable(),
  taskMeta: taskMetaSchema.nullable().default(null),
  depth: z.int().min(0).max(2).default(1),
  activeSnapshotId: id.nullable().default(null),
  allowedPacks: z.array(capabilityPackIdSchema).nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
};

export const coworkerSessionSchema = z.strictObject({
  ...topicExecutorFields,
  sessionKind: z.literal("coworker"),
});

export const subagentSessionSchema = z.strictObject({
  ...topicExecutorFields,
  sessionKind: z.literal("subagent"),
});

export const workerSessionSchema = z.strictObject({
  ...topicExecutorFields,
  sessionKind: z.enum(["coworker", "subagent"]),
});

export const secretarySessionSchema = z.strictObject({
  id,
  name: nonblankText.refine((text) => !text.includes("\0")),
  sessionKind: z.literal("secretary"),
  agentType: z.literal("general").default("general"),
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
  agentType: agentTypeSchema.optional(),
  scheduleId: z.string().optional(),
  kind: scheduleKindSchema.optional(),
  digestHash: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
  lifecycleMode: taskLifecycleModeSchema.optional(),
  originSessionId: z.string().optional(),
  originMessageId: z.string().optional(),
  originText: z.string().optional(),
  summary: z.string().optional(),
  skills: skillNameListSchema.optional(),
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
  verificationStatus: verificationStatusSchema.optional(),
  treeVerified: z.boolean().optional(),
  verifiedTreeSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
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
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
  joinNodeId: z.string().optional(),
  candidateBranchCount: z.int().nonnegative().optional(),
});

export const readyForReviewPayloadSchema = z.strictObject({
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  needs_user_input: z.string().optional(),
  blocker: z.string().optional(),
  options: z.array(z.string()).optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  verificationStatus: verificationStatusSchema.optional(),
  treeVerified: z.boolean().optional(),
  verifiedTreeSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  unverified: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  originalTask: z.string().optional(),
  stage: z.string().optional(),
  rewindNotice: z.string().optional(),
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
  joinNodeId: z.string().optional(),
  candidateBranchCount: z.int().nonnegative().optional(),
});

export const stalledOrErrorPayloadSchema = z.strictObject({
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  needs_user_input: z.string().optional(),
  blocker: z.string().optional(),
  options: z.array(z.string()).optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  verificationStatus: verificationStatusSchema.optional(),
  treeVerified: z.boolean().optional(),
  verifiedTreeSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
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
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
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
  workflowPresetId: z.string().min(1).nullable().default(null),
  workflowArgs: z.record(z.string(), z.unknown()).nullable().default(null),
  status: scheduleStatusSchema,
  lastDigestHash: z.string().nullable(),
  lastRunAt: timestamp.nullable(),
  nextRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const deskWorkerSummarySchema = workerSessionSchema.extend({
  activeRunId: id.nullable(),
});

export const deskRuntimeInfoSchema = z.strictObject({
  aiMode: z.literal("live"),
  modelId: z.string().nullable(),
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
  workspacePath: z
    .string()
    .refine((text) => !text.includes("\0"))
    .nullable()
    .optional(),
});

export const updateTopicBodySchema = z
  .strictObject({
    title: nonblankText.refine((text) => !text.includes("\0")).optional(),
    autoDispatch: z.boolean().optional(),
    capabilityPackIds: z
      .array(capabilityPackIdSchema)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    memoryDoc: z
      .string()
      .refine((text) => !text.includes("\0"))
      .optional(),
    workspacePath: z
      .string()
      .refine((text) => !text.includes("\0"))
      .nullable()
      .optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.autoDispatch !== undefined ||
      value.capabilityPackIds !== undefined ||
      value.memoryDoc !== undefined ||
      value.workspacePath !== undefined ||
      value.archived !== undefined,
    { message: "at least one field is required" },
  );

export const deskCreateSessionBodySchema = z.strictObject({
  topicId: id,
  name: nonblankText
    .refine((text) => !text.includes("\0"))
    .max(80)
    .optional(),
  agentType: agentTypeSchema.optional(),
});

export const deskHandoffSessionBodySchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(200)
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskRewindCheckpointBodySchema = z.strictObject({
  note: z
    .string()
    .trim()
    .max(300)
    .refine((text) => !text.includes("\0"))
    .optional(),
});

export const deskRewindCheckpointResponseSchema = z.strictObject({
  rewoundTo: checkpointSchema,
  backupCheckpoint: checkpointSchema,
  rewindCheckpoint: checkpointSchema,
  restoredFiles: z.array(z.string()),
  mode: rewindCheckpointModeSchema.optional(),
  excludedMessageCount: z.int().nonnegative().optional(),
  revertedMemoryIds: z.array(id).optional(),
});

export const deskRewindCheckpointPreviewSchema = z.strictObject({
  dryRun: z.literal(true),
  targetCheckpoint: checkpointSchema,
  fileChanges: z.array(
    z.strictObject({
      path: nonblankText,
      change: z.enum(["added", "modified", "deleted"]),
    }),
  ),
  excludedMessageCount: z.int().nonnegative(),
  excludedMessageSnippets: z.array(z.string()),
  perThreadCuts: z.array(rewindThreadCutSchema).optional(),
  agentMemoriesToRevert: z.array(
    z.strictObject({
      id,
      summary: z.string(),
      createdAt: timestamp,
    }),
  ),
});

export const deskUpdateTaskMetaBodySchema = z
  .strictObject({
    stage: nonblankText
      .refine((text) => !text.includes("\0"))
      .nullable()
      .optional(),
    bounce: z.boolean().optional(),
    note: z
      .string()
      .trim()
      .max(300)
      .refine((text) => !text.includes("\0"))
      .optional(),
    todos: z.array(taskTodoSchema).optional(),
    lifecycleMode: taskLifecycleModeSchema.optional(),
  })
  .refine(
    (value) =>
      value.stage !== undefined ||
      value.bounce !== undefined ||
      value.note !== undefined ||
      value.todos !== undefined ||
      value.lifecycleMode !== undefined,
    { message: "at least one field is required" },
  );

export const deskSendMessageBodySchema = z
  .strictObject({
    submissionId: id,
    text: z.string().refine((text) => !text.includes("\0")),
    attachments: z.array(sha256HexSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
    topicId: id.optional(),
    mode: z.enum(["steer"]).optional(),
  })
  .refine(
    (body) =>
      body.text.trim().length > 0 ||
      (body.attachments !== undefined && body.attachments.length > 0),
    { message: "Either non-blank text or at least one attachment is required" },
  );

export const deskBlockedToolAttemptSchema = z.strictObject({
  toolName: id,
  code: id,
});

export const deskSendMessageResponseSchema = z.strictObject({
  userMessage: userMessageSchema,
  assistantMessage: assistantMessageSchema.nullable(),
  workerSession: workerSessionSchema.nullable(),
  attentionItem: attentionItemSchema.nullable(),
  blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
});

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

export const deskForkCheckpointResponseSchema = z.strictObject({
  forkedFromCheckpointId: id,
  snapshotId: id,
  workerSession: workerSessionSchema,
  clonedMessageCount: z.int().nonnegative(),
  promptDispatched: z.boolean(),
});

export const deskPromoteForkResponseSchema = z.strictObject({
  workerSession: workerSessionSchema,
  checkpoint: checkpointSchema,
  backupCheckpoint: checkpointSchema.nullable(),
  restoredFiles: z.array(z.string()),
  promotedMemoryIds: z.array(id),
  writeSet: z.array(checkpointFileChangeSchema),
});

export const deskDiscardForkResponseSchema = z.strictObject({
  discarded: z.literal(true),
  workerSession: workerSessionSchema,
  droppedSnapshotIds: z.array(id),
  droppedMemories: z.int().nonnegative(),
});

export const deskSseEvents = {
  "desk.updated": z.strictObject({
    reason: deskUpdateReasonSchema,
    topicId: id.nullable(),
    threadId: id.nullable(),
    workerSessionId: id.nullable(),
    attentionItemId: id.nullable(),
  }),
  "desk.run_started": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    topicId: id.nullable(),
  }),
  "desk.thinking_delta": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    delta: z.string().min(1),
    reset: z.boolean().optional(),
  }),
  "desk.text_delta": z.strictObject({
    threadId: id,
    runId: id,
    role: sessionKindSchema,
    delta: z.string().min(1),
    reset: z.boolean().optional(),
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
    status: deskRunFinishedStatusSchema,
    failureReason: runFailureSchema.optional(),
    failureDetail: z.string().max(400).optional(),
    blockedToolAttempts: z.array(deskBlockedToolAttemptSchema),
  }),
} as const;

export type UserMessage = z.infer<typeof userMessageSchema>;
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunningRun = z.infer<typeof runningRunSchema>;
export type CompletedRun = z.infer<typeof completedRunSchema>;
export type FailedRun = z.infer<typeof failedRunSchema>;
export type AttentionItemType = z.infer<typeof attentionItemTypeSchema>;
export type AttentionItemStatus = z.infer<typeof attentionItemStatusSchema>;
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;
export type ScheduleStatus = z.infer<typeof scheduleStatusSchema>;
export type WorkerReceipt = z.infer<typeof workerReceiptSchema>;
export type Topic = z.infer<typeof topicSchema>;
export type CoworkerSession = z.infer<typeof coworkerSessionSchema>;
export type SubagentSession = z.infer<typeof subagentSessionSchema>;
export type WorkerSession = z.infer<typeof workerSessionSchema>;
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
export type DeskWorkerSummary = z.infer<typeof deskWorkerSummarySchema>;
export type DeskRuntimeInfo = z.infer<typeof deskRuntimeInfoSchema>;
export type CreateTopicBody = z.infer<typeof createTopicBodySchema>;
export type UpdateTopicBody = z.infer<typeof updateTopicBodySchema>;
export type DeskCreateSessionBody = z.infer<typeof deskCreateSessionBodySchema>;
export type DeskHandoffSessionBody = z.infer<typeof deskHandoffSessionBodySchema>;
export type DeskRewindCheckpointBody = z.infer<typeof deskRewindCheckpointBodySchema>;
export type DeskRewindCheckpointResponse = z.infer<typeof deskRewindCheckpointResponseSchema>;
export type DeskUpdateTaskMetaBody = z.infer<typeof deskUpdateTaskMetaBodySchema>;
export type DeskSendMessageBody = z.infer<typeof deskSendMessageBodySchema>;
export type DeskBlockedToolAttempt = z.infer<typeof deskBlockedToolAttemptSchema>;
export type DeskSendMessageResponse = z.infer<typeof deskSendMessageResponseSchema>;
export type DeskResolveAttentionBody = z.infer<typeof deskResolveAttentionBodySchema>;
export type DeskResolveAttentionResponse = z.infer<typeof deskResolveAttentionResponseSchema>;
export type DeskWorkerActionResponse = z.infer<typeof deskWorkerActionResponseSchema>;
export type DeskForkCheckpointResponse = z.infer<typeof deskForkCheckpointResponseSchema>;
export type DeskPromoteForkResponse = z.infer<typeof deskPromoteForkResponseSchema>;
export type DeskDiscardForkResponse = z.infer<typeof deskDiscardForkResponseSchema>;
export type DeskSseEventName = keyof typeof deskSseEvents;
export type DeskSseEvent = {
  [Name in DeskSseEventName]: {
    id: number;
    event: Name;
    data: z.infer<(typeof deskSseEvents)[Name]>;
  };
}[DeskSseEventName];
