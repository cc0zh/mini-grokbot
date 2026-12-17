import {
  MAX_WORKER_RECEIPT_SUMMARY,
  type VerificationStatus,
  type WorkerReceipt,
  workerReceiptSchema,
} from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import type { RewindCheckpointMode } from "../../shared/workspace-protocol.js";
import type { DispatchedWorkerRecord, EmpiricalTurnEvidence } from "./receipt-schemas.js";
import type { SessionLoopTerminalStatus } from "./session-types.js";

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
/* 4. ReceiptSynthesisPolicy (Pure Empirical Data->Control Evidence Reducer)  */
/* -------------------------------------------------------------------------- */

import { SettlementPolicy } from "./settlement-policy.js";

export interface SynthesizedWorkerTurnOutcome {
  readonly replyText: string;
  readonly receipt: WorkerReceipt;
  readonly decisionOptions?: readonly string[];
  readonly escalated: boolean;
}

function buildWaitingUserReceiptOutcome(params: {
  topicTitle: string;
  finalReply: string;
  receiptEvidence: {
    changedFiles?: string[];
    verification?: string;
    verificationStatus?: VerificationStatus;
    treeVerified?: boolean;
    verifiedTreeSha256?: string;
    unverified?: string;
  };
  ask: EmpiricalTurnEvidence["askRequest"];
}): SynthesizedWorkerTurnOutcome | null {
  if (!params.ask) return null;
  const a = params.ask;
  const optionsSuffix = a.options.length > 0 ? `（可选：${a.options.join(" / ")}）` : "";
  return {
    replyText: params.finalReply || a.question,
    decisionOptions: a.options,
    escalated: true,
    receipt: workerReceiptSchema.parse({
      status: "waiting_user",
      summary: sanitizePlainText(
        `[${params.topicTitle}] ${a.question}`,
        MAX_WORKER_RECEIPT_SUMMARY,
        "等待协调回复",
      ),
      needs_user_input: sanitizePlainText(
        `${a.question}${optionsSuffix}`,
        MAX_WORKER_RECEIPT_SUMMARY,
        a.question,
      ),
      ...params.receiptEvidence,
    }),
  };
}

function resolveTruncatedReceiptMeta(
  topicTitle: string,
  errorMessage: string | null,
  textReply: string,
): { blocker: string; summaryText: string } {
  const err = (errorMessage ?? "").trim();
  if (err === "llm_turn_budget_exceeded") {
    const tail = textReply ? `：${textReply}` : "。";
    return {
      blocker: "llm_turn_budget_exceeded",
      summaryText: `[${topicTitle}] 单次运行达到对话轮次上限，已保留当前改动与验证存根，可继续派发完成剩余步骤${tail}`,
    };
  }
  if (err === "tool_call_budget_exceeded") {
    const tail = textReply ? `：${textReply}` : "。";
    return {
      blocker: "tool_call_budget_exceeded",
      summaryText: `[${topicTitle}] 单次运行达到工具调用上限，已保留当前改动与验证存根，可继续派发完成剩余步骤${tail}`,
    };
  }
  return {
    blocker: "model_output_truncated",
    summaryText: textReply
      ? `[${topicTitle}] 模型输出达到长度上限被截断：${textReply}`
      : `[${topicTitle}] 模型输出达到长度上限被截断，任务未完成。`,
  };
}

function synthesizeWorkerReceiptFromEvidence(input: {
  readonly topicTitle: string;
  readonly status: SessionLoopTerminalStatus;
  readonly finalTurnText: string;
  readonly lastAnyTurnText: string;
  readonly errorMessage: string | null;
  readonly evidence: EmpiricalTurnEvidence;
  readonly extraVerificationNotes?: readonly string[];
}): SynthesizedWorkerTurnOutcome {
  const changedFiles = [...input.evidence.changedFiles].slice(0, 32);
  const allNotes = [...input.evidence.verificationNotes, ...(input.extraVerificationNotes ?? [])];
  const outcome = SettlementPolicy.resolveVerificationOutcome({
    scriptRuns: input.evidence.scriptRuns,
    verificationNotes: allNotes,
    changedFiles,
    fileMutations: input.evidence.fileMutations,
    currentTreeSha256: input.evidence.currentTreeSha256,
  });
  const verification = outcome.verification;
  const receiptEvidence = {
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(verification ? { verification } : {}),
    verificationStatus: outcome.verificationStatus,
    ...(outcome.treeVerified !== undefined ? { treeVerified: outcome.treeVerified } : {}),
    ...(outcome.verifiedTreeSha256 ? { verifiedTreeSha256: outcome.verifiedTreeSha256 } : {}),
    ...(outcome.unverified ? { unverified: outcome.unverified } : {}),
  };

  const textReply = input.finalTurnText || input.lastAnyTurnText;
  const evidenceSummary = [
    changedFiles.length > 0 ? `已修改文件：${changedFiles.join(", ")}` : "",
    verification ? `验证结果：${verification}` : "",
  ]
    .filter(Boolean)
    .join("；");
  const waiting = buildWaitingUserReceiptOutcome({
    topicTitle: input.topicTitle,
    finalReply: textReply || evidenceSummary,
    receiptEvidence,
    ask: input.evidence.askRequest,
  });
  if (waiting) return waiting;

  if (input.status === "truncated") {
    const truncatedMeta = resolveTruncatedReceiptMeta(
      input.topicTitle,
      input.errorMessage,
      textReply,
    );
    const receipt = workerReceiptSchema.parse({
      status: "error",
      blocker: truncatedMeta.blocker,
      summary: sanitizePlainText(
        truncatedMeta.summaryText,
        MAX_WORKER_RECEIPT_SUMMARY,
        "输出被截断",
      ),
      ...receiptEvidence,
    });
    return {
      replyText: textReply || receipt.summary,
      receipt,
      escalated: false,
    };
  }

  const finalReply = textReply || evidenceSummary;
  if (!finalReply) {
    throw new Error("model_error: empty_model_response");
  }
  return {
    replyText: finalReply,
    escalated: false,
    receipt: workerReceiptSchema.parse({
      status: "done",
      summary: sanitizePlainText(
        `[${input.topicTitle}] ${finalReply}`,
        MAX_WORKER_RECEIPT_SUMMARY,
        "已完成主题任务。",
      ),
      ...receiptEvidence,
    }),
  };
}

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
  synthesizeWorkerReceipt: synthesizeWorkerReceiptFromEvidence,
  finalizeControlReply: finalizeControlPlaneReplyText,
});
