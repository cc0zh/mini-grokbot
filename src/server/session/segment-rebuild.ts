import type { Message as NativeMessage, SystemMessage } from "@earendil-works/pi-ai";
import type { Message } from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { isFileTargetTool, isTreeHashExecTool } from "../infra/exec-argv.js";
import { escapePromptData, escapeXmlAttr } from "../infra/prompt-xml.js";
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
import type { WorkingStateEntry } from "./working-state.js";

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
      omittedCount: 0,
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

function renderLedger(entries: readonly WorkingStateEntry[], budget: number) {
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries.filter((e) => e.status === "active").reverse()) {
    const head = `<entry id="${escapeXmlAttr(entry.id)}" kind="${entry.kind}">[msg:${escapePromptData(entry.sourceMessageId)}] `;
    const tail = "</entry>";
    const room = budget - used - estimateTextTokens(head + tail) - 2;
    if (room < 8) break;
    const text = escapePromptData(
      entry.text + (entry.replaces ? `（已推翻原话 ${entry.replaces}）` : ""),
    );
    const line = head + fitText(text, room) + tail;
    lines.push(line);
    used += estimateTextTokens(`${line}\n`);
  }
  return lines.join("\n");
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
      `<working-state>${ledger}</working-state>`,
      `<segment archived="${input.archivedCount + cut}">${anchor} ${summary}</segment>`,
      extra,
      "</handoff-summary>",
    ]
      .filter(Boolean)
      .join("\n");
  const room = budget - estimateTextTokens(compose("", "", "")) - 4;
  if (room < 8) return null;
  const ledgerBudget = Math.floor(room * 0.4);
  const ledger = renderLedger(input.ledger, ledgerBudget);
  const notes = [
    ...(input.reason ? [input.reason] : []),
    ...fileAnchors(coveredReceipts(history, cut)),
    ...(input.pending.length ? ["【未决事项（优先跟进）】", ...input.pending] : []),
    ...input.rules,
  ];
  const spare = room - estimateTextTokens(ledger);
  const extra = fitText(escapePromptData(notes.join("\n")), Math.floor(spare * 0.45));
  const summary = fitText(escapePromptData(checkpoint.summary), spare - estimateTextTokens(extra));
  const xml = compose(summary, ledger, extra);
  return { xml, ledgerGrowth: Math.max(0, ledgerBudget - estimateTextTokens(ledger)) };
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
