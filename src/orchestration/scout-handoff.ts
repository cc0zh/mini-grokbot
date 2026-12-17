import type { AgentType } from "../contracts/agent-primitives.js";
import { escapeXmlAttr, type Topic, type WorkerSession } from "../contracts/domain.js";
import type { SnapshotSandboxMode } from "../contracts/workspace-schemas.js";
import type { StoredParentNoticeItem } from "../state/mailbox-store.js";
import type { InheritedReadSlice } from "../state/receipt-read-seeding.js";
import type { SessionStore } from "../state/session-store.js";
import type { SnapshotStore } from "../state/snapshot-store.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { resolveSnapshotExecutionDir } from "./snapshot-operations.js";
import { dismissWorkerAttentionTypesInTx } from "./worker-lifecycle.js";

export const INHERITED_READS_MAX_CHARS = 20_000;
export const SCOUT_REPORT_MAX_CHARS = 8_000;
export const DESK_UPDATE_REPORT_MAX_CHARS = 7_500;

const INHERITED_READS_OPEN =
  '<inherited-file-reads note="以上文件切片已在前序会话读取且当前哈希未变，可直接参考，编辑前或怀疑变更时再重读">';
const INHERITED_READS_CLOSE = "</inherited-file-reads>";

export function isReadOnlyAgentType(agentType: AgentType | undefined): boolean {
  return agentType === "scout" || agentType === "reviewer";
}

export function resolveWorkflowNodeSandboxMode(
  ctx: DeskRuntimeContext,
  workerId: string,
  workflowRunId: string | null,
  fallbackMode: SnapshotSandboxMode | undefined,
): {
  workflowRunId: string | null;
  workflowNodeId: string | null;
  sandboxMode: SnapshotSandboxMode | undefined;
  writeScope: readonly string[] | null;
  skills: readonly string[] | null;
} {
  const run = workflowRunId
    ? (ctx.workflows?.getById(workflowRunId) ?? null)
    : (ctx.workflows?.findByWorkerThreadId(workerId) ?? null);
  if (!run) {
    return {
      workflowRunId,
      workflowNodeId: null,
      sandboxMode: fallbackMode,
      writeScope: null,
      skills: null,
    };
  }
  const runningNs = Object.values(run.nodeStates).find(
    (ns) => ns.workerSessionId === workerId && ns.status === "running",
  );
  const wfNode = runningNs
    ? run.blueprint.nodes.find((n) => n.nodeId === runningNs.nodeId)
    : undefined;
  const sandboxMode =
    wfNode?.kind === "task" && wfNode.sandboxMode === "readonly_shared"
      ? "readonly_shared"
      : fallbackMode;
  const writeScope =
    wfNode?.kind === "task" && wfNode.writeScope && wfNode.writeScope.length > 0
      ? wfNode.writeScope
      : null;
  const skills =
    wfNode?.kind === "task" && wfNode.skills && wfNode.skills.length > 0 ? wfNode.skills : null;
  return {
    workflowRunId: run.id,
    workflowNodeId: runningNs?.nodeId ?? null,
    sandboxMode,
    writeScope,
    skills,
  };
}

export function clampResearchReport(rawText: string, maxChars = SCOUT_REPORT_MAX_CHARS): string {
  const stripped = rawText.replace(/^(?:\s*<think>[\s\S]*?<\/think>\s*)+/i, "").trim();
  if (!stripped) return "";
  const normalized = stripped.replace(/\r\n?/g, "\n");
  if (normalized.length <= maxChars) return normalized;
  const tailLen = Math.min(900, Math.floor(maxChars / 4));
  const headLen = Math.max(1, maxChars - tailLen - 24);
  return `${normalized.slice(0, headLen)}\n…(truncated)…\n${normalized.slice(-tailLen)}`;
}

export function extractLatestAssistantReportInTx(
  store: SessionStore,
  threadId: string,
  maxChars = SCOUT_REPORT_MAX_CHARS,
): string {
  const msgs = store.listMessages(threadId);
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (msg?.author === "assistant") {
      const report = clampResearchReport(msg.text, maxChars);
      if (report.length > 0) return report;
    }
  }
  const fallback = store.getWorkerSession(threadId)?.lastReceipt?.summary ?? "";
  return clampResearchReport(fallback, maxChars);
}

export function formatInheritedFileReadsBlock(
  slices: ReadonlyArray<
    Pick<InheritedReadSlice, "path" | "sha256" | "startLine" | "endLine" | "content">
  >,
  maxChars = INHERITED_READS_MAX_CHARS,
): string {
  if (slices.length === 0 || maxChars <= 0) return "";
  const entries: string[] = [];
  let totalLen = INHERITED_READS_OPEN.length + INHERITED_READS_CLOSE.length + 2;
  for (const s of slices) {
    const safeBody = s.content
      .replaceAll("</file>", "<\\/file>")
      .replaceAll("</inherited-file-reads>", "<\\/inherited-file-reads>");
    const entry = `<file path="${escapeXmlAttr(s.path)}" sha256="${escapeXmlAttr(s.sha256.slice(0, 16))}" lines="${s.startLine}-${s.endLine}">\n${safeBody}\n</file>`;
    if (totalLen + entry.length + 1 > maxChars) continue;
    entries.push(entry);
    totalLen += entry.length + 1;
  }
  if (entries.length === 0) return "";
  return [INHERITED_READS_OPEN, ...entries, INHERITED_READS_CLOSE].join("\n");
}

function formatPriorScoutReportBlock(input: {
  readonly workerName: string;
  readonly agentType: AgentType;
  readonly runId: string;
  readonly report: string;
}): string {
  const trimmed = input.report.trim();
  if (!trimmed) return "";
  const safeBody = trimmed.replaceAll("</prior-scout-report>", "<\\/prior-scout-report>");
  return [
    `<prior-scout-report worker="${escapeXmlAttr(input.workerName)}" role="${escapeXmlAttr(input.agentType)}" runId="${escapeXmlAttr(input.runId)}" note="同主题前序只读侦察完整报告，已校验读集已同步至当前会话，可直接参考并精准编辑">`,
    safeBody,
    "</prior-scout-report>",
  ].join("\n");
}

export interface ScoutHandoffTopicAllowance {
  readonly topicId: string;
  readonly sourceWorkerId: string;
  readonly sourceRunId: string;
  readonly originMessageId: string | null;
  readonly originText: string | null;
}

export interface CallbackDispatchAllowances {
  readonly canDispatch: boolean;
  readonly allowedWorkerIds: ReadonlySet<string> | null;
  readonly allowedHandoffTopics: ReadonlyMap<string, ScoutHandoffTopicAllowance> | null;
}

function hasImplementationDispatchedInChainInTx(
  store: SessionStore,
  topicId: string,
  scoutStartedAt: string,
  originMessageId: string | null,
): boolean {
  const coworkers = store.listWorkerSessions(topicId, { includeDismissed: true });
  for (const w of coworkers) {
    if (w.sessionKind !== "coworker" || isReadOnlyAgentType(w.agentType)) continue;
    if (originMessageId && store.tasks.get(w.id)?.originMessageId === originMessageId) {
      return true;
    }
    const latestRun = store.getLatestRun(w.id);
    if (latestRun && latestRun.startedAt >= scoutStartedAt) {
      return true;
    }
  }
  return false;
}

function resolveScoutHandoffAllowanceForNoticeInTx(
  store: SessionStore,
  item: StoredParentNoticeItem,
): ScoutHandoffTopicAllowance | null {
  if (item.update.kind !== "worker_done" || !item.update.workerSessionId) return null;
  const worker = store.getWorkerSession(item.update.workerSessionId);
  if (worker?.sessionKind !== "coworker" || worker.dismissedAt !== null) return null;
  if (!isReadOnlyAgentType(worker.agentType)) return null;

  const latestRun = store.getLatestRun(worker.id);
  if (latestRun?.status !== "completed") return null;
  const execCfg = store.sessions.getExecutionConfig(worker.id);
  if (execCfg.scoutHandoffConsumedRunId === latestRun.id) return null;

  const taskMeta = store.tasks.get(worker.id);
  const originMessageId = taskMeta?.originMessageId ?? null;
  if (
    hasImplementationDispatchedInChainInTx(
      store,
      worker.topicId,
      latestRun.startedAt,
      originMessageId,
    )
  ) {
    return null;
  }
  return {
    topicId: worker.topicId,
    sourceWorkerId: worker.id,
    sourceRunId: latestRun.id,
    originMessageId,
    originText: taskMeta?.originText ?? null,
  };
}

export function resolveCallbackDispatchAllowancesInTx(
  store: SessionStore,
  isUpdatesTurn: boolean,
  claimedNotices: readonly StoredParentNoticeItem[] | undefined,
): CallbackDispatchAllowances {
  if (!isUpdatesTurn) {
    return { canDispatch: true, allowedWorkerIds: null, allowedHandoffTopics: null };
  }
  const allowedWorkerIds = new Set<string>();
  const allowedHandoffTopics = new Map<string, ScoutHandoffTopicAllowance>();
  for (const item of claimedNotices ?? []) {
    if ((item.update.retryBudget ?? 0) > 0 && item.update.workerSessionId) {
      allowedWorkerIds.add(item.update.workerSessionId);
      continue;
    }
    const handoff = resolveScoutHandoffAllowanceForNoticeInTx(store, item);
    if (handoff && !allowedHandoffTopics.has(handoff.topicId)) {
      allowedHandoffTopics.set(handoff.topicId, handoff);
    }
  }
  return {
    canDispatch: allowedWorkerIds.size > 0 || allowedHandoffTopics.size > 0,
    allowedWorkerIds,
    allowedHandoffTopics,
  };
}

type ControlCallbackDispatchGate =
  | {
      readonly ok: true;
      readonly mode: "normal" | "retry";
    }
  | {
      readonly ok: true;
      readonly mode: "scout_handoff";
      readonly handoffAllowance: ScoutHandoffTopicAllowance;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export function evaluateControlCallbackDispatchInTx(params: {
  readonly store: SessionStore;
  readonly topicId: string;
  readonly workerSessionId?: string | undefined;
  readonly agentType?: AgentType | undefined;
  readonly allowedCallbackWorkerIds: ReadonlySet<string> | null;
  readonly allowedHandoffTopics: ReadonlyMap<string, ScoutHandoffTopicAllowance> | null;
  readonly consumedHandoffTopics: ReadonlySet<string>;
}): ControlCallbackDispatchGate {
  const {
    store,
    topicId,
    workerSessionId,
    agentType,
    allowedCallbackWorkerIds,
    allowedHandoffTopics,
    consumedHandoffTopics,
  } = params;
  if (allowedCallbackWorkerIds === null && allowedHandoffTopics === null) {
    return { ok: true, mode: "normal" };
  }
  if (workerSessionId && allowedCallbackWorkerIds?.has(workerSessionId)) {
    return { ok: true, mode: "retry" };
  }
  const handoff = allowedHandoffTopics?.get(topicId);
  if (!handoff || consumedHandoffTopics.has(topicId)) {
    return {
      ok: false,
      reason:
        "回调轮次仅允许向本次携带 retryBudget 的原 workerSessionId 追发指令，或在只读侦察完成后向同主题派发 1 次实现任务。",
    };
  }
  const desiredType: AgentType = agentType ?? "general";
  if (isReadOnlyAgentType(desiredType)) {
    return {
      ok: false,
      reason:
        "只读侦察回调轮次仅允许派发 1 次实现类驻场同事（general/worker/tester），禁止连续链式派发只读探子。",
    };
  }
  if (workerSessionId) {
    const targetWorker = store.getWorkerSession(workerSessionId);
    if (targetWorker && isReadOnlyAgentType(targetWorker.agentType)) {
      return {
        ok: false,
        reason: "只读侦察会话不可直接复用执行写任务，请省略 workerSessionId 或指定实现类同事会话。",
      };
    }
  }
  return { ok: true, mode: "scout_handoff", handoffAllowance: handoff };
}

export function consumeCallbackHandoffInTx(
  store: SessionStore,
  allowance: ScoutHandoffTopicAllowance,
): boolean {
  store.sessions.setExecutionConfig(allowance.sourceWorkerId, {
    scoutHandoffConsumedRunId: allowance.sourceRunId,
  });
  const dismissed = dismissWorkerAttentionTypesInTx(
    store,
    allowance.sourceWorkerId,
    ["READY_FOR_REVIEW"],
    "dismissed",
  );
  return dismissed > 0;
}

function collectValidThreadRunIdsInTx(store: SessionStore, threadId: string): Set<string> {
  const taskMeta = store.tasks.get(threadId);
  const activeMsgs = store.sessions
    .listMessagesSinceHandoffBoundary(threadId)
    .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
  const activeMsgIds = new Set(activeMsgs.map((m) => m.id));
  const validRunIds = new Set(
    store
      .listRuns(threadId, 200)
      .filter((r) => activeMsgIds.has(r.inputMessageId))
      .map((r) => r.id),
  );
  const liveRunId = store.getActiveRunId(threadId);
  if (liveRunId) validRunIds.add(liveRunId);
  return validRunIds;
}

export function seedWorkerFromPriorTopicScoutInTx(params: {
  readonly store: SessionStore;
  readonly snapshots?: SnapshotStore | undefined;
  readonly topic: Topic;
  readonly targetWorker: WorkerSession;
  readonly basePrompt: string;
}): string {
  const { store, snapshots, topic, targetWorker, basePrompt } = params;
  if (targetWorker.sessionKind !== "coworker" || isReadOnlyAgentType(targetWorker.agentType)) {
    return basePrompt;
  }
  const targetCfg = store.sessions.getExecutionConfig(targetWorker.id);
  const alreadySeeded = new Set(targetCfg.seededScoutRunIds);
  const candidates = store
    .listWorkerSessions(topic.id)
    .filter(
      (w) =>
        w.id !== targetWorker.id &&
        w.sessionKind === "coworker" &&
        w.dismissedAt === null &&
        isReadOnlyAgentType(w.agentType) &&
        w.workerState === "done",
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  let chosenScout: WorkerSession | null = null;
  let chosenRunId: string | null = null;
  for (const cand of candidates) {
    const latestRun = store.getLatestRun(cand.id);
    if (latestRun?.status === "completed" && !alreadySeeded.has(latestRun.id)) {
      chosenScout = cand;
      chosenRunId = latestRun.id;
      break;
    }
  }
  if (!chosenScout || !chosenRunId) return basePrompt;

  const activeSnap = targetWorker.activeSnapshotId
    ? (snapshots?.getById(targetWorker.activeSnapshotId) ?? null)
    : null;
  const targetExec = resolveSnapshotExecutionDir(snapshots, activeSnap, topic.workspacePath);
  const validRunIds = collectValidThreadRunIdsInTx(store, chosenScout.id);

  store.sessions.setExecutionConfig(targetWorker.id, {
    seededScoutRunIds: [...alreadySeeded, chosenRunId],
  });
  store.receipts.propagateVerifiedFileReads({
    sourceThreadId: chosenScout.id,
    targetThreadId: targetWorker.id,
    validRunIds,
    workspacePath: topic.workspacePath,
    executionRootDir: targetExec.executionRootDir,
  });

  const report = extractLatestAssistantReportInTx(store, chosenScout.id, SCOUT_REPORT_MAX_CHARS);
  const reportBlock = formatPriorScoutReportBlock({
    workerName: chosenScout.name,
    agentType: chosenScout.agentType,
    runId: chosenRunId,
    report,
  });

  let readsBlock = "";
  if (topic.workspacePath && topic.capabilityPackIds.includes("project_fs")) {
    const slices = store.receipts.collectInheritedReadSlices({
      threadId: chosenScout.id,
      validRunIds,
      workspacePath: topic.workspacePath,
      childExecutionRootDir: targetExec.executionRootDir,
      childHeadManifest: activeSnap?.headManifest ?? null,
      maxTotalChars: INHERITED_READS_MAX_CHARS,
    });
    readsBlock = formatInheritedFileReadsBlock(slices, INHERITED_READS_MAX_CHARS);
  }

  return [reportBlock, readsBlock, basePrompt].filter(Boolean).join("\n\n");
}
