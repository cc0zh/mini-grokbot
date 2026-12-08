import type { DatabaseSync } from "node:sqlite";
import type { Message, SessionHandoffResult } from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import {
  archiveStandaloneSessionRow,
  createStandaloneSessionRow,
  getStandaloneSessionRow,
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
  setThreadHandoffBoundary,
} from "../state/standalone-sessions.js";

const DEFAULT_SESSION_ROLL_TOKENS = 32_000;

export function estimateMessageListTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const msg of messages) {
    let nonAscii = 0;
    let ascii = 0;
    for (let i = 0; i < msg.text.length; i += 1) {
      if (msg.text.charCodeAt(i) > 127) nonAscii += 1;
      else ascii += 1;
    }
    total += 6 + Math.ceil(ascii / 4 + nonAscii * 1.6);
  }
  return total;
}

export function resolveSessionRollThreshold(env: NodeJS.ProcessEnv): number {
  const raw = env.SESSION_ROLL_TOKENS?.trim();
  if (!raw) return DEFAULT_SESSION_ROLL_TOKENS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_ROLL_TOKENS;
}

export function buildCompactHandoffSummary(
  messages: readonly Message[],
  prevSummary: string | null,
  reason?: string,
  anchors?: {
    openAttentions?: readonly string[];
    activeWorkers?: readonly string[];
  },
): string {
  const recentUsers = messages
    .filter((m) => m.author === "user" && !m.text.trim().startsWith("<desk-updates"))
    .slice(-4)
    .map((m) => `- 用户诉求：${m.text.replace(/\s+/g, " ").trim().slice(0, 140)}`);
  const recentBots = messages
    .filter((m) => m.author === "bot")
    .slice(-3)
    .map((m) => `- 最新进展：${m.text.replace(/\s+/g, " ").trim().slice(0, 160)}`);
  const unresolvedLines = [
    ...(anchors?.openAttentions ?? []).slice(0, 5).map((item) => `- 待拍板：${item}`),
    ...(anchors?.activeWorkers ?? []).slice(0, 5).map((item) => `- 推进中：${item}`),
  ];
  const lines = [
    reason ? `【交接原因】${reason}` : "【自动滚动交接摘要】",
    ...(unresolvedLines.length > 0 ? ["【未决事项（优先跟进）】", ...unresolvedLines] : []),
    ...(prevSummary ? [`前序摘要：${prevSummary.slice(0, 220)}`] : []),
    ...recentUsers,
    ...recentBots,
  ];
  return lines.join("\n").slice(0, 1200);
}

/**
 * Checks whether a parent session (`secretary` or `standalone`) has crossed the token
 * budget and executes a zero-clutter rolling handoff when triggered or forced.
 */
export function rollSessionIfNeeded(
  db: DatabaseSync,
  store: CommandDeskStore,
  threadId: string,
  options: { thresholdTokens: number; force?: boolean; reason?: string },
): SessionHandoffResult | null {
  return store.transaction(() => {
    const kind = store.getThreadKind(threadId);
    if (!kind || kind === "worker") return null;

    const activeMessages = listMessagesSinceHandoffBoundary(db, threadId);
    const estimatedTokens = estimateMessageListTokens(activeMessages);
    const prev = getThreadHandoffContext(db, threadId);

    if (!options.force && estimatedTokens < options.thresholdTokens) {
      return {
        rolled: false,
        previousSessionId: threadId,
        activeSessionId: threadId,
        handoffSummary: prev.handoffSummary,
        estimatedTokens,
      };
    }

    const scopedTopicId =
      kind === "standalone" ? (getStandaloneSessionRow(db, threadId)?.topicId ?? null) : null;
    const openAttentions = store
      .listAttentionItems({ status: "open", ...(scopedTopicId ? { topicId: scopedTopicId } : {}) })
      .map((item) => {
        const summary =
          typeof item.payload.summary === "string"
            ? item.payload.summary
            : typeof item.payload.question === "string"
              ? item.payload.question
              : item.type;
        return `${item.type}: ${summary.replace(/\s+/g, " ").trim().slice(0, 90)}`;
      });
    const activeWorkers = store
      .listWorkerSessions(scopedTopicId ?? undefined)
      .filter(
        (w) =>
          w.workerState === "running" ||
          w.workerState === "waiting_user" ||
          w.workerState === "stalled",
      )
      .map(
        (w) =>
          `${w.name}(${w.workerState})${w.lastReceipt?.summary ? `: ${w.lastReceipt.summary.slice(0, 60)}` : ""}`,
      );
    const handoffSummary = buildCompactHandoffSummary(
      activeMessages,
      prev.handoffSummary,
      options.reason,
      { openAttentions, activeWorkers },
    );
    const latestMsgId = activeMessages.at(-1)?.id ?? prev.boundaryMsgId;

    if (kind === "secretary") {
      setThreadHandoffBoundary(db, threadId, handoffSummary, latestMsgId);
      return {
        rolled: true,
        previousSessionId: threadId,
        activeSessionId: threadId,
        handoffSummary,
        estimatedTokens,
      };
    }

    const oldSession = getStandaloneSessionRow(db, threadId);
    if (!oldSession) return null;
    archiveStandaloneSessionRow(db, threadId);
    const nextSession = createStandaloneSessionRow(db, {
      name: oldSession.name,
      topicId: oldSession.topicId,
      parentThreadId: oldSession.id,
      handoffSummary,
    });
    return {
      rolled: true,
      previousSessionId: oldSession.id,
      activeSessionId: nextSession.id,
      handoffSummary,
      estimatedTokens,
    };
  });
}
