import type {
  MemoryKind,
  MemoryScope,
  MemorySource,
  MemoryStatus,
} from "../../shared/memory-protocol.js";
import type { VerificationStatus } from "../../shared/session-protocol.js";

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

export function formatMemoryIndexXml(
  memoryIndex?: readonly MemorySummaryItem[],
  l2RemainingCount = 0,
): string {
  const items = memoryIndex ?? [];
  if (items.length === 0 && l2RemainingCount <= 0) return "";
  const lines = items.map((item) => {
    const pathAttr = item.relPath ? ` path="${escapeXmlAttr(item.relPath)}"` : "";
    const noticeSuffix = item.livenessNotice ? ` ${item.livenessNotice}` : "";
    return `  <item id="${escapeXmlAttr(item.id)}" scope="${escapeXmlAttr(item.scope)}" kind="${escapeXmlAttr(item.kind)}" source="${escapeXmlAttr(item.source)}"${pathAttr}>${escapePromptData(`${item.summary}${noticeSuffix}`)}</item>`;
  });
  if (l2RemainingCount > 0) {
    lines.push(
      `  <l2-stock remaining="${l2RemainingCount}">另有 ${l2RemainingCount} 条历史经验留存 L2，按需调用 memory_search(query) 检索或 memory_read(id) 精读。</l2-stock>`,
    );
  }
  return `<memory-index hint="use memory_read(id) or memory_search(query) for L2 detail">\n${lines.join("\n")}\n</memory-index>`;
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
