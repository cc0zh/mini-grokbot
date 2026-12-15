import { estimateTextTokens, type RewindCheckpointMode } from "../contracts/index.js";

/* -------------------------------------------------------------------------- */
/* 1. RewindPolicy                                                            */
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
}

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
  selectHandoffCutIndex,
  selectNativeMessageTailStart,
  shouldRollHandoff,
});

/* -------------------------------------------------------------------------- */
/* 3. TextSanitizationPolicy                                                  */
/* -------------------------------------------------------------------------- */

export { clampBrief, sanitizePlainText, TextSanitizationPolicy } from "./receipt-text.js";

import type { DispatchedWorkerRecord, SessionLoopTerminalStatus } from "../contracts/index.js";
import { SettlementPolicy } from "./settlement-policy.js";

function finalizeControlPlaneReplyText(input: {
  readonly status: SessionLoopTerminalStatus;
  readonly finalTurnText: string;
  readonly lastAnyTurnText: string;
  readonly errorMessage: string | null;
  readonly dispatchedWorkers: readonly DispatchedWorkerRecord[];
}): string {
  if (input.status === "truncated") {
    throw new Error(
      input.errorMessage
        ? `model_output_truncated: ${input.errorMessage}`
        : "model_output_truncated",
    );
  }
  const rawReply = input.finalTurnText || input.lastAnyTurnText;
  const lastDispatched = input.dispatchedWorkers.at(-1);
  if (!rawReply && input.dispatchedWorkers.length === 0) {
    throw new Error("model_error: empty_model_response");
  }
  if (rawReply) return rawReply;
  if (lastDispatched?.attentionItemId && !lastDispatched.workerSessionId) {
    return `已提交派发审批：${lastDispatched.brief ?? lastDispatched.topicId}`;
  }
  return `已派发任务：${lastDispatched?.brief ?? lastDispatched?.topicId ?? ""}`;
}

export const ReceiptSynthesisPolicy = Object.freeze({
  synthesizeWorkerReceipt: SettlementPolicy.settle,
  finalizeControlReply: finalizeControlPlaneReplyText,
});
