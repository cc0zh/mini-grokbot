import type { Message as NativeMessage, SystemMessage } from "@earendil-works/pi-ai";
import type { Message } from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { isFileTargetTool, isTreeHashExecTool } from "../infra/exec-argv.js";
import { escapePromptData } from "../infra/prompt-xml.js";
import { isPtcChildCallId } from "../tools/ptc/contracts.js";
import type { SegmentCheckpoint } from "./compaction-protocol.js";
import { coveredReceipts, type SegmentHistory } from "./segment-checks.js";
import { CompactionPolicy } from "./session-policies.js";
import { buildNativeHistoryMessages, PromptSegments } from "./session-prompts.js";
import type {
  HistoryModelMeta,
  PromptVisionLookup,
  ToolReceiptReplayRow,
} from "./session-types.js";
import {
  FULL_BLOCK_LEDGER_TOKENS,
  renderWorkingStateHeader,
  type WorkingStateEntry,
} from "./working-state.js";

export interface ProjectionFrame {
  readonly system: SystemMessage;
  readonly stablePrefix: string;
  readonly model: HistoryModelMeta;
  readonly vision: PromptVisionLookup;
  readonly rules: readonly string[];
}

export function projectHistory(frame: ProjectionFrame, history: SegmentHistory): NativeMessage[] {
  return [
    frame.system,
    ...buildNativeHistoryMessages({
      stablePrefix: frame.stablePrefix,
      handoffAnchor: PromptSegments.formatHandoffAnchorXml(history.handoffSummary),
      retainedMessages: history.messages,
      replayReceipts: history.receipts,
      model: frame.model,
      vision: frame.vision,
    }),
  ];
}

function fileAnchors(receipts: readonly ToolReceiptReplayRow[]) {
  const files = new Set<string>();
  const recent: string[] = [];
  for (const r of receipts) {
    const write = isFileTargetTool(r.toolName) && !r.isReadTool;
    if (write && r.ok && r.targetPath) files.add(r.targetPath);
    if (write || !r.ok || isTreeHashExecTool(r.toolName)) {
      recent.push(`#${r.receiptId} ${r.toolName} ${r.ok ? "ok" : "failed"}`);
    }
  }
  return files.size || recent.length
    ? ["【工作区进度锚点】", ...[...files].slice(-24), ...recent.slice(-4)]
    : [];
}

// Complete display turns only. A user owns all its persisted tool rounds, including
// orphan receipts from an interrupted run. Do not double-charge the assistant.
export function retentionCut(history: SegmentHistory, count: number, keepRecentTokens: number) {
  const messages = history.messages.slice(0, count);
  const costs = new Map<string, number>();
  for (const receipt of coveredReceipts(history, count)) {
    if (isPtcChildCallId(receipt.toolCallId)) continue;
    const key = receipt.inputMessageId ?? receipt.runId;
    costs.set(
      key,
      (costs.get(key) ?? 0) +
        estimateTextTokens(receipt.replayText) +
        estimateTextTokens(receipt.argsJson) +
        16,
    );
  }
  const tokensPerMessage = messages.map(
    (msg) =>
      CompactionPolicy.estimateMessageTokens(msg) +
      (costs.get(msg.id) ?? 0) +
      (msg.author === "assistant" ? (costs.get(msg.runId) ?? 0) : 0),
  );
  const cut = CompactionPolicy.selectHandoffCutIndex({
    messages,
    tokensPerMessage,
    keepRecentTokens,
  });
  if (tokensPerMessage.slice(cut).reduce((a, b) => a + b, 0) > keepRecentTokens) return count;
  // If the entire history fits the retention share, a rebuild cannot save anything.
  return cut;
}

function fitText(value: string, budget: number) {
  if (budget <= 0) return "";
  if (estimateTextTokens(value) <= budget) return value;
  const chars = Array.from(value);
  let low = 0,
    high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(`${chars.slice(0, mid).join("")}…`) <= budget) low = mid;
    else high = mid - 1;
  }
  return `${chars
    .slice(0, low)
    .join("")
    .replace(/(?:\[msg:[^\]]*|&[a-z]*)$/u, "")}…`;
}

const LAST_SECTION_RESERVE = 0.25;

export function fitSummary(sections: SegmentCheckpoint["sections"], budget: number) {
  const all = sections.map((section) => `## ${section.heading}\n${escapePromptData(section.body)}`);
  const full = all.join("\n");
  if (estimateTextTokens(full) <= budget) return full;
  const last = all.pop() ?? "";
  const reserve = Math.min(estimateTextTokens(last), Math.floor(budget * LAST_SECTION_RESERVE));
  const available = Math.max(0, budget - reserve - 1);
  const headings = sections.slice(0, -1).map((s) => `## ${s.heading}\n`);
  let remaining = available - estimateTextTokens(headings.join("\n")) - all.length;
  let body: string;
  if (remaining < all.length * 2) {
    body = fitText(all.join("\n"), available);
  } else {
    // Redistribute unused room from short sections before cutting long ones.
    const bodies = sections.slice(0, -1).map((s) => escapePromptData(s.body));
    const order = bodies
      .map((text, i) => ({ i, cost: estimateTextTokens(text) }))
      .sort((a, b) => a.cost - b.cost);
    for (const [n, { i }] of order.entries()) {
      const fitted = fitText(bodies[i] ?? "", Math.floor(remaining / (order.length - n)));
      bodies[i] = fitted;
      remaining -= estimateTextTokens(fitted);
    }
    body = headings.map((h, i) => h + bodies[i]).join("\n");
  }
  const hints = fitText(last, Math.max(reserve, budget - estimateTextTokens(body) - 1));
  return [body, hints].filter(Boolean).join("\n");
}

export function buildHandoffXml(input: {
  readonly history: SegmentHistory;
  readonly checkpoint: SegmentCheckpoint;
  readonly ledger: readonly WorkingStateEntry[];
  readonly rules: readonly string[];
  readonly pending: readonly string[];
  readonly budget: number;
  readonly cut: number;
  readonly archivedCount: number;
  readonly nowMs: number;
  readonly topicId?: string | null;
  readonly topicNotes?: readonly string[];
  readonly runningSource?: string | undefined;
  readonly reason?: string | undefined;
}) {
  const { checkpoint, history, budget, cut } = input;
  const archived = history.messages.slice(0, cut);
  const latest = input.runningSource ?? archived.at(-1)?.id;
  if (!latest) return null;
  const anchor = `[msg:${escapePromptData(latest)}]`;
  const compose = (summary: string, ledger: string, extra: string) =>
    [
      "<handoff-summary>",
      ledger,
      `<segment archived="${input.archivedCount + cut}">${anchor} ${summary}</segment>`,
      extra,
      "</handoff-summary>",
    ]
      .filter(Boolean)
      .join("\n");
  const room = budget - estimateTextTokens(compose("", "", "")) - 4;
  if (room < 8) return null;
  const statusShare = Math.floor(room * 0.15);
  const topicShare = Math.floor(room * 0.1);
  const baseLedger = Math.min(FULL_BLOCK_LEDGER_TOKENS, Math.floor(room * 0.25));
  const notes = [
    ...(input.reason ? [input.reason] : []),
    ...fileAnchors(coveredReceipts(history, cut)),
    ...(input.pending.length ? ["【未决事项（优先跟进）】", ...input.pending] : []),
    ...input.rules,
  ];
  const status = fitText(escapePromptData(notes.join("\n")), statusShare);
  const topics = fitText(escapePromptData((input.topicNotes ?? []).join("\n")), topicShare);
  const extra = [status, topics].filter(Boolean).join("\n");
  const ledgerBudget =
    baseLedger +
    Math.max(0, statusShare - estimateTextTokens(status)) +
    Math.max(0, topicShare - estimateTextTokens(topics));
  const ledger = renderWorkingStateHeader(input.ledger, input.nowMs, ledgerBudget, input.topicId);
  const summary = fitSummary(checkpoint.sections, room - ledger.tokens - estimateTextTokens(extra));
  const xml = compose(summary, ledger.text, extra);
  return { xml, ledgerGrowth: Math.max(0, baseLedger - ledger.tokens), ledgerBudget };
}

export function retainedHistory(history: SegmentHistory, cut: number, xml: string): SegmentHistory {
  const messages = history.messages.slice(cut);
  const current = {
    ...history,
    messages,
    handoffSummary: xml,
    boundaryMsgId: history.messages[cut - 1]?.id ?? history.boundaryMsgId,
  };
  return { ...current, receipts: coveredReceipts(current, messages.length) };
}

export function activeHistory(
  history: SegmentHistory,
  inputMessageId: string | null,
): SegmentHistory {
  const end = inputMessageId ? history.messages.findIndex((m) => m.id === inputMessageId) : -1;
  const messages: readonly Message[] = end >= 0 ? history.messages.slice(0, end) : history.messages;
  return {
    ...history,
    messages,
    receipts: coveredReceipts({ ...history, messages }, messages.length),
  };
}
