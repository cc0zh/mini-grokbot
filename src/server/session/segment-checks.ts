import { createHash } from "node:crypto";
import type { Message } from "../../shared/session-protocol.js";
import type { measurePair } from "./context-footprint.js";
import type { ToolReceiptReplayRow } from "./session-types.js";

export interface SegmentHistory {
  readonly messages: readonly Message[];
  readonly receipts: readonly ToolReceiptReplayRow[];
  readonly handoffSummary: string | null;
  readonly boundaryMsgId: string | null;
}

export function coveredReceipts(history: SegmentHistory, count: number) {
  const ids = new Set<string>();
  const runs = new Set<string>();
  for (const msg of history.messages.slice(0, count)) {
    ids.add(msg.id);
    if (msg.author === "assistant") runs.add(msg.runId);
  }
  return history.receipts.filter(
    (r) => runs.has(r.runId) || (r.inputMessageId && ids.has(r.inputMessageId)),
  );
}

export function segmentPrefixDigest(history: SegmentHistory, coveredCount: number) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([history.boundaryMsgId, history.handoffSummary])).update("\n");
  for (const m of history.messages.slice(0, coveredCount))
    hash.update(JSON.stringify(m)).update("\n");
  for (const receipt of coveredReceipts(history, coveredCount))
    hash.update(JSON.stringify(receipt)).update("\n");
  return hash.digest("hex");
}

export interface SegmentFence {
  readonly runEpoch: number;
  readonly coveredCount: number;
  readonly prefixDigest: string;
}

export function prefixConflict(fence: SegmentFence, runEpoch: number, history: SegmentHistory) {
  if (fence.runEpoch !== runEpoch) return "epoch_changed";
  if (
    history.messages.length < fence.coveredCount ||
    segmentPrefixDigest(history, fence.coveredCount) !== fence.prefixDigest
  )
    return "prefix_changed";
  return null;
}

export function fitsFinalRequest(pair: ReturnType<typeof measurePair>, limit: number) {
  return (
    pair.after.inputTokens <= limit && pair.after.serializedBytes <= pair.before.serializedBytes
  );
}

interface SegmentSize {
  readonly softLine: number;
  readonly currentTokens: number;
  readonly prefixTokens: number;
  readonly afterTokens: number;
  readonly ledgerGrowth: number;
}

export function overSoftLineOnlyByTail(input: SegmentSize) {
  const { softLine, currentTokens, prefixTokens, afterTokens, ledgerGrowth } = input;
  return (
    prefixTokens < afterTokens &&
    prefixTokens + ledgerGrowth <= Math.floor(softLine * 0.8) &&
    afterTokens + ledgerGrowth < currentTokens
  );
}

export function checkSegmentSize(input: SegmentSize) {
  const after = input.afterTokens + input.ledgerGrowth;
  if (after >= input.currentTokens) return "not_smaller";
  if (after > Math.floor(input.softLine * 0.8) && !overSoftLineOnlyByTail(input))
    return "over_soft_line";
  return "fits";
}
