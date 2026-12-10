import type { DatabaseSync } from "node:sqlite";
import type { Message, SessionHandoffResult, SessionKind } from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import { listActiveRulesForPrompt, listMemoryItems } from "../state/memory.js";
import { isThreadEpochCurrent } from "../state/runtime-state.js";
import {
  archiveStandaloneSessionRow,
  createStandaloneSessionRow,
  getStandaloneSessionRow,
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
  setThreadHandoffBoundary,
} from "../state/standalone-sessions.js";
import { getTaskMeta, isMessageExcludedByRewind } from "../state/task-meta.js";
import type { DeskRuntimeContext } from "./desk-types.js";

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

const HARD_RULES_HEADER = "【硬规矩与长期约束（必须持续遵守）】";
const UNRESOLVED_HEADER = "【未决事项（优先跟进）】";
const ROLLED_COUNT_RE = /^【已滚动归档消息】累计\s*(\d+)\s*条/;
const INLINE_CONSTRAINT_RE =
  /(?:硬性规则|硬规矩|严禁|禁止|必须|务必|绝对不|切勿|底线|约束|原则|要求[:：]|never\b|must\b|do not\b|don't\b)/i;
const MAX_HANDOFF_SUMMARY_CHARS = 1600;

function extractInlineConstraints(messages: readonly Message[]): string[] {
  const out: string[] = [];
  for (const msg of messages) {
    if (msg.author !== "user" || msg.text.trim().startsWith("<desk-updates")) continue;
    for (const rawClause of msg.text.split(/[\r\n。！？!?]+/u)) {
      const clause = rawClause.replace(/\s+/g, " ").trim();
      if (clause.length < 4 || !INLINE_CONSTRAINT_RE.test(clause)) continue;
      out.push(clause.slice(0, 120));
    }
  }
  return out;
}

function extractPrevHandoffMeta(prevSummary: string | null): {
  pinnedRules: string[];
  prevRolledCount: number;
  narrative: string;
} {
  if (!prevSummary) return { pinnedRules: [], prevRolledCount: 0, narrative: "" };
  const pinnedRules: string[] = [];
  const narrativeLines: string[] = [];
  let prevRolledCount = 0;
  let inRulesSection = false;
  for (const rawLine of prevSummary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === HARD_RULES_HEADER) {
      inRulesSection = true;
      continue;
    }
    if (line.startsWith("【")) {
      inRulesSection = false;
      const rolledMatch = ROLLED_COUNT_RE.exec(line);
      if (rolledMatch) {
        prevRolledCount = Number.parseInt(rolledMatch[1] ?? "0", 10) || 0;
        continue;
      }
      if (line.startsWith("【交接原因】") || line === "【自动滚动交接摘要】") {
        continue;
      }
    }
    if (inRulesSection && line.startsWith("- ")) {
      const rule = line.slice(2).trim();
      if (rule) pinnedRules.push(rule);
      continue;
    }
    narrativeLines.push(line);
  }
  return {
    pinnedRules,
    prevRolledCount,
    narrative: narrativeLines.join(" ").replace(/\s+/g, " ").trim(),
  };
}

export function buildCompactHandoffSummary(
  messages: readonly Message[],
  prevSummary: string | null,
  reason?: string,
  anchors?: {
    openAttentions?: readonly string[];
    activeWorkers?: readonly string[];
    hardRules?: readonly string[];
    rolledMessageCount?: number;
  },
): string {
  const prevMeta = extractPrevHandoffMeta(prevSummary);
  const inlineConstraints = extractInlineConstraints(messages);
  const mergedRules = [
    ...new Set([...(anchors?.hardRules ?? []), ...prevMeta.pinnedRules, ...inlineConstraints]),
  ]
    .map((rule) => rule.replace(/\s+/g, " ").trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 8);
  const rolledThisTurn = messages.length;
  const totalRolled = anchors?.rolledMessageCount ?? prevMeta.prevRolledCount + rolledThisTurn;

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

  // Priority-ordered pinned lines (never truncated by narrative history)
  const pinnedLines = [
    reason ? `【交接原因】${reason}` : "【自动滚动交接摘要】",
    ...(mergedRules.length > 0
      ? [HARD_RULES_HEADER, ...mergedRules.map((rule) => `- ${rule}`)]
      : []),
    ...(unresolvedLines.length > 0 ? [UNRESOLVED_HEADER, ...unresolvedLines] : []),
    `【已滚动归档消息】累计 ${totalRolled} 条（本轮归档 ${rolledThisTurn} 条）`,
  ];
  const tailLines = [
    ...(prevMeta.narrative ? [`前序摘要：${prevMeta.narrative.slice(0, 220)}`] : []),
    ...recentUsers,
    ...recentBots,
  ];

  const pinnedText = pinnedLines.join("\n");
  if (pinnedText.length >= MAX_HANDOFF_SUMMARY_CHARS) {
    return pinnedText.slice(0, MAX_HANDOFF_SUMMARY_CHARS);
  }
  const out = [...pinnedLines];
  let used = pinnedText.length;
  for (const line of tailLines) {
    const remaining = MAX_HANDOFF_SUMMARY_CHARS - used - 1;
    if (remaining <= 16) break;
    const fitted = line.length <= remaining ? line : `${line.slice(0, remaining - 1)}…`;
    out.push(fitted);
    used += 1 + fitted.length;
  }
  return out.join("\n");
}

export interface CompactionEvaluation {
  kind: "secretary" | "standalone" | "worker";
  shouldRoll: boolean;
  summary: string;
  keepFromMessageId: string | null;
  estimatedTokens: number;
}

/**
 * Evaluates whether any session (`secretary`, `standalone`, or `worker`) has crossed
 * the token budget and builds a compact, rule-preserving handoff summary.
 */
export function evaluateSessionCompaction(
  db: DatabaseSync,
  store: CommandDeskStore,
  threadId: string,
  options: { thresholdTokens: number; force?: boolean; reason?: string },
): CompactionEvaluation | null {
  const kind = store.getThreadKind(threadId);
  if (!kind) return null;

  const rawActive = listMessagesSinceHandoffBoundary(db, threadId);
  const taskMeta = kind === "worker" ? getTaskMeta(db, threadId) : null;
  const activeMessages = taskMeta
    ? rawActive.filter((m) => !isMessageExcludedByRewind(m.id, taskMeta.rewoundMessageGroups))
    : rawActive;
  const estimatedTokens = estimateMessageListTokens(activeMessages);
  const prev = getThreadHandoffContext(db, threadId);

  if (!options.force && estimatedTokens < options.thresholdTokens) {
    return {
      kind,
      shouldRoll: false,
      summary: prev.handoffSummary ?? "",
      keepFromMessageId: prev.boundaryMsgId,
      estimatedTokens,
    };
  }

  const scopedTopicId =
    kind === "worker"
      ? (store.getWorkerSession(threadId)?.topicId ?? null)
      : kind === "standalone"
        ? (getStandaloneSessionRow(db, threadId)?.topicId ?? null)
        : null;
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
  const rules = listActiveRulesForPrompt(db, scopedTopicId);
  const activeTopicIds = new Set(
    store
      .listTopics()
      .filter((topic) => !topic.archivedAt)
      .map((topic) => topic.id),
  );
  const topicRules = scopedTopicId
    ? rules.topicRules
    : listMemoryItems(db, {
        scope: "topic",
        kind: "rule",
        status: "active",
        limit: 12,
      }).filter((item) => item.topicId !== null && activeTopicIds.has(item.topicId));
  const hardRules = [...rules.globalRules, ...topicRules]
    .map((item) => item.summary.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const summary = buildCompactHandoffSummary(activeMessages, prev.handoffSummary, options.reason, {
    openAttentions,
    activeWorkers,
    hardRules,
  });
  return {
    kind,
    shouldRoll: true,
    summary,
    keepFromMessageId: activeMessages.at(-1)?.id ?? prev.boundaryMsgId,
    estimatedTokens,
  };
}

/**
 * Checks whether any session (`secretary`, `standalone`, or `worker`) has crossed the token
 * budget and executes a zero-clutter rolling handoff when triggered or forced.
 * Workers and secretary roll in-place; standalone sessions roll into a linked child session.
 */
export function rollSessionIfNeeded(
  db: DatabaseSync,
  store: CommandDeskStore,
  threadId: string,
  options: { thresholdTokens: number; force?: boolean; reason?: string },
): SessionHandoffResult | null {
  return store.transaction(() => {
    const evaluated = evaluateSessionCompaction(db, store, threadId, options);
    if (!evaluated) return null;

    if (!evaluated.shouldRoll) {
      return {
        rolled: false,
        previousSessionId: threadId,
        activeSessionId: threadId,
        handoffSummary: evaluated.summary || null,
        estimatedTokens: evaluated.estimatedTokens,
      };
    }

    if (evaluated.kind === "secretary" || evaluated.kind === "worker") {
      setThreadHandoffBoundary(db, threadId, evaluated.summary, evaluated.keepFromMessageId);
      return {
        rolled: true,
        previousSessionId: threadId,
        activeSessionId: threadId,
        handoffSummary: evaluated.summary,
        estimatedTokens: evaluated.estimatedTokens,
      };
    }

    const oldSession = getStandaloneSessionRow(db, threadId);
    if (!oldSession) return null;
    archiveStandaloneSessionRow(db, threadId);
    const nextSession = createStandaloneSessionRow(db, {
      name: oldSession.name,
      topicId: oldSession.topicId,
      parentThreadId: oldSession.id,
      handoffSummary: evaluated.summary,
    });
    return {
      rolled: true,
      previousSessionId: oldSession.id,
      activeSessionId: nextSession.id,
      handoffSummary: evaluated.summary,
      estimatedTokens: evaluated.estimatedTokens,
    };
  });
}

export function applySessionCompactionRoll(
  ctx: DeskRuntimeContext,
  threadId: string,
  sessionKind: SessionKind,
  expectedEpoch?: number,
): void {
  const rolled = ctx.store.transaction(() => {
    if (expectedEpoch !== undefined && !isThreadEpochCurrent(ctx.db, threadId, expectedEpoch)) {
      return null;
    }
    const decision = evaluateSessionCompaction(ctx.db, ctx.store, threadId, {
      thresholdTokens: resolveSessionRollThreshold(ctx.env),
    });
    if (!decision?.shouldRoll) return null;
    if (sessionKind === "secretary" || sessionKind === "worker") {
      setThreadHandoffBoundary(ctx.db, threadId, decision.summary, decision.keepFromMessageId);
      return threadId;
    }
    const oldSession = getStandaloneSessionRow(ctx.db, threadId);
    if (!oldSession) return null;
    archiveStandaloneSessionRow(ctx.db, threadId);
    const nextSession = createStandaloneSessionRow(ctx.db, {
      name: oldSession.name,
      topicId: oldSession.topicId,
      parentThreadId: oldSession.id,
      handoffSummary: decision.summary,
    });
    return nextSession.id;
  });
  if (rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled,
      ...(sessionKind === "worker" ? { workerSessionId: threadId } : {}),
    });
  }
}
