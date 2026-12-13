import {
  type AttentionItem,
  estimateMessageListTokens,
  FILE_TARGET_TOOL_SET,
  type Message,
  type SessionHandoffResult,
  type SessionKind,
  type ToolReceiptReplayRow,
  TREE_HASH_EXEC_TOOL_SET,
} from "../contracts/index.js";
import { CompactionPolicy } from "../governance/content-policies.js";
import { AttentionPolicy, DispatchPolicy } from "../governance/execution-policies.js";
import type { DeskStore } from "../state/desk-store.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import type { DeskRuntimeContext } from "./desk-types.js";

export { estimateMessageListTokens };

export function resolveSessionRollThreshold(env: NodeJS.ProcessEnv): number {
  const raw = env.SESSION_ROLL_TOKENS?.trim();
  if (!raw) return CompactionPolicy.DEFAULT_SESSION_ROLL_TOKENS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : CompactionPolicy.DEFAULT_SESSION_ROLL_TOKENS;
}

const HARD_RULES_HEADER = "【硬规矩与长期约束（必须持续遵守）】";
const WORKSPACE_PROGRESS_HEADER = "【工作区进度锚点】";
const MODIFIED_FILES_PREFIX = "- 已改动文件：";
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

function parsePrevProgressLine(line: string, pinnedFiles: string[]): void {
  if (!line.startsWith(MODIFIED_FILES_PREFIX)) return;
  for (const item of line.slice(MODIFIED_FILES_PREFIX.length).split(",")) {
    const trimmed = item.trim();
    if (trimmed) pinnedFiles.push(trimmed);
  }
}

function extractPrevHandoffMeta(prevSummary: string | null): {
  pinnedRules: string[];
  pinnedFiles: string[];
  prevRolledCount: number;
  narrative: string;
} {
  if (!prevSummary)
    return {
      pinnedRules: [],
      pinnedFiles: [],
      prevRolledCount: 0,
      narrative: "",
    };
  const pinnedRules: string[] = [];
  const pinnedFiles: string[] = [];
  const narrativeLines: string[] = [];
  let prevRolledCount = 0;
  let section: "none" | "rules" | "progress" = "none";
  for (const rawLine of prevSummary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === HARD_RULES_HEADER) {
      section = "rules";
      continue;
    }
    if (line === WORKSPACE_PROGRESS_HEADER) {
      section = "progress";
      continue;
    }
    if (line.startsWith("【")) {
      section = "none";
      const rolledMatch = ROLLED_COUNT_RE.exec(line);
      if (rolledMatch) {
        prevRolledCount = Number.parseInt(rolledMatch[1] ?? "0", 10) || 0;
        continue;
      }
      if (line.startsWith("【交接原因】") || line === "【自动滚动交接摘要】") {
        continue;
      }
    }
    if (section === "rules" && line.startsWith("- ")) {
      const rule = line.slice(2).trim();
      if (rule) pinnedRules.push(rule);
      continue;
    }
    if (section === "progress" && line.startsWith("- ")) {
      parsePrevProgressLine(line, pinnedFiles);
      continue;
    }
    narrativeLines.push(line);
  }
  return {
    pinnedRules,
    pinnedFiles,
    prevRolledCount,
    narrative: narrativeLines.join(" ").replace(/\s+/g, " ").trim(),
  };
}

function selectCompactionWindowReceipts(
  activeMessages: readonly Message[],
  receipts: readonly ToolReceiptReplayRow[],
): ToolReceiptReplayRow[] {
  const activeMsgIds = new Set<string>();
  const activeRunIds = new Set<string>();
  for (const msg of activeMessages) {
    activeMsgIds.add(msg.id);
    if (msg.author === "assistant" && msg.runId) activeRunIds.add(msg.runId);
  }
  return receipts.filter(
    (rec) =>
      activeRunIds.has(rec.runId) ||
      (typeof rec.inputMessageId === "string" && activeMsgIds.has(rec.inputMessageId)),
  );
}

function extractWorkspaceReceiptAnchors(receipts: readonly ToolReceiptReplayRow[]): {
  modifiedFiles: string[];
  recentReceiptAnchors: string[];
} {
  const modifiedFiles: string[] = [];
  const relevantReceipts: ToolReceiptReplayRow[] = [];
  for (const rec of receipts) {
    const isWrite = !rec.isReadTool && FILE_TARGET_TOOL_SET.has(rec.toolName);
    if (rec.ok && isWrite && rec.targetPath.length > 0 && !modifiedFiles.includes(rec.targetPath)) {
      modifiedFiles.push(rec.targetPath);
    }
    if (!rec.ok || isWrite || TREE_HASH_EXEC_TOOL_SET.has(rec.toolName)) {
      relevantReceipts.push(rec);
    }
  }
  const recentReceiptAnchors = relevantReceipts.slice(-4).map((rec) => {
    const argPart = rec.argsSummary ? `(${rec.argsSummary.slice(0, 48)})` : "";
    return `#${rec.receiptId} ${rec.toolName}${argPart} [${rec.ok ? "ok" : "failed"}]`;
  });
  return { modifiedFiles, recentReceiptAnchors };
}

function buildProgressAnchorLines(
  mergedFiles: readonly string[],
  recentReceiptAnchors: readonly string[] | undefined,
): string[] {
  const lines: string[] = [];
  if (mergedFiles.length > 0) {
    lines.push(`${MODIFIED_FILES_PREFIX}${mergedFiles.join(", ")}`);
  }
  for (const anchor of (recentReceiptAnchors ?? []).slice(0, 4)) {
    lines.push(`- 最近存根：${anchor}`);
  }
  return lines.length > 0 ? [WORKSPACE_PROGRESS_HEADER, ...lines] : [];
}

export function buildCompactHandoffSummary(
  messages: readonly Message[],
  prevSummary: string | null,
  reason?: string,
  anchors?: {
    openAttentions?: readonly string[];
    activeWorkers?: readonly string[];
    hardRules?: readonly string[];
    modifiedFiles?: readonly string[];
    recentReceiptAnchors?: readonly string[];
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
  const mergedFiles = [...new Set([...prevMeta.pinnedFiles, ...(anchors?.modifiedFiles ?? [])])]
    .filter(Boolean)
    .slice(0, 16);
  const rolledThisTurn = messages.length;
  const totalRolled = anchors?.rolledMessageCount ?? prevMeta.prevRolledCount + rolledThisTurn;

  const recentUsers = messages
    .filter((m) => m.author === "user" && !m.text.trim().startsWith("<desk-updates"))
    .slice(-4)
    .map((m) => `- 用户诉求：${m.text.replace(/\s+/g, " ").trim().slice(0, 140)}`);
  const recentAssistants = messages
    .filter((m) => m.author === "assistant")
    .slice(-3)
    .map((m) => `- 最新进展：${m.text.replace(/\s+/g, " ").trim().slice(0, 160)}`);
  const progressLines = buildProgressAnchorLines(mergedFiles, anchors?.recentReceiptAnchors);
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
    ...progressLines,
    ...(unresolvedLines.length > 0 ? [UNRESOLVED_HEADER, ...unresolvedLines] : []),
    `【已滚动归档消息】累计 ${totalRolled} 条（本轮归档 ${rolledThisTurn} 条）`,
  ];
  const tailLines = [
    ...(prevMeta.narrative ? [`前序摘要：${prevMeta.narrative.slice(0, 220)}`] : []),
    ...recentUsers,
    ...recentAssistants,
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

function summarizeAttentionForHandoff(item: AttentionItem): string {
  switch (item.type) {
    case "APPROVAL_DISPATCH":
      return item.payload.summary ?? item.payload.task ?? item.payload.prompt ?? item.type;
    case "NEED_DECISION":
      return item.payload.summary ?? item.payload.question ?? item.payload.reason ?? item.type;
    case "READY_FOR_REVIEW":
      return item.payload.summary ?? item.type;
    case "STALLED_OR_ERROR":
      return item.payload.summary ?? item.payload.blocker ?? item.type;
  }
}

export interface CompactionEvaluation {
  kind: SessionKind;
  shouldRoll: boolean;
  summary: string;
  keepFromMessageId: string | null;
  estimatedTokens: number;
}

/**
 * Role-colorblind evaluation of whether a session has crossed its token budget,
 * producing a rule-preserving handoff summary driven exclusively by `RoleCapabilities`.
 */
export function evaluateSessionCompaction(
  store: DeskStore,
  threadId: string,
  options: { thresholdTokens: number; force?: boolean; reason?: string },
): CompactionEvaluation | null {
  const kind = store.getThreadKind(threadId);
  if (!kind) return null;
  const caps = DispatchPolicy.resolveCapabilities(kind);

  const rawActive = store.sessions.listMessagesSinceHandoffBoundary(threadId);
  const taskMeta = caps.recordStructuredReceipt ? store.tasks.get(threadId) : null;
  const activeMessages = taskMeta
    ? rawActive.filter((m) => !isMessageExcludedByRewind(m.id, taskMeta.rewoundMessageGroups))
    : rawActive;
  const estimatedTokens = CompactionPolicy.estimateMessagesTokens(activeMessages);
  const prev = store.sessions.getHandoffContext(threadId);
  const shouldRoll = CompactionPolicy.shouldRollHandoff({
    estimatedTokens,
    thresholdTokens: options.thresholdTokens,
    ...(options.force !== undefined ? { force: options.force } : {}),
  });

  if (!shouldRoll) {
    return {
      kind,
      shouldRoll: false,
      summary: prev.handoffSummary ?? "",
      keepFromMessageId: prev.boundaryMsgId,
      estimatedTokens,
    };
  }

  const scopedTopicId = store.getThreadTopicId(threadId);
  const openAttentions = store
    .listAttentionItems({
      status: "open",
      ...(scopedTopicId ? { topicId: scopedTopicId } : {}),
    })
    .filter((item) => AttentionPolicy.isBlocking(item))
    .map((item) => {
      const summary = summarizeAttentionForHandoff(item);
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
  const rules = store.memory.listActiveRulesForPrompt(scopedTopicId);
  const activeTopicIds = new Set(
    store
      .listTopics()
      .filter((topic) => !topic.archivedAt)
      .map((topic) => topic.id),
  );
  const topicRules = scopedTopicId
    ? rules.topicRules
    : store.memory
        .list({
          scope: "topic",
          kind: "rule",
          status: "active",
          limit: 12,
        })
        .filter((item) => item.topicId !== null && activeTopicIds.has(item.topicId));
  const hardRules = [...rules.globalRules, ...topicRules]
    .map((item) => item.summary.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const workspaceAnchors = caps.recordStructuredReceipt
    ? extractWorkspaceReceiptAnchors(
        selectCompactionWindowReceipts(activeMessages, store.receipts.listReplayReceipts(threadId)),
      )
    : null;
  const summary = buildCompactHandoffSummary(activeMessages, prev.handoffSummary, options.reason, {
    openAttentions,
    activeWorkers,
    hardRules,
    ...(workspaceAnchors
      ? {
          modifiedFiles: workspaceAnchors.modifiedFiles,
          recentReceiptAnchors: workspaceAnchors.recentReceiptAnchors,
        }
      : {}),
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
 * Executes a zero-clutter rolling handoff according to `RoleCapabilities.compactionStrategy`
 * (`in_place` vs `fork_child`) with zero role-literal branching.
 */
export function rollSessionIfNeeded(
  store: DeskStore,
  threadId: string,
  options: { thresholdTokens: number; force?: boolean; reason?: string },
): SessionHandoffResult | null {
  return store.transaction(() => {
    const evaluated = evaluateSessionCompaction(store, threadId, options);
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

    store.sessions.setHandoffBoundary(threadId, evaluated.summary, evaluated.keepFromMessageId);
    return {
      rolled: true,
      previousSessionId: threadId,
      activeSessionId: threadId,
      handoffSummary: evaluated.summary,
      estimatedTokens: evaluated.estimatedTokens,
    };
  });
}

export function applySessionCompactionRoll(
  ctx: DeskRuntimeContext,
  threadId: string,
  expectedEpoch?: number,
  forceOverflow?: boolean,
): void {
  const rolled = ctx.store.transaction(() => {
    if (
      expectedEpoch !== undefined &&
      !ctx.store.mailbox.isThreadEpochCurrent(threadId, expectedEpoch)
    ) {
      return null;
    }
    const decision = evaluateSessionCompaction(ctx.store, threadId, {
      thresholdTokens: resolveSessionRollThreshold(ctx.env),
      ...(forceOverflow ? { force: true, reason: "上下文达到窗口上限自动滚动" } : {}),
    });
    if (!decision?.shouldRoll) return null;
    const caps = DispatchPolicy.resolveCapabilities(decision.kind);
    ctx.store.sessions.setHandoffBoundary(threadId, decision.summary, decision.keepFromMessageId);
    return {
      activeSessionId: threadId,
      isDataPlane: caps.recordStructuredReceipt,
    };
  });
  if (rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled.activeSessionId,
      ...(rolled.isDataPlane ? { workerSessionId: threadId } : {}),
    });
  }
}
