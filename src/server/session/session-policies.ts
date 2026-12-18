import { z } from "zod";
import type { AttentionItemType } from "../../shared/attention-protocol.js";
import {
  MAX_WORKER_RECEIPT_SUMMARY,
  type RunFailure,
  type SessionKind,
  type TaskTodo,
  type TaskTodoStatus,
  type WorkerReceiptStatus,
} from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import type { RewindCheckpointMode } from "../../shared/workspace-protocol.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { startUnrefTimer, type UnrefTimer } from "../infra/timers.js";
import {
  type ApprovalDispatchPayload,
  type AttentionPayloadMap,
  type NeedDecisionPayload,
  type OpaqueRoleKind,
  type ReadyForReviewPayload,
  SESSION_ENV_KEYS,
  type SessionActivityKind,
  type SessionEnvironment,
  type StalledOrErrorPayload,
} from "./session-types.js";

export function sealRoleKind(kind: SessionKind): OpaqueRoleKind {
  return kind as unknown as OpaqueRoleKind;
}

export function unsealRoleKind(roleKind: OpaqueRoleKind): SessionKind {
  return roleKind as unknown as SessionKind;
}

const MAX_CALLBACK_AUTO_RETRIES = 1;

function resolveMaxCallbackAutoRetries(env: Readonly<Record<string, string | undefined>>): number {
  return parsePositiveIntEnv(env.DESK_MAX_AUTO_RETRIES) ?? MAX_CALLBACK_AUTO_RETRIES;
}

function resolveWatchdogLimitsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): RunWatchdogLimits | undefined {
  const idleMs = parsePositiveIntEnv(env.DESK_WORKER_IDLE_MS);
  const hardMs = parsePositiveIntEnv(env.DESK_WORKER_HARD_TIMEOUT_MS);
  return {
    idleWindowMs: {
      ...(idleMs !== undefined
        ? { idle_model: idleMs, idle_text: idleMs, idle_tool: idleMs }
        : { idle_tool: 25_000 }),
    },
    ...(hardMs !== undefined
      ? { runTimeoutMs: hardMs, maxRunTimeoutMs: hardMs, chainTimeoutMs: hardMs }
      : {}),
  };
}

export function sessionEnvironment(env: NodeJS.ProcessEnv): SessionEnvironment {
  const result: SessionEnvironment = {};
  for (const key of SESSION_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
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

/**
 * Deterministic, never-throwing normalizer for coworker `todo_write` inputs.
 * Filters blank text, truncates items (<=10) & text (<=120 chars), maps "completed" -> "done",
 * assigns deterministic unique ids (t1..tN), and demotes extra "in_progress" items to "pending".
 */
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

/* 1. RewindPolicy                                                            */
/* -------------------------------------------------------------------------- */

type RewindPlan = {
  readonly mode: RewindCheckpointMode;
  readonly restoreFiles: boolean;
  readonly cutContext: boolean;
  readonly resetWorkerState: boolean;
  readonly dismissReview: boolean;
  readonly bounceTaskMeta: boolean;
  readonly appendRewindNotice: boolean;
  readonly clearHandoffPastCut: boolean;
};

function resolveRewindPlan(mode: RewindCheckpointMode): RewindPlan {
  if (mode === "files_only") {
    return Object.freeze({
      mode,
      restoreFiles: true,
      cutContext: false,
      resetWorkerState: false,
      dismissReview: false,
      bounceTaskMeta: false,
      appendRewindNotice: true,
      clearHandoffPastCut: false,
    });
  }
  return Object.freeze({
    mode,
    restoreFiles: true,
    cutContext: true,
    resetWorkerState: true,
    dismissReview: true,
    bounceTaskMeta: true,
    appendRewindNotice: true,
    clearHandoffPastCut: true,
  });
}

export const RewindPolicy = Object.freeze({
  resolvePlan: resolveRewindPlan,
});

/* -------------------------------------------------------------------------- */
/* 2. CompactionPolicy                                                        */
/* -------------------------------------------------------------------------- */

const OUTPUT_RESERVE_TOKENS = 4096;
const PROMPT_SAFETY_MARGIN_TOKENS = 128;
const HISTORY_CHUNK_SIZE = 8;
const DEFAULT_SESSION_ROLL_TOKENS = 120_000;
const DEFAULT_KEEP_RECENT_TOKENS = 20_000;
const SMALL_WINDOW_ROLL_RATIO = 0.8;
const MESSAGE_FRAMING_OVERHEAD_TOKENS = 6;

function estimateMessageTokens(input: string | { text: string } | { content: string }): number {
  if (typeof input === "string") {
    return estimateTextTokens(input);
  }
  const text = "text" in input ? input.text : input.content;
  return MESSAGE_FRAMING_OVERHEAD_TOKENS + estimateTextTokens(text);
}

function estimateMessagesTokens(
  messages: readonly (string | { text: string } | { content: string })[],
): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

function computeHistoryBudgetTokens(input: {
  contextWindow: number;
  baseOverheadTokens: number;
  outputReserveTokens?: number;
  safetyMarginTokens?: number;
  overrideTokens?: number;
}): number {
  if (input.overrideTokens !== undefined) {
    return Math.max(0, input.overrideTokens);
  }
  const reserve = input.outputReserveTokens ?? OUTPUT_RESERVE_TOKENS;
  const margin = input.safetyMarginTokens ?? PROMPT_SAFETY_MARGIN_TOKENS;
  return Math.max(0, input.contextWindow - reserve - input.baseOverheadTokens - margin);
}

function selectChunkAlignedHistoryStart(
  tokenCosts: readonly number[],
  budgetTokens: number,
  chunkSize = HISTORY_CHUNK_SIZE,
): number {
  const safeChunk = Math.max(1, chunkSize);
  const totalMessages = tokenCosts.length;
  if (budgetTokens <= 0) return totalMessages;

  let totalTokens = 0;
  for (const cost of tokenCosts) totalTokens += cost;
  if (totalTokens <= budgetTokens) return 0;

  let suffixTokens = 0;
  let fitStart = totalMessages;
  for (let i = totalMessages - 1; i >= 0; i -= 1) {
    const cost = tokenCosts[i] ?? 0;
    if (suffixTokens + cost > budgetTokens) break;
    suffixTokens += cost;
    fitStart = i;
  }
  const chunkAligned = Math.ceil(fitStart / safeChunk) * safeChunk;
  return chunkAligned < totalMessages ? chunkAligned : fitStart;
}

function resolveEffectiveRollThreshold(input: {
  readonly configuredThreshold?: number | undefined;
  readonly contextWindow?: number | undefined;
}): number {
  if (input.configuredThreshold !== undefined && input.configuredThreshold > 0) {
    return Math.trunc(input.configuredThreshold);
  }
  if (input.contextWindow !== undefined && input.contextWindow > 0) {
    return Math.max(
      1,
      Math.min(
        DEFAULT_SESSION_ROLL_TOKENS,
        Math.floor(input.contextWindow * SMALL_WINDOW_ROLL_RATIO),
      ),
    );
  }
  return DEFAULT_SESSION_ROLL_TOKENS;
}

function selectHandoffCutIndex(input: {
  readonly messages: readonly { readonly author: "user" | "assistant" }[];
  readonly tokensPerMessage: readonly number[];
  readonly keepRecentTokens?: number | undefined;
  readonly force?: boolean | undefined;
}): number {
  const total = input.messages.length;
  if (total === 0) return 0;
  if (input.force) return total;
  const keepBudget = Math.max(0, input.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
  if (keepBudget === 0) return total;

  const groupStarts: number[] = [];
  for (let i = 0; i < total; i += 1) {
    if (i === 0 || input.messages[i]?.author === "user") {
      groupStarts.push(i);
    }
  }
  if (groupStarts.length <= 1) {
    let singleGroupTokens = 0;
    for (let i = 0; i < total; i += 1) {
      singleGroupTokens += Math.max(0, input.tokensPerMessage[i] ?? 0);
    }
    return singleGroupTokens > keepBudget ? total : 0;
  }
  let keptTokens = 0;
  let cutIdx = groupStarts.at(-1) ?? 0;
  for (let g = groupStarts.length - 1; g >= 0; g -= 1) {
    const start = groupStarts[g] ?? 0;
    const end = g + 1 < groupStarts.length ? (groupStarts[g + 1] ?? total) : total;
    let groupTokens = 0;
    for (let i = start; i < end; i += 1) {
      groupTokens += Math.max(0, input.tokensPerMessage[i] ?? 0);
    }
    if (g < groupStarts.length - 1 && keptTokens + groupTokens > keepBudget) {
      break;
    }
    keptTokens += groupTokens;
    cutIdx = start;
  }
  return cutIdx;
}

function selectNativeMessageTailStart(
  messages: readonly { readonly role: string }[],
  tokensPerMessage: readonly number[],
  keepRecentTokens = DEFAULT_KEEP_RECENT_TOKENS,
): number {
  const total = messages.length;
  if (total === 0) return 0;
  const groupStarts: number[] = [];
  for (let i = 0; i < total; i += 1) {
    const role = messages[i]?.role;
    if (i === 0 || role === "user" || (role === "assistant" && messages[i - 1]?.role !== "user")) {
      groupStarts.push(i);
    }
  }
  let keptTokens = 0;
  let cutStart = groupStarts.at(-1) ?? 0;
  for (let g = groupStarts.length - 1; g >= 0; g -= 1) {
    const start = groupStarts[g] ?? 0;
    const end = g + 1 < groupStarts.length ? (groupStarts[g + 1] ?? total) : total;
    let groupTokens = 0;
    for (let i = start; i < end; i += 1) {
      groupTokens += Math.max(0, tokensPerMessage[i] ?? 0);
    }
    if (g < groupStarts.length - 1 && keptTokens + groupTokens > keepRecentTokens) {
      break;
    }
    keptTokens += groupTokens;
    cutStart = start;
  }
  return cutStart;
}

function shouldRollHandoff(input: {
  estimatedTokens: number;
  thresholdTokens?: number;
  force?: boolean;
  contextOverflow?: boolean;
}): boolean {
  if (input.force || input.contextOverflow) return true;
  const threshold = input.thresholdTokens ?? DEFAULT_SESSION_ROLL_TOKENS;
  return input.estimatedTokens >= threshold;
}

function resolveSessionRollThreshold(
  env: Readonly<Record<string, string | undefined>>,
  contextWindow?: number,
): number {
  const configuredThreshold = parsePositiveIntEnv(env.SESSION_ROLL_TOKENS);
  const effectiveWindow = contextWindow ?? parsePositiveIntEnv(env.OPENAI_CONTEXT_WINDOW);
  return resolveEffectiveRollThreshold({
    configuredThreshold,
    contextWindow: effectiveWindow,
  });
}

export const CompactionPolicy = Object.freeze({
  OUTPUT_RESERVE_TOKENS,
  PROMPT_SAFETY_MARGIN_TOKENS,
  HISTORY_CHUNK_SIZE,
  DEFAULT_SESSION_ROLL_TOKENS,
  DEFAULT_KEEP_RECENT_TOKENS,
  SMALL_WINDOW_ROLL_RATIO,
  estimateMessageTokens,
  estimateMessagesTokens,
  computeHistoryBudgetTokens,
  selectChunkAlignedHistoryStart,
  resolveEffectiveRollThreshold,
  resolveSessionRollThreshold,
  selectHandoffCutIndex,
  selectNativeMessageTailStart,
  shouldRollHandoff,
});

/* -------------------------------------------------------------------------- */
/* 3. TextSanitizationPolicy                                                  */
/* -------------------------------------------------------------------------- */

const HTML_TAG_RE = /<[a-zA-Z!/][^>]*>/g;
const CODE_FENCE_BLOCK_RE = /```[\s\S]*?```/g;
const TABLE_SEPARATOR_RE = /^\|?[\s:-]+\|[\s|:-]*$/;
const BRIEF_GREETING_RE = /^(?:好的|行|嗯|ok|OK)\s*[，,：:、]?\s*/u;
const BRIEF_POLITE_RE = /^(?:请帮我|请|帮我|麻烦|协助|执行[:：]?)\s*/u;

function stripHtmlTagsRepeatedly(text: string): string {
  let current = text;
  for (let i = 0; i < 5; i += 1) {
    const next = current.replace(HTML_TAG_RE, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

function clampCodepoints(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  if (maxChars === 1) return chars[0] ?? "";
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function sanitizeLine(rawLine: string): string {
  const normalized = /^\|.*\|$/.test(rawLine)
    ? rawLine
        .replace(/^\|+|\|+$/g, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(" / ")
    : rawLine
        .replace(/^#+\s*/, "")
        .replace(/^>\s*/, "")
        .replace(/^[-*+]\s+/, "- ");
  const stripped = stripHtmlTagsRepeatedly(
    normalized
      .replace(/[*`]/g, "")
      .replace(/__(.*?)__/g, "$1")
      .replaceAll("\0", ""),
  );
  return stripped.replace(/[ \t]+/g, " ").trim();
}

function sanitizePlainText(
  text: string,
  maxChars = MAX_WORKER_RECEIPT_SUMMARY,
  fallback = "",
): string {
  const withoutCode = text.replace(CODE_FENCE_BLOCK_RE, " ").replace(/```+/g, " ");
  const cleanedLines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TABLE_SEPARATOR_RE.test(line))
    .map(sanitizeLine)
    .filter((line) => line.length > 0);
  const cleaned = cleanedLines.join("\n").trim();
  if ([...cleaned].length === 0) {
    if (!fallback) return "";
    return sanitizePlainText(fallback, maxChars, "");
  }
  return clampCodepoints(cleaned, maxChars);
}

function clampBrief(text: string, maxLen = 30, fallback = "执行主题任务"): string {
  const withoutMarkup = stripHtmlTagsRepeatedly(
    text.replace(CODE_FENCE_BLOCK_RE, " ").replace(/```+/g, " ").replaceAll("\0", ""),
  );
  const firstMeaningful =
    withoutMarkup
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("【") && !line.startsWith("[")) ??
    withoutMarkup;
  const cleaned = firstMeaningful
    .replace(BRIEF_GREETING_RE, "")
    .replace(BRIEF_POLITE_RE, "")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const clause = cleaned.split(/[。！？；;\n]/u)[0]?.trim() || cleaned;
  const effective = clause.length > 0 ? clause : fallback;
  return clampCodepoints(effective, maxLen);
}

export const TextSanitizationPolicy = Object.freeze({
  sanitizePlainText,
  clampBrief,
});

/* -------------------------------------------------------------------------- */

/* 1. FailurePolicy                                                           */
/* -------------------------------------------------------------------------- */

interface FailureClassification {
  failReason: RunFailure;
  isRetryable: boolean;
  retryBudget: number;
  blocker: string;
  shouldTriggerCompaction: boolean;
}

const CONTEXT_OVERFLOW_RE =
  /context[_\s-]*(?:length|window|limit)|maximum context|max[_\s-]*tokens.*exceed|token limit|prompt is too long|too many tokens|request too large|context_overflow|context_length_exceeded|input.*too long|\b(?:http\s*400|status(?:\s*code)?\s*[:=]?\s*400|400\s+bad\s+request)\b/i;

const MODEL_TRUNCATED_RE =
  /model_output_truncated|output_truncated|max_output_tokens|finish_reason[=:\s"']*length/i;

const MODEL_CONFIG_RE =
  /\b(?:401|403|404|422|circuit[_\s-]*breaker|unauthorized|forbidden|invalid[_\s-]*api[_\s-]*key|authentication|model[_\s-]*not[_\s-]*found|endpoint[_\s-]*not[_\s-]*found|missing[_\s-]*(?:api[_\s-]*key|base[_\s-]*url)|OPENAI_(?:API_KEY|BASE_URL|MODEL|CONTEXT_WINDOW)|AI_MODE)\b/i;

const INTERRUPTED_RE = /\b(?:aborted|interrupted|worker_aborted|cancelled|canceled)\b/i;

const TRANSIENT_ERROR_RE =
  /(?:TRANSIENT_|\b(?:408|429|502|503|504|52[0-9])\b|\b(?:http[\s/]*500|status(?:\s*code)?\s*[:=]?\s*500|500\s+(?:status\s+code|internal\s+server\s+error))\b|internal server error|origin is unreachable|web server is down|connection timed out|connection (?:closed|reset|terminated)|unexpected[_\s-]*eof|premature close|stream ended without|stream (?:disconnected|was interrupted)|other side closed|\bterminated\b|you can retry your request|try your request again|please retry your request|rate[_\s-]*limit|too many requests|econnreset|etimedout|econnrefused|enotfound|epipe|socket hang up|fetch failed|network error|timeout|timed out|temporarily unavailable|overloaded|service unavailable|bad gateway|gateway timeout)/i;

const TIMEOUT_REASON_RE = /\b(?:timeout|timed out|etimedout|504)\b/i;

function stripModelErrorPrefix(rawError: string | null | undefined): {
  hasModelPrefix: boolean;
  body: string;
} {
  const trimmed = (rawError ?? "").trim();
  const hasModelPrefix = /^model_error\s*:/i.test(trimmed);
  const body = hasModelPrefix ? trimmed.replace(/^model_error\s*:\s*/i, "").trim() : trimmed;
  return { hasModelPrefix, body };
}

const BUDGET_EXCEEDED_LIVENESS_RE = /^(?:llm_turn_budget_exceeded|tool_call_budget_exceeded)$/i;
const LOOP_GUARD_LIVENESS_RE =
  /^(?:repeated_failure_streak|no_progress_loop|tool_error_budget_exceeded)$/i;

function classifyLivenessAbort(
  livenessReason: string,
  usedRetries: number,
  maxRetries: number,
): FailureClassification {
  const cleanLiveness = livenessReason.trim();
  if (BUDGET_EXCEEDED_LIVENESS_RE.test(cleanLiveness)) {
    return {
      failReason: "model_output_truncated",
      isRetryable: true,
      retryBudget: usedRetries < maxRetries ? 1 : 0,
      blocker: cleanLiveness,
      shouldTriggerCompaction: false,
    };
  }
  if (LOOP_GUARD_LIVENESS_RE.test(cleanLiveness)) {
    return {
      failReason: "internal_error",
      isRetryable: false,
      retryBudget: 0,
      blocker: cleanLiveness,
      shouldTriggerCompaction: false,
    };
  }
  const isInterrupt =
    INTERRUPTED_RE.test(cleanLiveness) && !/liveness_aborted/i.test(cleanLiveness);
  return {
    failReason: isInterrupt ? "interrupted" : "timeout",
    isRetryable: false,
    retryBudget: 0,
    blocker: cleanLiveness,
    shouldTriggerCompaction: false,
  };
}

function classifyExecutionFailure(
  rawError: string | null | undefined,
  stopReason: string | null = null,
  livenessReason: string | null = null,
  usedRetries = 0,
  maxRetries = 1,
): FailureClassification {
  if (livenessReason?.trim()) {
    return classifyLivenessAbort(livenessReason, usedRetries, maxRetries);
  }

  const { hasModelPrefix, body } = stripModelErrorPrefix(rawError);

  const retrySlot = Number(usedRetries < maxRetries);
  const rules: ReadonlyArray<{
    readonly match: boolean;
    readonly failReason: RunFailure;
    readonly isRetryable: boolean;
    readonly retryBudget: number;
    readonly blocker: string;
    readonly shouldTriggerCompaction: boolean;
  }> = [
    {
      match: CONTEXT_OVERFLOW_RE.test(body),
      failReason: "context_overflow",
      isRetryable: true,
      retryBudget: retrySlot,
      blocker: "context_overflow",
      shouldTriggerCompaction: true,
    },
    {
      match: stopReason === "length" || MODEL_TRUNCATED_RE.test(body),
      failReason: "model_output_truncated",
      isRetryable: false,
      retryBudget: 0,
      blocker: "model_output_truncated",
      shouldTriggerCompaction: false,
    },
    {
      match: stopReason === "aborted" || INTERRUPTED_RE.test(body),
      failReason: "interrupted",
      isRetryable: false,
      retryBudget: 0,
      blocker: "interrupted",
      shouldTriggerCompaction: false,
    },
    {
      match: MODEL_CONFIG_RE.test(body),
      failReason: "model_config",
      isRetryable: false,
      retryBudget: 0,
      blocker: "model_config",
      shouldTriggerCompaction: false,
    },
    {
      match: TRANSIENT_ERROR_RE.test(body),
      failReason: TIMEOUT_REASON_RE.test(body) ? "timeout" : "model_error",
      isRetryable: true,
      retryBudget: retrySlot,
      blocker: "TRANSIENT_UPSTREAM_TIMEOUT",
      shouldTriggerCompaction: false,
    },
  ];
  const matched = rules.find((r) => r.match);
  if (matched) {
    const { match: _m, ...classification } = matched;
    return classification;
  }
  return {
    failReason: hasModelPrefix || stopReason === "error" ? "model_error" : "internal_error",
    isRetryable: false,
    retryBudget: 0,
    blocker: "background_worker_error",
    shouldTriggerCompaction: false,
  };
}

function hasProgressForBudgetRetry(input: {
  readonly changedFilesCount: number;
  readonly okToolCount: number;
  readonly anomalies?: readonly string[] | undefined;
}): boolean {
  if (input.changedFilesCount > 0) return true;
  if (input.okToolCount <= 0) return false;
  const anomalies = input.anomalies ?? [];
  return !anomalies.includes("repeated_failure_streak") && !anomalies.includes("high_reread_churn");
}

function sanitizeFailureDetail(rawError: string | null | undefined): string {
  const { body } = stripModelErrorPrefix(rawError);
  if (!body) return "";
  const redacted = body
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[REDACTED_KEY]")
    .replace(/\bgithub_pat_\S+/g, "[REDACTED_TOKEN]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, "[REDACTED_TOKEN]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+@)/g, "$1[REDACTED]@")
    .replace(
      /([?&](?:api[_-]?key|key|token|secret|password|access_token|auth|signature|sig)=)[^&\s#]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b((?:OPENAI_API_KEY|API_KEY|SECRET|TOKEN|PASSWORD|AUTHORIZATION)\s*[:=]\s*["']?)[^\s"',;]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > 280 ? `${redacted.slice(0, 279)}…` : redacted;
}

export const FailurePolicy = Object.freeze({
  classify: classifyExecutionFailure,
  hasProgressForBudgetRetry,
  sanitizeFailureDetail,
  resolveMaxCallbackAutoRetries,
});

/* -------------------------------------------------------------------------- */
/* 2. LivenessPolicy (re-exported for kernel import compatibility)            */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* 3. AttentionPolicy                                                         */
/* -------------------------------------------------------------------------- */

export type ReceiptAttentionPayload = ReadyForReviewPayload &
  NeedDecisionPayload &
  StalledOrErrorPayload;

type AttentionPlanCreate = {
  [K in AttentionItemType]: {
    readonly type: K;
    readonly payload: AttentionPayloadMap[K];
  };
}[AttentionItemType];

type AttentionMutationEvent =
  | {
      kind: "worker_receipt";
      receiptStatus: WorkerReceiptStatus;
      emitAttention?: boolean | undefined;
      isHumanTurn?: boolean | undefined;
      escalated?: boolean | undefined;
      payload: ReceiptAttentionPayload;
    }
  | {
      kind: "dispatch_requires_approval";
      payload: ApprovalDispatchPayload;
    }
  | {
      kind: "worker_escalation";
      payload: NeedDecisionPayload;
    }
  | {
      kind: "rewind";
      dismissReview: boolean;
    };

export interface AttentionMutationPlan {
  readonly dismissTypes: readonly AttentionItemType[];
  readonly create: AttentionPlanCreate | null;
}

const RECEIPT_ATTENTION_TYPE_BY_STATUS = Object.freeze({
  done: "READY_FOR_REVIEW",
  waiting_user: "NEED_DECISION",
  stalled: "STALLED_OR_ERROR",
  error: "STALLED_OR_ERROR",
  interrupted: "STALLED_OR_ERROR",
} as const);

function decideWorkerReceiptAttention(
  event: Extract<AttentionMutationEvent, { kind: "worker_receipt" }>,
): AttentionMutationPlan {
  if (event.emitAttention === false || event.escalated) {
    return { dismissTypes: [], create: null };
  }
  const shouldEmit =
    event.emitAttention ?? (!event.isHumanTurn || event.receiptStatus === "waiting_user");
  const isDone = event.receiptStatus === "done";
  if (!isDone && !shouldEmit) {
    return { dismissTypes: [], create: null };
  }
  const targetType = RECEIPT_ATTENTION_TYPE_BY_STATUS[event.receiptStatus];
  return {
    dismissTypes: isDone
      ? ["READY_FOR_REVIEW", "STALLED_OR_ERROR", "NEED_DECISION"]
      : ["READY_FOR_REVIEW"],
    create: shouldEmit ? { type: targetType, payload: event.payload } : null,
  };
}

function decideAttentionMutations(event: AttentionMutationEvent): AttentionMutationPlan {
  switch (event.kind) {
    case "worker_receipt":
      return decideWorkerReceiptAttention(event);
    case "dispatch_requires_approval":
      return {
        dismissTypes: [],
        create: { type: "APPROVAL_DISPATCH", payload: event.payload },
      };
    case "worker_escalation":
      return {
        dismissTypes: [],
        create: { type: "NEED_DECISION", payload: event.payload },
      };
    case "rewind":
      return {
        dismissTypes: event.dismissReview ? ["READY_FOR_REVIEW"] : [],
        create: null,
      };
  }
}

function hasWorkflowRunPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const wfId = (payload as { workflowRunId?: unknown }).workflowRunId;
  return typeof wfId === "string" && wfId.trim().length > 0;
}

function isBlockingAttentionItem(item: {
  readonly status: string;
  readonly type: AttentionItemType;
  readonly payload: unknown;
}): boolean {
  if (item.status !== "open") return false;
  if (item.type !== "READY_FOR_REVIEW") return true;
  return hasWorkflowRunPayload(item.payload);
}

export const AttentionPolicy = Object.freeze({
  decideMutations: decideAttentionMutations,
  isBlocking: isBlockingAttentionItem,
});

interface DispatchApprovalInput {
  topic: { autoDispatch: boolean };
  targetWorker: { id: string } | null;
  topicWorkers: readonly { id: string }[];
  requestedBy: "secretary" | "schedule";
  requiresApproval?: boolean;
  approvalConfirmed?: boolean;
  focusLeaseActive?: boolean;
  activeHumanTurnWorkerIds?: ReadonlySet<string>;
}

type DispatchApprovalDecision = "allow" | "require_approval" | "deny";

function evaluateDispatchApproval(input: DispatchApprovalInput): DispatchApprovalDecision {
  if (input.targetWorker && input.activeHumanTurnWorkerIds?.has(input.targetWorker.id)) {
    return "deny";
  }
  if (input.requestedBy === "schedule") {
    if (input.focusLeaseActive) return "deny";
    if (input.topicWorkers.some((w) => Boolean(input.activeHumanTurnWorkerIds?.has(w.id)))) {
      return "deny";
    }
  }
  if (input.approvalConfirmed) return "allow";
  const shouldRequireApproval = input.requiresApproval ?? !input.topic.autoDispatch;
  return shouldRequireApproval ? "require_approval" : "allow";
}

type CompactionStrategy = "in_place" | "fork_child";

export interface RoleCapabilities {
  readonly livenessDefaults: {
    readonly maxLlmTurns: number;
    readonly maxToolCalls: number;
  };
  readonly compactionStrategy: CompactionStrategy;
  readonly supportsAskRelay: boolean;
  readonly captureWorkspaceCheckpoint: boolean;
  readonly recordStructuredReceipt: boolean;
  readonly enforceEmpiricalVerification: boolean;
  readonly emitDirectAttention: boolean;
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly drainOwnMailboxAfterTurn: boolean;
}

const SECRETARY_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
  compactionStrategy: "in_place",
  supportsAskRelay: false,
  captureWorkspaceCheckpoint: false,
  recordStructuredReceipt: false,
  enforceEmpiricalVerification: false,
  emitDirectAttention: false,
  emitParentNoticeOnDelegatedEnd: false,
  drainOwnMailboxAfterTurn: true,
});

const COWORKER_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  supportsAskRelay: true,
  captureWorkspaceCheckpoint: true,
  recordStructuredReceipt: true,
  enforceEmpiricalVerification: true,
  emitDirectAttention: true,
  emitParentNoticeOnDelegatedEnd: true,
  drainOwnMailboxAfterTurn: true,
});

const SUBAGENT_CAPABILITIES: RoleCapabilities = Object.freeze({
  livenessDefaults: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
  compactionStrategy: "in_place",
  supportsAskRelay: false,
  captureWorkspaceCheckpoint: false,
  recordStructuredReceipt: true,
  enforceEmpiricalVerification: false,
  emitDirectAttention: false,
  emitParentNoticeOnDelegatedEnd: false,
  drainOwnMailboxAfterTurn: true,
});

const ROLE_CAPABILITIES_BY_KIND: Readonly<Record<SessionKind, RoleCapabilities>> = Object.freeze({
  secretary: SECRETARY_CAPABILITIES,
  coworker: COWORKER_CAPABILITIES,
  subagent: SUBAGENT_CAPABILITIES,
});

function resolveRoleCapabilities(kind: SessionKind): RoleCapabilities {
  return ROLE_CAPABILITIES_BY_KIND[kind];
}

export const DispatchPolicy = Object.freeze({
  evaluateApproval: evaluateDispatchApproval,
  resolveCapabilities: resolveRoleCapabilities,
});

const DEFAULT_IDLE_MODEL_MS = 120_000;
const RUN_TIMEOUT_MS = 240_000;
const RUN_MAX_TIMEOUT_MS = 900_000;
const CHAIN_TIMEOUT_MS = 1_200_000;

const DEFAULT_LIVENESS_TABLE = Object.freeze({
  idleWindowMs: Object.freeze({
    idle_model: DEFAULT_IDLE_MODEL_MS,
    idle_text: 30_000,
    idle_tool: 25_000,
  }),
  runTimeoutMs: RUN_TIMEOUT_MS,
  maxRunTimeoutMs: RUN_MAX_TIMEOUT_MS,
  chainTimeoutMs: CHAIN_TIMEOUT_MS,
  stallThresholdMs: 120_000,
  warnConsecutiveFailures: 3,
  maxConsecutiveFailures: 4,
  maxNoProgressStreak: 4,
  maxTotalToolErrors: 10,
  roleBudgets: Object.freeze({
    coworker: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
    subagent: Object.freeze({ maxLlmTurns: 45, maxToolCalls: 96 }),
    secretary: Object.freeze({ maxLlmTurns: 32, maxToolCalls: 64 }),
  }),
});

interface LivenessLimits {
  readonly idleWindowMs: {
    readonly idle_model: number;
    readonly idle_text: number;
    readonly idle_tool: number;
  };
  readonly runTimeoutMs: number;
  readonly maxRunTimeoutMs: number;
  readonly chainTimeoutMs: number;
  readonly stallThresholdMs: number;
  readonly maxLlmTurns?: number;
  readonly maxToolCalls?: number;
  readonly warnConsecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly maxNoProgressStreak: number;
  readonly maxTotalToolErrors: number;
}

interface LivenessState {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly startedAtMs: number;
  readonly chainStartedAtMs: number;
  readonly lastActivityAtMs: number;
  readonly idleCause: keyof LivenessLimits["idleWindowMs"];
  readonly idleDeadlineMs: number;
  readonly runLeaseDeadlineMs: number;
  readonly hardRunDeadlineMs: number;
  readonly leaseRenewalCount: number;
  readonly failureStreak: number;
  readonly maxFailureStreak: number;
  readonly inLlmTurn: boolean;
  readonly turnErrorCounted: boolean;
  readonly turnHadError: boolean;
  readonly turnHadOk: boolean;
  readonly warnedFailureStreak: boolean;
  readonly totalToolErrors: number;
  readonly lastActionObsKey: string | null;
  readonly sameActionObsStreak: number;
  readonly recentTargets: readonly string[];
  readonly llmTurnCount: number;
  readonly toolCallCount: number;
  readonly warnedBudget: boolean;
  readonly limits: LivenessLimits;
}

export interface LivenessEvent {
  type: SessionActivityKind | "tick";
  cause?: "model" | "text" | "tool" | undefined;
  toolName?: string | undefined;
  toolOk?: boolean | undefined;
  targetKey?: string | undefined;
  observationHash?: string | undefined;
  anomalyBlocked?: boolean | undefined;
  nowMs: number;
}

type LivenessDecision =
  | "continue"
  | { action: "warn"; reason: string }
  | { action: "abort"; reason: string };

function resolveLivenessLimits(
  sessionKind: SessionKind,
  overrides?: Partial<{
    idleWindowMs: Partial<Record<keyof LivenessLimits["idleWindowMs"], number>>;
    runTimeoutMs: number;
    maxRunTimeoutMs: number;
    chainTimeoutMs: number;
    stallThresholdMs: number;
    maxLlmTurns: number;
    maxToolCalls: number;
    warnConsecutiveFailures: number;
    maxConsecutiveFailures: number;
    maxNoProgressStreak: number;
    maxTotalToolErrors: number;
  }>,
): LivenessLimits {
  const roleDefaults = DEFAULT_LIVENESS_TABLE.roleBudgets[sessionKind];
  const runTimeoutMs = overrides?.runTimeoutMs ?? DEFAULT_LIVENESS_TABLE.runTimeoutMs;
  const maxRunTimeoutMs =
    overrides?.maxRunTimeoutMs ?? Math.max(runTimeoutMs, DEFAULT_LIVENESS_TABLE.maxRunTimeoutMs);
  return {
    idleWindowMs: {
      ...DEFAULT_LIVENESS_TABLE.idleWindowMs,
      ...overrides?.idleWindowMs,
    },
    runTimeoutMs,
    maxRunTimeoutMs,
    chainTimeoutMs: overrides?.chainTimeoutMs ?? DEFAULT_LIVENESS_TABLE.chainTimeoutMs,
    stallThresholdMs: overrides?.stallThresholdMs ?? DEFAULT_LIVENESS_TABLE.stallThresholdMs,
    maxLlmTurns: overrides?.maxLlmTurns ?? roleDefaults.maxLlmTurns,
    maxToolCalls: overrides?.maxToolCalls ?? roleDefaults.maxToolCalls,
    warnConsecutiveFailures:
      overrides?.warnConsecutiveFailures ?? DEFAULT_LIVENESS_TABLE.warnConsecutiveFailures,
    maxConsecutiveFailures:
      overrides?.maxConsecutiveFailures ?? DEFAULT_LIVENESS_TABLE.maxConsecutiveFailures,
    maxNoProgressStreak:
      overrides?.maxNoProgressStreak ?? DEFAULT_LIVENESS_TABLE.maxNoProgressStreak,
    maxTotalToolErrors: overrides?.maxTotalToolErrors ?? DEFAULT_LIVENESS_TABLE.maxTotalToolErrors,
  };
}

function createLivenessState(input: {
  threadId: string;
  sessionKind: SessionKind;
  nowMs: number;
  limits?: Parameters<typeof resolveLivenessLimits>[1];
}): LivenessState {
  const limits = resolveLivenessLimits(input.sessionKind, input.limits);
  const initialLeaseMs = Math.min(limits.runTimeoutMs, limits.maxRunTimeoutMs);
  return {
    threadId: input.threadId,
    sessionKind: input.sessionKind,
    startedAtMs: input.nowMs,
    chainStartedAtMs: input.nowMs,
    lastActivityAtMs: input.nowMs,
    idleCause: "idle_model",
    idleDeadlineMs: input.nowMs + limits.idleWindowMs.idle_model,
    runLeaseDeadlineMs: input.nowMs + initialLeaseMs,
    hardRunDeadlineMs: input.nowMs + limits.maxRunTimeoutMs,
    leaseRenewalCount: 0,
    failureStreak: 0,
    maxFailureStreak: 0,
    inLlmTurn: false,
    turnErrorCounted: false,
    turnHadError: false,
    turnHadOk: false,
    warnedFailureStreak: false,
    totalToolErrors: 0,
    lastActionObsKey: null,
    sameActionObsStreak: 0,
    recentTargets: [],
    llmTurnCount: 0,
    toolCallCount: 0,
    warnedBudget: false,
    limits,
  };
}

function hasSameTargetLoopInWindow(targets: readonly string[]): boolean {
  const counts = new Map<string, number>();
  for (const key of targets) {
    const next = (counts.get(key) ?? 0) + 1;
    if (next >= 4) return true;
    counts.set(key, next);
  }
  return false;
}

type LivenessProgressPatch = Pick<
  LivenessState,
  | "runLeaseDeadlineMs"
  | "leaseRenewalCount"
  | "failureStreak"
  | "maxFailureStreak"
  | "inLlmTurn"
  | "turnErrorCounted"
  | "turnHadError"
  | "turnHadOk"
  | "warnedFailureStreak"
  | "totalToolErrors"
  | "lastActionObsKey"
  | "sameActionObsStreak"
  | "recentTargets"
>;

function buildBaseProgressPatch(state: LivenessState): LivenessProgressPatch {
  return {
    runLeaseDeadlineMs: state.runLeaseDeadlineMs,
    leaseRenewalCount: state.leaseRenewalCount,
    failureStreak: state.failureStreak,
    maxFailureStreak: state.maxFailureStreak,
    inLlmTurn: state.inLlmTurn,
    turnErrorCounted: state.turnErrorCounted,
    turnHadError: state.turnHadError,
    turnHadOk: state.turnHadOk,
    warnedFailureStreak: state.warnedFailureStreak,
    totalToolErrors: state.totalToolErrors,
    lastActionObsKey: state.lastActionObsKey,
    sameActionObsStreak: state.sameActionObsStreak,
    recentTargets: state.recentTargets,
  };
}

function computeNextTurnFailureCounts(
  state: LivenessState,
  toolOk: boolean,
): Pick<
  LivenessState,
  | "failureStreak"
  | "warnedFailureStreak"
  | "turnErrorCounted"
  | "turnHadError"
  | "turnHadOk"
  | "totalToolErrors"
> {
  if (!toolOk) {
    const shouldBumpStreak = !state.inLlmTurn || !state.turnErrorCounted;
    return {
      failureStreak: state.failureStreak + Number(shouldBumpStreak),
      warnedFailureStreak: state.warnedFailureStreak,
      turnErrorCounted: true,
      turnHadError: true,
      turnHadOk: state.turnHadOk,
      totalToolErrors: state.totalToolErrors + 1,
    };
  }
  if (state.inLlmTurn) {
    return {
      failureStreak: state.failureStreak,
      warnedFailureStreak: state.warnedFailureStreak,
      turnErrorCounted: state.turnErrorCounted,
      turnHadError: state.turnHadError,
      turnHadOk: true,
      totalToolErrors: state.totalToolErrors,
    };
  }
  return {
    failureStreak: 0,
    warnedFailureStreak: false,
    turnErrorCounted: false,
    turnHadError: false,
    turnHadOk: false,
    totalToolErrors: state.totalToolErrors,
  };
}

function updateProgressLeaseOnToolEnd(
  state: LivenessState,
  event: LivenessEvent,
): LivenessProgressPatch {
  const base = buildBaseProgressPatch(state);
  if (event.type === "turn_start") {
    return {
      ...base,
      inLlmTurn: true,
      turnErrorCounted: false,
      turnHadError: false,
      turnHadOk: false,
    };
  }
  if (event.type === "turn_end") {
    const resetStreak = state.turnHadOk && !state.turnHadError;
    return {
      ...base,
      failureStreak: resetStreak ? 0 : state.failureStreak,
      warnedFailureStreak: resetStreak ? false : state.warnedFailureStreak,
      inLlmTurn: false,
      turnErrorCounted: false,
      turnHadError: false,
      turnHadOk: false,
    };
  }
  if (event.type !== "tool_execution_end") return base;

  const targetKey = event.targetKey ?? event.toolName ?? "tool";
  const recentTargets = [...state.recentTargets.slice(-7), targetKey];
  const toolOk = event.toolOk !== false;
  const counts = computeNextTurnFailureCounts(state, toolOk);
  const maxFailureStreak = Math.max(state.maxFailureStreak, counts.failureStreak);
  const obsKey = event.observationHash ?? null;
  const sameActionObsStreak = obsKey
    ? obsKey === state.lastActionObsKey
      ? state.sameActionObsStreak + 1
      : 1
    : state.sameActionObsStreak;
  const canExtend =
    toolOk &&
    !event.anomalyBlocked &&
    maxFailureStreak < 3 &&
    !hasSameTargetLoopInWindow(recentTargets);
  const extended = canExtend
    ? Math.min(
        state.hardRunDeadlineMs,
        Math.max(state.runLeaseDeadlineMs, event.nowMs + state.limits.runTimeoutMs),
      )
    : state.runLeaseDeadlineMs;
  return {
    ...base,
    ...counts,
    runLeaseDeadlineMs: extended,
    leaseRenewalCount: state.leaseRenewalCount + Number(extended > state.runLeaseDeadlineMs),
    maxFailureStreak,
    lastActionObsKey: obsKey ?? state.lastActionObsKey,
    sameActionObsStreak,
    recentTargets,
  };
}

function isBudgetThresholdApproaching(state: LivenessState): boolean {
  if (state.warnedBudget) return false;
  const toolNear =
    state.limits.maxToolCalls !== undefined &&
    state.toolCallCount >= Math.ceil(state.limits.maxToolCalls * 0.8);
  const turnNear =
    state.limits.maxLlmTurns !== undefined &&
    state.llmTurnCount >= Math.ceil(state.limits.maxLlmTurns * 0.8);
  return toolNear || turnNear;
}

function checkLivenessBudgetAbort(state: LivenessState): LivenessDecision | null {
  if (state.totalToolErrors >= state.limits.maxTotalToolErrors) {
    return { action: "abort", reason: "tool_error_budget_exceeded" };
  }
  if (state.sameActionObsStreak >= state.limits.maxNoProgressStreak) {
    return { action: "abort", reason: "no_progress_loop" };
  }
  if (state.failureStreak >= state.limits.maxConsecutiveFailures) {
    return { action: "abort", reason: "repeated_failure_streak" };
  }
  if (state.limits.maxToolCalls !== undefined && state.toolCallCount > state.limits.maxToolCalls) {
    return { action: "abort", reason: "tool_call_budget_exceeded" };
  }
  if (state.limits.maxLlmTurns !== undefined && state.llmTurnCount > state.limits.maxLlmTurns) {
    return { action: "abort", reason: "llm_turn_budget_exceeded" };
  }
  return null;
}

function checkFailureWarningDecision(
  prevState: LivenessState,
  nextState: LivenessState,
  event: LivenessEvent,
): LivenessDecision | null {
  if (event.type !== "tool_execution_end" || event.toolOk !== false) return null;
  if (
    nextState.failureStreak >= nextState.limits.warnConsecutiveFailures &&
    !prevState.warnedFailureStreak
  ) {
    return { action: "warn", reason: "repeated_failure_streak_warning" };
  }
  return null;
}

const IDLE_CAUSE_BY_PROGRESS = Object.freeze({
  text: "idle_text",
  tool: "idle_tool",
  model: "idle_model",
} as const);

function resolveIdleCause(cause?: "model" | "text" | "tool"): keyof LivenessLimits["idleWindowMs"] {
  return IDLE_CAUSE_BY_PROGRESS[cause ?? "model"];
}

function reduceLiveness(
  state: LivenessState,
  event: LivenessEvent,
): { state: LivenessState; decision: LivenessDecision } {
  const { nowMs } = event;
  if (nowMs >= state.chainStartedAtMs + state.limits.chainTimeoutMs) {
    return {
      state,
      decision: { action: "abort", reason: "watchdog_chain_hard" },
    };
  }
  if (nowMs >= Math.min(state.runLeaseDeadlineMs, state.hardRunDeadlineMs)) {
    return {
      state,
      decision: { action: "abort", reason: "watchdog_run_hard" },
    };
  }
  if (event.type === "tick") {
    return nowMs >= state.idleDeadlineMs
      ? {
          state,
          decision: { action: "abort", reason: `watchdog_${state.idleCause}` },
        }
      : { state, decision: "continue" };
  }

  const nextIdleCause = resolveIdleCause(event.cause);
  const leasePatch = updateProgressLeaseOnToolEnd(state, event);
  const nextState: LivenessState = {
    ...state,
    ...leasePatch,
    lastActivityAtMs: nowMs,
    idleCause: nextIdleCause,
    idleDeadlineMs: nowMs + state.limits.idleWindowMs[nextIdleCause],
    llmTurnCount: state.llmTurnCount + Number(event.type === "turn_start"),
    toolCallCount: state.toolCallCount + Number(event.type === "tool_execution_start"),
  };

  const budgetAbort = checkLivenessBudgetAbort(nextState);
  if (budgetAbort) {
    return { state: nextState, decision: budgetAbort };
  }
  const failWarn = checkFailureWarningDecision(state, nextState, event);
  if (failWarn) {
    return {
      state: { ...nextState, warnedFailureStreak: true },
      decision: failWarn,
    };
  }
  if (isBudgetThresholdApproaching(nextState)) {
    return {
      state: { ...nextState, warnedBudget: true },
      decision: { action: "warn", reason: "budget_threshold_approaching" },
    };
  }
  return { state: nextState, decision: "continue" };
}

function isHeartbeatStalled(
  lastHeartbeatAtMs: number,
  nowMs: number,
  stallThresholdMs = DEFAULT_LIVENESS_TABLE.stallThresholdMs,
): boolean {
  return nowMs - lastHeartbeatAtMs >= Math.max(1_000, stallThresholdMs);
}

export const LivenessPolicy = Object.freeze({
  table: DEFAULT_LIVENESS_TABLE,
  resolveLimits: resolveLivenessLimits,
  resolveWatchdogLimitsFromEnv,
  createState: createLivenessState,
  reduce: reduceLiveness,
  isHeartbeatStalled,
});

const idleWindowMs = {
  idle_model: DEFAULT_IDLE_MODEL_MS,
  idle_text: 30_000,
  idle_tool: 25_000,
} as const;

type IdleCause = keyof typeof idleWindowMs;
type TimeoutCause = IdleCause | "run_hard" | "chain_hard";

export interface RunWatchdogLimits {
  idleWindowMs?: Partial<Record<IdleCause, number>>;
  runTimeoutMs?: number;
  maxRunTimeoutMs?: number;
  chainTimeoutMs?: number;
}

export class RunWatchdog {
  private idle: { cause: IdleCause; deadline: number } | undefined;
  private timer: UnrefTimer | undefined;
  private disposed = false;
  private scheduleSeq = 0;
  private readonly idleMs: Record<IdleCause, number>;
  private readonly runLeaseMs: number;
  private readonly maxRunTimeoutMs: number;
  private readonly chainTimeoutMs: number;
  private runLeaseDeadline: number;

  constructor(
    private readonly elapsedFrom: number,
    private readonly chainStartedAt: number,
    private readonly onTimeout: (cause: TimeoutCause) => void,
    limits?: RunWatchdogLimits,
  ) {
    this.idleMs = { ...idleWindowMs, ...limits?.idleWindowMs };
    this.runLeaseMs = limits?.runTimeoutMs ?? RUN_TIMEOUT_MS;
    this.maxRunTimeoutMs = limits?.maxRunTimeoutMs ?? Math.max(this.runLeaseMs, RUN_MAX_TIMEOUT_MS);
    this.chainTimeoutMs = limits?.chainTimeoutMs ?? CHAIN_TIMEOUT_MS;
    this.runLeaseDeadline = this.elapsedFrom + Math.min(this.runLeaseMs, this.maxRunTimeoutMs);
  }

  currentIdleCause(): IdleCause | undefined {
    return this.idle?.cause;
  }

  currentRunDeadline(): number {
    return this.runLeaseDeadline;
  }

  hardRunCeilingDeadline(): number {
    return this.elapsedFrom + this.maxRunTimeoutMs;
  }

  extendLease(nowMs = performance.now()): number {
    if (this.disposed) return this.runLeaseDeadline;
    const ceiling = this.hardRunCeilingDeadline();
    const next = Math.min(ceiling, Math.max(this.runLeaseDeadline, nowMs + this.runLeaseMs));
    if (next > this.runLeaseDeadline) {
      this.runLeaseDeadline = next;
      this.scheduleSeq += 1;
      this.arm();
    }
    return this.runLeaseDeadline;
  }

  setIdle(cause?: IdleCause): void {
    if (this.disposed) return;
    this.idle = cause && {
      cause,
      deadline: performance.now() + this.idleMs[cause],
    };
    this.scheduleSeq += 1;
    this.arm();
  }

  arm(): void {
    if (this.disposed) return;
    this.timer?.clear();
    const { deadline } = this.nextTimeout();
    this.timer = startUnrefTimer(
      () => {
        // Keep the absolute deadlines even if a timer wakes before the monotonic clock's deadline.
        if (this.check()) this.arm();
      },
      Math.max(1, Math.ceil(deadline - performance.now())),
    );
  }

  check(): boolean {
    if (this.disposed) return false;
    const { deadline, cause } = this.nextTimeout();
    const time = performance.now();
    if (time < deadline) return true;
    const expired: TimeoutCause =
      time >= this.chainStartedAt + this.chainTimeoutMs
        ? "chain_hard"
        : time >= this.runLeaseDeadline
          ? "run_hard"
          : cause;
    const seqBefore = this.scheduleSeq;
    this.timer?.clear();
    this.timer = undefined;
    this.onTimeout(expired);
    if (this.disposed) return false;
    if (this.scheduleSeq !== seqBefore && this.nextTimeout().deadline > performance.now()) {
      return true;
    }
    this.dispose();
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.timer?.clear();
    this.timer = undefined;
  }

  private nextTimeout(): { deadline: number; cause: TimeoutCause } {
    const runDeadline = this.runLeaseDeadline;
    const chainDeadline = this.chainStartedAt + this.chainTimeoutMs;
    const hard =
      chainDeadline <= runDeadline
        ? { deadline: chainDeadline, cause: "chain_hard" as const }
        : { deadline: runDeadline, cause: "run_hard" as const };
    return this.idle && this.idle.deadline < hard.deadline ? this.idle : hard;
  }
}
