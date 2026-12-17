import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  ImageContent,
  ProviderId,
  TextContent,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import type { Message } from "../contracts/domain.js";
import type { ToolReceiptReplayRow } from "../contracts/receipt-schemas.js";

export interface PromptVisionLookup {
  readonly supportsVision: boolean;
  readonly attachmentCas?:
    | {
        get(sha256: string): { readonly mimeType: string; readonly bytes: Uint8Array } | null;
      }
    | null
    | undefined;
}
type VisionHydrationOptions = PromptVisionLookup;

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export type HistoryModelMeta = {
  api: Api;
  provider: ProviderId;
  id: string;
};

export const DEFAULT_HISTORY_MODEL: HistoryModelMeta = {
  api: "openai-completions",
  provider: "openai",
  id: "history",
};

const INTERRUPTED_RUN_REPLAY_NOTE = "[本轮执行中断，以上为已落盘工具回执。]";

export function makeAssistantMsg(
  text: string,
  timestamp: number,
  modelMeta: HistoryModelMeta,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: modelMeta.api,
    provider: modelMeta.provider,
    model: modelMeta.id,
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp,
  };
}

function hydrateReplayReceiptContent(
  row: ToolReceiptReplayRow,
  vision?: VisionHydrationOptions,
): (TextContent | ImageContent)[] {
  const textPart: TextContent = { type: "text", text: row.replayText };
  if (!vision?.supportsVision || row.folded || !row.ok) return [textPart];
  if (!row.replayText.includes('"visionInjected":true')) return [textPart];
  try {
    const parsed = JSON.parse(row.replayText) as {
      kind?: unknown;
      visionInjected?: unknown;
      casSha256?: unknown;
    };
    if (
      parsed.kind !== "image" ||
      parsed.visionInjected !== true ||
      typeof parsed.casSha256 !== "string"
    ) {
      return [textPart];
    }
    const rec = vision.attachmentCas?.get(parsed.casSha256);
    if (!rec) return [textPart];
    return [
      textPart,
      {
        type: "image",
        mimeType: rec.mimeType,
        data: Buffer.from(rec.bytes).toString("base64"),
      },
    ];
  } catch {
    return [textPart];
  }
}

function safeParseToolArgs(argsJson: string): ToolCall["arguments"] {
  try {
    const parsed = JSON.parse(argsJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ToolCall["arguments"])
      : {};
  } catch {
    return {};
  }
}

function buildReceiptToolCallGroup(
  group: readonly [ToolReceiptReplayRow, ...ToolReceiptReplayRow[]],
  modelMeta: HistoryModelMeta,
  vision?: VisionHydrationOptions,
): [AssistantMessage, ...ToolResultMessage[]] {
  const first = group[0];
  const firstTs = Number.isFinite(Date.parse(first.createdAt)) ? Date.parse(first.createdAt) : 0;
  const callMsg: AssistantMessage = {
    role: "assistant",
    content: group.map((r) => ({
      type: "toolCall" as const,
      id: r.toolCallId || r.receiptId,
      name: r.toolName,
      arguments: safeParseToolArgs(r.argsJson),
    })),
    api: modelMeta.api,
    provider: modelMeta.provider,
    model: modelMeta.id,
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: firstTs,
  };
  const resultMsgs: ToolResultMessage[] = group.map((r) => {
    const rts = Number.isFinite(Date.parse(r.createdAt)) ? Date.parse(r.createdAt) : 0;
    return {
      role: "toolResult",
      toolCallId: r.toolCallId || r.receiptId,
      toolName: r.toolName,
      content: hydrateReplayReceiptContent(r, vision),
      isError: !r.ok,
      timestamp: rts,
    };
  });
  return [callMsg, ...resultMsgs];
}

export function appendReplayReceiptsForRun(
  out: AgentMessage[],
  receipts: readonly ToolReceiptReplayRow[],
  modelMeta: HistoryModelMeta,
  vision?: VisionHydrationOptions,
): void {
  let idx = 0;
  while (idx < receipts.length) {
    const head = receipts[idx];
    if (!head) break;
    const turnIdx = head.llmTurnIndex ?? 0;
    const group: [ToolReceiptReplayRow, ...ToolReceiptReplayRow[]] = [head];
    idx += 1;
    while (turnIdx > 0 && idx < receipts.length) {
      const next = receipts[idx];
      if (!next || (next.llmTurnIndex ?? 0) !== turnIdx) break;
      group.push(next);
      idx += 1;
    }
    out.push(...buildReceiptToolCallGroup(group, modelMeta, vision));
  }
}

export function indexReplayReceipts(
  retainedMessages: readonly Message[],
  replayReceipts?: readonly ToolReceiptReplayRow[],
): {
  byAssistantRun: Map<string, ToolReceiptReplayRow[]>;
  orphanByInputMsg: Map<string, ToolReceiptReplayRow[]>;
} | null {
  if (!replayReceipts?.length) {
    return null;
  }
  const claimedRunIds = new Set<string>();
  for (const msg of retainedMessages) {
    if (msg.author === "assistant" && msg.runId) {
      claimedRunIds.add(msg.runId);
    }
  }
  const byAssistantRun = new Map<string, ToolReceiptReplayRow[]>();
  const orphanByInputMsg = new Map<string, ToolReceiptReplayRow[]>();
  for (const r of replayReceipts) {
    if (claimedRunIds.has(r.runId)) {
      const list = byAssistantRun.get(r.runId) ?? [];
      list.push(r);
      byAssistantRun.set(r.runId, list);
    } else if (r.inputMessageId) {
      const list = orphanByInputMsg.get(r.inputMessageId) ?? [];
      list.push(r);
      orphanByInputMsg.set(r.inputMessageId, list);
    }
  }
  return { byAssistantRun, orphanByInputMsg };
}

export function appendOrphanReplayForUserMessage(
  out: AgentMessage[],
  orphanReceipts: readonly ToolReceiptReplayRow[] | undefined,
  fallbackTs: number,
  modelMeta: HistoryModelMeta,
  vision?: VisionHydrationOptions,
): void {
  if (!orphanReceipts?.length) return;
  appendReplayReceiptsForRun(out, orphanReceipts, modelMeta, vision);
  const lastIso = orphanReceipts.at(-1)?.createdAt;
  const parsedTs = lastIso ? Date.parse(lastIso) : Number.NaN;
  const endTs = Number.isFinite(parsedTs) ? parsedTs : fallbackTs;
  out.push(makeAssistantMsg(INTERRUPTED_RUN_REPLAY_NOTE, endTs, modelMeta));
}
