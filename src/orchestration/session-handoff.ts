import {
  type AttentionItem,
  estimateMessageListTokens,
  estimateTextTokens,
  type Message,
} from "../contracts/domain.js";
import type { ToolReceiptReplayRow } from "../contracts/receipt-schemas.js";
import type { SessionKind } from "../contracts/session-state.js";
import { FILE_TARGET_TOOL_SET, TREE_HASH_EXEC_TOOL_SET } from "../contracts/tool-catalog.js";
import type { SessionHandoffResult } from "../contracts/workspace-schemas.js";
import { CompactionPolicy } from "../governance/content-policies.js";
import { AttentionPolicy, DispatchPolicy } from "../governance/execution-policies.js";
import type { DeskStore } from "../state/desk-store.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { buildCompactHandoffSummary } from "./handoff-summary.js";

export { buildCompactHandoffSummary, estimateMessageListTokens };

export function resolveSessionRollThreshold(
  env: NodeJS.ProcessEnv,
  contextWindow?: number,
): number {
  const rawRoll = env.SESSION_ROLL_TOKENS?.trim();
  const parsedRoll = rawRoll ? Number.parseInt(rawRoll, 10) : Number.NaN;
  const configuredThreshold =
    Number.isFinite(parsedRoll) && parsedRoll > 0 ? parsedRoll : undefined;
  const rawCtx = env.OPENAI_CONTEXT_WINDOW?.trim();
  const parsedCtx = rawCtx ? Number.parseInt(rawCtx, 10) : Number.NaN;
  const effectiveWindow =
    contextWindow ?? (Number.isFinite(parsedCtx) && parsedCtx > 0 ? parsedCtx : undefined);
  return CompactionPolicy.resolveEffectiveRollThreshold({
    configuredThreshold,
    contextWindow: effectiveWindow,
  });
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
  readFiles: string[];
  modifiedFiles: string[];
  recentReceiptAnchors: string[];
} {
  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const relevantReceipts: ToolReceiptReplayRow[] = [];
  for (const rec of receipts) {
    const isFileTool = FILE_TARGET_TOOL_SET.has(rec.toolName);
    if (
      rec.ok &&
      isFileTool &&
      rec.isReadTool &&
      rec.targetPath.length > 0 &&
      !readFiles.includes(rec.targetPath)
    ) {
      readFiles.push(rec.targetPath);
    }
    const isWrite = !rec.isReadTool && isFileTool;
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
  return { readFiles, modifiedFiles, recentReceiptAnchors };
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

function computePerMessageTokens(
  activeMessages: readonly Message[],
  allReceipts: readonly ToolReceiptReplayRow[],
): number[] {
  const byRun = new Map<string, number>();
  const byInputMsg = new Map<string, number>();
  for (const rec of allReceipts) {
    const t = estimateTextTokens(rec.replayText) + estimateTextTokens(rec.argsJson) + 16;
    byRun.set(rec.runId, (byRun.get(rec.runId) ?? 0) + t);
    if (rec.inputMessageId) {
      byInputMsg.set(rec.inputMessageId, (byInputMsg.get(rec.inputMessageId) ?? 0) + t);
    }
  }
  return activeMessages.map((msg) => {
    const base = CompactionPolicy.estimateMessageTokens(msg);
    const receiptTokens =
      msg.author === "assistant" && msg.runId
        ? (byRun.get(msg.runId) ?? 0)
        : (byInputMsg.get(msg.id) ?? 0);
    return base + receiptTokens;
  });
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
  const allReceipts = caps.recordStructuredReceipt
    ? store.receipts.listReplayReceipts(threadId)
    : [];
  const tokensPerMessage = computePerMessageTokens(activeMessages, allReceipts);
  const estimatedTokens = tokensPerMessage.reduce((sum, n) => sum + n, 0);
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

  const keepRecentTokens = options.force
    ? 0
    : Math.min(
        CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS,
        Math.floor(options.thresholdTokens * 0.5),
      );
  const cutIdx = CompactionPolicy.selectHandoffCutIndex({
    messages: activeMessages,
    tokensPerMessage,
    keepRecentTokens,
    force: Boolean(options.force),
  });
  if (cutIdx <= 0 && !options.force) {
    return {
      kind,
      shouldRoll: false,
      summary: prev.handoffSummary ?? "",
      keepFromMessageId: prev.boundaryMsgId,
      estimatedTokens,
    };
  }
  const archivedMessages = activeMessages.slice(0, cutIdx);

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
    ? extractWorkspaceReceiptAnchors(selectCompactionWindowReceipts(archivedMessages, allReceipts))
    : null;
  const summary = buildCompactHandoffSummary(
    archivedMessages,
    prev.handoffSummary,
    options.reason,
    {
      openAttentions,
      activeWorkers,
      hardRules,
      ...(workspaceAnchors
        ? {
            readFiles: workspaceAnchors.readFiles,
            modifiedFiles: workspaceAnchors.modifiedFiles,
            recentReceiptAnchors: workspaceAnchors.recentReceiptAnchors,
          }
        : {}),
    },
  );
  return {
    kind,
    shouldRoll: true,
    summary,
    keepFromMessageId: archivedMessages.at(-1)?.id ?? prev.boundaryMsgId,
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
