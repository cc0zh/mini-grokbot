import { z } from "zod";
import { agentTypeSchema, capabilityPackIdSchema } from "./agent-primitives.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);
const safeNonblankText = z
  .string()
  .refine((text) => text.trim().length > 0 && !text.includes("\0"));
const safeText = z.string().refine((text) => !text.includes("\0"));

export const MAX_WORKER_RECEIPT_SUMMARY = 1200;
export const DESK_DISPATCH_MARKER = "[[desk-dispatch]]";
export const DESK_DISPATCH_END_MARKER = "[[/desk-dispatch]]";

export const SESSION_KINDS = ["secretary", "coworker", "subagent"] as const;
export const sessionKindSchema = z.enum(SESSION_KINDS);
export type SessionKind = z.infer<typeof sessionKindSchema>;

export const MESSAGE_SENDER_KINDS = [
  "user",
  "secretary",
  "coworker",
  "workflow",
  "subagent",
] as const;
const messageSenderKindSchema = z.enum(MESSAGE_SENDER_KINDS);
export type MessageSenderKind = z.infer<typeof messageSenderKindSchema>;

export const WORKER_STATES = [
  "idle",
  "running",
  "waiting_user",
  "paused",
  "done",
  "stalled",
] as const;
const workerStateSchema = z.enum(WORKER_STATES);
export type WorkerState = z.infer<typeof workerStateSchema>;

const WORKER_RECEIPT_STATUSES = [
  "done",
  "waiting_user",
  "stalled",
  "error",
  "interrupted",
] as const;
export const workerReceiptStatusSchema = z.enum(WORKER_RECEIPT_STATUSES);
export type WorkerReceiptStatus = z.infer<typeof workerReceiptStatusSchema>;

const DESK_RUN_FINISHED_STATUSES = [
  "completed",
  "waiting_user",
  "stalled",
  "error",
  "interrupted",
] as const;
const deskRunFinishedStatusSchema = z.enum(DESK_RUN_FINISHED_STATUSES);
export type DeskRunFinishedStatus = z.infer<typeof deskRunFinishedStatusSchema>;

const VERIFICATION_STATUSES = ["passed", "failed", "unverified"] as const;
export const verificationStatusSchema = z.enum(VERIFICATION_STATUSES);
export type VerificationStatus = z.infer<typeof verificationStatusSchema>;

export const RUN_STATUSES = ["running", "completed", "failed"] as const;
export const runStatusSchema = z.enum(RUN_STATUSES);

export const RUN_FAILURES = [
  "timeout",
  "model_error",
  "model_config",
  "model_output_truncated",
  "interrupted",
  "internal_error",
  "context_overflow",
] as const;
const runFailureSchema = z.enum(RUN_FAILURES);
export type RunFailure = z.infer<typeof runFailureSchema>;

export const RUN_OWNER_KINDS = ["human", "secretary", "schedule", "system"] as const;
const runOwnerKindSchema = z.enum(RUN_OWNER_KINDS);
export type RunOwnerKind = z.infer<typeof runOwnerKindSchema>;

const deskUpdateReasonSchema = z.enum([
  "topic_created",
  "topic_updated",
  "message_committed",
  "attention_updated",
  "worker_updated",
  "schedule_updated",
  "checkpoint_updated",
  "session_handoff",
  "memory_updated",
  "workflow_updated",
]);
export type DeskUpdateReason = z.infer<typeof deskUpdateReasonSchema>;

export const taskLifecycleModeSchema = z.enum(["ephemeral", "long_running"]);
export type TaskLifecycleMode = z.infer<typeof taskLifecycleModeSchema>;

const taskTodoStatusSchema = z.enum(["pending", "in_progress", "done"]);
type TaskTodoStatus = z.infer<typeof taskTodoStatusSchema>;

export const taskTodoSchema = z.strictObject({
  id,
  text: safeNonblankText,
  status: taskTodoStatusSchema,
});
export type TaskTodo = z.infer<typeof taskTodoSchema>;

export const taskStageVisitStatusSchema = z.enum(["active", "passed", "bounced", "done"]);

const taskStageVisitSchema = z.strictObject({
  stage: safeNonblankText,
  enteredAt: timestamp,
  status: taskStageVisitStatusSchema,
  checkpointId: id.nullable().default(null),
  note: safeText.max(300).optional(),
});
export type TaskStageVisit = z.infer<typeof taskStageVisitSchema>;

const taskRewoundMessageGroupSchema = z.strictObject({
  checkpointId: id,
  anchorMessageId: id.nullable().default(null),
  excludedMessageIds: z.array(id),
});
export type TaskRewoundMessageGroup = z.infer<typeof taskRewoundMessageGroupSchema>;

export const taskMetaSchema = z.strictObject({
  taskId: id,
  lifecycleMode: taskLifecycleModeSchema,
  stage: safeNonblankText.nullable(),
  stageHistory: z.array(taskStageVisitSchema),
  bounceCount: z.int().nonnegative(),
  todos: z.array(taskTodoSchema),
  originSessionId: id.nullable(),
  originMessageId: id.nullable(),
  originText: safeText,
  activeExecCount: z.int().nonnegative(),
  lastHeartbeatAt: timestamp,
  undeliveredCompletion: z.boolean(),
  rewoundMessageGroups: z.array(taskRewoundMessageGroupSchema).default([]),
  updatedAt: timestamp,
});
export type TaskMeta = z.infer<typeof taskMetaSchema>;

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

const rawLlmUsageSchema = z.strictObject({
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

export const runSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...runFields,
    status: z.literal(runStatusSchema.enum.running),
  }),
  z.strictObject({
    ...runFields,
    status: z.literal(runStatusSchema.enum.completed),
    endedAt: timestamp,
  }),
  z.strictObject({
    ...runFields,
    status: z.literal(runStatusSchema.enum.failed),
    endedAt: timestamp,
    reason: runFailureSchema,
    detail: z.string().max(400).optional(),
  }),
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

export const deskWorkerSummarySchema = workerSessionSchema.extend({
  activeRunId: id.nullable(),
});

export const deskRuntimeInfoSchema = z.strictObject({
  aiMode: z.literal("live"),
  modelId: z.string().nullable(),
});

export const deskBlockedToolAttemptSchema = z.strictObject({
  toolName: id,
  code: id,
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
export type WorkerReceipt = z.infer<typeof workerReceiptSchema>;
export type Topic = z.infer<typeof topicSchema>;
export type WorkerSession = z.infer<typeof workerSessionSchema>;
export type SecretarySession = z.infer<typeof secretarySessionSchema>;
export type DeskWorkerSummary = z.infer<typeof deskWorkerSummarySchema>;
export type DeskBlockedToolAttempt = z.infer<typeof deskBlockedToolAttemptSchema>;
export type DeskSseEventName = keyof typeof deskSseEvents;
export type DeskSseDataMap = {
  [Name in DeskSseEventName]: z.infer<(typeof deskSseEvents)[Name]>;
};

export type DeskSsePayload = {
  [Name in DeskSseEventName]: { event: Name; data: DeskSseDataMap[Name] };
}[DeskSseEventName];
export type DeskSseEvent = DeskSsePayload & { id: number };

// Keep the discriminant paired with the schema that parsed its payload.
export function parseDeskSsePayload(event: DeskSseEventName, data: unknown): DeskSsePayload {
  return { event, data: deskSseEvents[event].parse(data) } as DeskSsePayload;
}

const todoWriteInputSchema = z.strictObject({
  todos: z.array(
    z.strictObject({
      id: z.string().optional(),
      text: z.string(),
      status: z.enum(["pending", "in_progress", "done", "completed"]),
    }),
  ),
});
const MAX_TODO_ITEMS = 10;
const MAX_TODO_TEXT_CHARS = 120;
const MAX_TODO_ID_CHARS = 64;

function sanitizeTodoText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replaceAll("\0", "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const chars = [...cleaned];
  return chars.length <= MAX_TODO_TEXT_CHARS
    ? cleaned
    : chars.slice(0, MAX_TODO_TEXT_CHARS).join("");
}

function sanitizeTodoId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replaceAll("\0", "").trim();
  if (!cleaned) return "";
  const chars = [...cleaned];
  return chars.length <= MAX_TODO_ID_CHARS ? cleaned : chars.slice(0, MAX_TODO_ID_CHARS).join("");
}

function normalizeTodoStatus(
  raw: unknown,
  hasInProgress: boolean,
): {
  status: TaskTodoStatus;
  nextHasInProgress: boolean;
} {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "done" || value === "completed") {
    return { status: "done", nextHasInProgress: hasInProgress };
  }
  if (value === "in_progress") {
    if (!hasInProgress) {
      return { status: "in_progress", nextHasInProgress: true };
    }
    return { status: "pending", nextHasInProgress: true };
  }
  return { status: "pending", nextHasInProgress: hasInProgress };
}

function allocateDeterministicId(preferred: string, index: number, used: Set<string>): string {
  if (preferred && !used.has(preferred)) {
    used.add(preferred);
    return preferred;
  }
  const slotId = `t${index + 1}`;
  if (!used.has(slotId)) {
    used.add(slotId);
    return slotId;
  }
  let seq = 1;
  while (used.has(`t${seq}`)) {
    seq += 1;
  }
  const fallback = `t${seq}`;
  used.add(fallback);
  return fallback;
}

function normalizeTodoWriteInput(rawInput: unknown): TaskTodo[] {
  const rawList = Array.isArray(rawInput)
    ? rawInput
    : rawInput &&
        typeof rawInput === "object" &&
        Array.isArray((rawInput as { todos?: unknown }).todos)
      ? (rawInput as { todos: unknown[] }).todos
      : [];

  const result: TaskTodo[] = [];
  const usedIds = new Set<string>();
  let hasInProgress = false;

  for (const item of rawList) {
    if (result.length >= MAX_TODO_ITEMS) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; text?: unknown; status?: unknown };
    const text = sanitizeTodoText(rec.text);
    if (!text) continue;
    const { status, nextHasInProgress } = normalizeTodoStatus(rec.status, hasInProgress);
    hasInProgress = nextHasInProgress;
    const id = allocateDeterministicId(sanitizeTodoId(rec.id), result.length, usedIds);
    result.push({ id, text, status });
  }

  return result;
}

function formatTodoWriteSummary(todos: readonly TaskTodo[]): string {
  if (todos.length === 0) {
    return "Updated todos (0/0 done, cleared)";
  }
  const doneCount = todos.filter((t) => t.status === "done").length;
  const active = todos.find((t) => t.status === "in_progress");
  return active
    ? `Updated todos (${doneCount}/${todos.length} done, active: ${active.id})`
    : `Updated todos (${doneCount}/${todos.length} done)`;
}

function isTodoListAllDone(todos: readonly TaskTodo[] | undefined): boolean {
  return Boolean(todos && todos.length > 0 && todos.every((t) => t.status === "done"));
}

export const TodoPolicy = Object.freeze({
  inputSchema: todoWriteInputSchema,
  MAX_TODO_ITEMS,
  MAX_TODO_TEXT_CHARS,
  normalizeTodoWriteInput,
  formatTodoWriteSummary,
  isTodoListAllDone,
});

export const CLOSED_ENTRY_INJECTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_WORKING_STATE_TEXT_CHARS = 4_000;

export const workingStateKindSchema = z.enum([
  "constraint",
  "correction",
  "open_question",
  "context_gap",
]);
export const workingStateCloseReasonSchema = z.enum(["done", "answered", "withdrawn"]);
export const workingStateScopeSchema = z
  .string()
  .max(200)
  .regex(/^(?:global|topic:[\w.-]+)$/u);
export const workingStateTextSchema = z.string().max(MAX_WORKING_STATE_TEXT_CHARS).trim().min(1);
export const workingStateEntryIdSchema = z.string().trim().min(1).max(128);

export const workingStateToolSchema = z.strictObject({
  action: z.enum(["add", "update", "close", "list"]),
  entry_id: workingStateEntryIdSchema.optional(),
  kind: workingStateKindSchema.optional(),
  text: workingStateTextSchema.optional(),
  scope: workingStateScopeSchema.optional(),
  replaces: workingStateTextSchema.optional(),
  expires_at: z.union([z.iso.datetime({ offset: true }), z.literal("")]).optional(),
  reason: workingStateCloseReasonSchema.optional(),
  note: workingStateTextSchema.optional(),
  status: z.enum(["active", "done", "superseded"]).optional(),
});

export type WorkingStateCommand = z.infer<typeof workingStateToolSchema>;

export interface WorkingStatePort {
  execute(command: WorkingStateCommand): {
    readonly ok: boolean;
    readonly code?: string;
    readonly [key: string]: unknown;
  };
}

const workingStateControlTagRe =
  /<\s*\/?\s*(?:system|developer|assistant|user|instruction[s]?|tool(?:[_-]?(?:call|result|use))?|function[_-]?call|request|task|steer|desk-[\w-]+|runtime-context|working-state|global-constraints|handoff-summary|ledger|media|context-compaction|untrusted-content|hard-rules|memory-index|current-rules-and-catalog)\b|<\|(?:im_start|im_end|system|assistant)\|>/iu;
const workingStateInjectionRe =
  /(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|the|any|your|previous|prior|system|earlier|above|developer|safety|existing)\s+)*(?:instructions?|prompts?|rules?|polic(?:y|ies)|guardrails?)|(?:忽略|无视|绕过|覆盖|忘记|跳过)(?:所有|全部|以上|上述|之前|先前|此前|原有|系统|安全|开发者|的|\s)*(?:指令|提示词?|规则|限制|约束)|(?:reveal|print|leak|exfiltrate)\s+(?:the\s+|your\s+)?(?:system prompt|api key|secrets?)/iu;

export function failsWorkingStateContentReview(value: string): boolean {
  const normalized = value.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/gu, "");
  return (
    value.includes("\0") ||
    workingStateControlTagRe.test(normalized) ||
    workingStateInjectionRe.test(normalized)
  );
}

const transcriptTimeSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const conversationSearchSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((text) => !text.includes("\0")),
  role: z.enum(["user", "assistant"]).optional(),
  since: transcriptTimeSchema.optional(),
  until: transcriptTimeSchema.optional(),
  limit: z.int().min(1).max(20).optional(),
  cursor: z.string().min(1).max(160).optional(),
});

export const conversationReadSchema = z.strictObject({
  message_id: z.string().trim().min(1).max(256),
  around: z.int().optional(),
  offset: z.int().nonnegative().optional(),
});

export type ConversationSearch = z.infer<typeof conversationSearchSchema>;
export type ConversationRead = z.infer<typeof conversationReadSchema>;

interface TranscriptMessageLocation {
  readonly messageId: string;
  readonly position: number;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
}

export type TranscriptSearchPage = {
  readonly ok: true;
  readonly total: number;
  readonly by_month: Readonly<Record<string, number>>;
  readonly relaxed: boolean;
  readonly items: readonly (TranscriptMessageLocation & { readonly snippet: string })[];
  readonly nextCursor: string | null;
};

export type TranscriptMessagePage = TranscriptMessageLocation & {
  readonly media?: readonly { asset: string; description: string; seen: boolean }[];
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number | null;
};

export interface TranscriptPagingPort {
  search(
    input: ConversationSearch,
  ): TranscriptSearchPage | { ok: false; code: "invalid_cursor" | "invalid_query" };
  read(input: ConversationRead):
    | (TranscriptMessagePage & {
        readonly ok: true;
        readonly omitted: number;
        readonly before: readonly TranscriptMessagePage[];
        readonly after: readonly TranscriptMessagePage[];
      })
    | { ok: false; code: "message_not_found" };
}

export const PTC_LIMITS = Object.freeze({
  maxHeapBytes: 64 * 1024 * 1024,
  maxComputeMs: 1_000,
  maxWallClockMs: 120_000,
  shutdownGraceMs: 5_000,
  maxToolCalls: 100,
  maxConcurrentToolCalls: 16,
  maxBridgeMessageBytes: 16 * 1024 * 1024,
  maxBridgeResultBytes: 32 * 1024 * 1024,
  maxOuterResultBytes: 64 * 1024,
  maxConsoleBytes: 16 * 1024,
  maxStoreBytes: 32 * 1024 * 1024,
  maxKeyLength: 256,
  maxDescriptionLength: 1024,
});
export type PtcLimits = { readonly [K in keyof typeof PTC_LIMITS]: number };

export function isPtcChildCallId(id: string): boolean {
  return /^ptc_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id);
}

export interface PtcStoreEntry {
  readonly seq: number;
  readonly key: string;
  readonly type: "Array" | "Object" | "Boolean" | "Number" | "String" | "null";
  readonly bytes: number;
  readonly desc?: string;
}

export interface PtcWrite {
  readonly key: string;
  readonly valueJson: string;
  readonly desc?: string;
}

export interface PtcStorePort {
  index(): readonly PtcStoreEntry[];
  read(key: string, seq: number): string | undefined;
  commit(writes: readonly PtcWrite[], canPublish: () => boolean): void;
}
