import {
  estimateTextTokens,
  MAX_WORKER_RECEIPT_SUMMARY,
  type RewindCheckpointMode,
} from "../contracts/index.js";

/* -------------------------------------------------------------------------- */
/* 1. RewindPolicy (Q1 = C)                                                   */
/* -------------------------------------------------------------------------- */

export interface RewindPlan {
  readonly mode: RewindCheckpointMode;
  readonly restoreFiles: boolean;
  readonly cutContext: boolean;
  readonly resetWorkerState: boolean;
  readonly dismissReview: boolean;
  readonly bounceTaskMeta: boolean;
  readonly appendRewindNotice: boolean;
  readonly clearHandoffPastCut: boolean;
  readonly revertAgentMemory: boolean;
  readonly memoryIdsToRevert: readonly string[];
  readonly unrevertedMemoryCount: number;
}

export function resolveRewindPlan(
  mode: RewindCheckpointMode,
  options?: {
    eligibleAgentMemoryIds?: readonly string[];
    requestedMemoryIds?: readonly string[];
  },
): RewindPlan {
  const eligible = [...new Set(options?.eligibleAgentMemoryIds ?? [])];
  const eligibleSet = new Set(eligible);

  if (mode === "files_only") {
    return {
      mode,
      restoreFiles: true,
      cutContext: false,
      resetWorkerState: false,
      dismissReview: false,
      bounceTaskMeta: false,
      appendRewindNotice: true,
      clearHandoffPastCut: false,
      revertAgentMemory: false,
      memoryIdsToRevert: [],
      unrevertedMemoryCount: eligible.length,
    };
  }

  const memoryIdsToRevert =
    mode === "full"
      ? eligible
      : [...new Set(options?.requestedMemoryIds ?? [])].filter((id) => eligibleSet.has(id));

  return {
    mode,
    restoreFiles: true,
    cutContext: true,
    resetWorkerState: true,
    dismissReview: true,
    bounceTaskMeta: true,
    appendRewindNotice: true,
    clearHandoffPastCut: true,
    revertAgentMemory: mode === "full" || memoryIdsToRevert.length > 0,
    memoryIdsToRevert,
    unrevertedMemoryCount: Math.max(0, eligible.length - memoryIdsToRevert.length),
  };
}

export const RewindPolicy = Object.freeze({
  resolvePlan: resolveRewindPlan,
});

/* -------------------------------------------------------------------------- */
/* 2. CompactionPolicy                                                        */
/* -------------------------------------------------------------------------- */

export const OUTPUT_RESERVE_TOKENS = 4096;
export const PROMPT_SAFETY_MARGIN_TOKENS = 128;
export const HISTORY_CHUNK_SIZE = 8;
const DEFAULT_SESSION_ROLL_TOKENS = 32_000;
const MESSAGE_FRAMING_OVERHEAD_TOKENS = 6;

export function estimateMessageTokens(
  input: string | { text: string } | { content: string },
): number {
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

export function shouldRollHandoff(input: {
  estimatedTokens: number;
  thresholdTokens?: number;
  force?: boolean;
  contextOverflow?: boolean;
}): boolean {
  if (input.force || input.contextOverflow) return true;
  const threshold = input.thresholdTokens ?? DEFAULT_SESSION_ROLL_TOKENS;
  return input.estimatedTokens >= threshold;
}

export const CompactionPolicy = Object.freeze({
  OUTPUT_RESERVE_TOKENS,
  PROMPT_SAFETY_MARGIN_TOKENS,
  HISTORY_CHUNK_SIZE,
  DEFAULT_SESSION_ROLL_TOKENS,
  estimateMessageTokens,
  estimateMessagesTokens,
  computeHistoryBudgetTokens,
  selectChunkAlignedHistoryStart,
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

export function sanitizePlainText(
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

export function clampBrief(text: string, maxLen = 30, fallback = "执行主题任务"): string {
  const withoutMarkup = stripHtmlTagsRepeatedly(
    text.replace(CODE_FENCE_BLOCK_RE, " ").replace(/```+/g, " ").replaceAll("\0", ""),
  );
  const firstMeaningful =
    withoutMarkup
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(
        (line) =>
          line.length > 0 &&
          !line.startsWith("【") &&
          !line.startsWith("[") &&
          !/^page_id=/i.test(line),
      ) ?? withoutMarkup;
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
