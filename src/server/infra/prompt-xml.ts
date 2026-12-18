import type {
  MemoryKind,
  MemoryScope,
  MemorySource,
  MemoryStatus,
} from "../../shared/memory-protocol.js";
import type { VerificationStatus } from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";

export const DESK_UPDATES_OPEN_TAG = "<desk-updates";
export const DESK_UPDATES_CLOSE_TAG = "</desk-updates>";
export const DESK_STEER_OPEN_TAG = "<steer>";
export const DESK_STEER_CLOSE_TAG = "</steer>";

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
  return Buffer.byteLength(text, "utf8");
}

export function estimateMessageListTokens(messages: readonly { readonly text: string }[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 6 + estimateTextTokens(msg.text);
  }
  return total;
}

export function extractBrief(prompt: string, maxChars = 30): string {
  const firstMeaningful =
    prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("【") && !line.startsWith("[")) ?? prompt;
  const cleaned = firstMeaningful
    .replace(/^(?:好的|行|嗯|ok|OK)\s*[，,：:、]?\s*/u, "")
    .replace(/^(?:请帮我|请|帮我|麻烦|协助|执行[:：]?)\s*/u, "")
    .replace(/\s+/g, " ")
    .trim();
  const clause = cleaned.split(/[。！？；;\n]/u)[0]?.trim() || cleaned || "执行主题任务";
  const chars = [...clause];
  return chars.length <= maxChars
    ? clause
    : `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

export interface MemorySummaryItem {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly topicId: string | null;
  readonly kind: MemoryKind;
  readonly summary: string;
  readonly source: MemorySource;
  readonly status: MemoryStatus;
  readonly updatedAt: string;
  readonly relPath?: string | null | undefined;
  readonly livenessNotice?: string | null | undefined;
}

export interface FrozenSessionL1Memory {
  readonly items: readonly MemorySummaryItem[];
  readonly l2RemainingCount: number;
  readonly byteLength: number;
  readonly frozenAt: string;
}

export type DeskQueuedUpdateKind =
  | "worker_done"
  | "worker_waiting_user"
  | "worker_ask"
  | "worker_stalled"
  | "worker_error"
  | "worker_interrupted"
  | "dispatch_canceled"
  | "workflow_waiting_human"
  | "workflow_completed"
  | "workflow_failed";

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
