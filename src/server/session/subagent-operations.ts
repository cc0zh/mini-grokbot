import { randomUUID } from "node:crypto";
import type {
  AgentType,
  CapabilityPackId,
  SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type { AttentionItemType } from "../../shared/attention-protocol.js";
import type { RunOwnerKind, Topic, WorkerSession } from "../../shared/session-protocol.js";
import type { WorkflowVerifyGatePredicate } from "../../shared/workflow-protocol.js";
import { TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import { canonicalizeExecArgv, parseShellFreeArgv } from "../infra/exec-argv.js";
import type { ScopedLiveHandles } from "../infra/live-handles.js";
import { type DeskQueuedUpdate, escapeXmlAttr } from "../infra/prompt-xml.js";
import { createKeyedAsyncMutex } from "../infra/timers.js";
import type {
  AwaitedSubagentStatus,
  SpawnSubagentInput,
  SpawnSubagentResult,
} from "../tools/tool-core.js";
import {
  SnapshotMergePolicy,
  type SnapshotRecord,
  type SnapshotStore,
} from "../workspace/snapshots.js";
import { type SkillAssignmentTracker, SkillPolicy } from "./session-skills.js";
import {
  dropSnapshotSubtreeOp,
  evaluateAndRunVerifyGate,
  forkSnapshotOp,
  mergeChildSnapshotOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
} from "./session-snapshots.js";
import {
  isMessageExcludedByRewind,
  type SessionStore,
  type StoredParentNoticeItem,
} from "./session-store.js";
import type { InheritedReadSlice, SessionEnvironment } from "./session-types.js";
import { enqueueParentNotice, transitionWorkerLifecycle } from "./worker-lifecycle.js";

type WorkflowNodeLookupItem = {
  readonly nodeId: string;
  readonly kind: string;
  readonly sandboxMode?: SnapshotSandboxMode | undefined;
  readonly writeScope?: readonly string[] | undefined;
  readonly skills?: readonly string[] | undefined;
};

type WorkflowRunLookupRecord = {
  readonly id: string;
  readonly nodeStates: Readonly<
    Record<
      string,
      {
        readonly nodeId: string;
        readonly workerSessionId: string | null;
        readonly status: string;
      }
    >
  >;
  readonly blueprint: {
    readonly nodes: readonly WorkflowNodeLookupItem[];
  };
};

type WorkflowRunLookup = {
  getById(runId: string): WorkflowRunLookupRecord | null;
  findByWorkerThreadId(threadId: string): WorkflowRunLookupRecord | null;
};

const SUBAGENT_SETTLE_ATTENTION_TYPES: readonly AttentionItemType[] = Object.freeze([
  "STALLED_OR_ERROR",
  "READY_FOR_REVIEW",
  "NEED_DECISION",
]);

function resolveActiveParentForSubagentSettle(
  store: SessionStore,
  parentThreadId: string | null,
  fallbackParent: WorkerSession | null,
): WorkerSession | null {
  const liveParent =
    store.transaction(
      () => (parentThreadId ? store.getWorkerSession(parentThreadId) : null),
      "BEGIN",
    ) ?? fallbackParent;
  if (!liveParent || liveParent.dismissedAt !== null || liveParent.workerState === "paused") {
    return null;
  }
  return liveParent;
}

function settleEphemeralSubagentInTx(store: SessionStore, childThreadId: string): void {
  store.mailbox.cancelPendingWorkerAskRelays(childThreadId);
  store.mailbox.clearHumanTurns(childThreadId);
  for (const type of SUBAGENT_SETTLE_ATTENTION_TYPES) {
    store.resolveOpenAttentionForWorker(childThreadId, type, "dismissed");
  }
}

export const INHERITED_READS_MAX_CHARS = 20_000;
const SCOUT_REPORT_MAX_CHARS = 8_000;
const DESK_UPDATE_REPORT_MAX_CHARS = 7_500;

const INHERITED_READS_OPEN =
  '<inherited-file-reads note="以上文件切片已在前序会话读取且当前哈希未变，可直接参考，编辑前或怀疑变更时再重读">';
const INHERITED_READS_CLOSE = "</inherited-file-reads>";

function isReadOnlyAgentType(agentType: AgentType | undefined): boolean {
  return agentType === "scout" || agentType === "reviewer";
}

function resolveWorkflowNodeSandboxMode(
  ctx: { readonly workflows?: WorkflowRunLookup | undefined },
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

function clampResearchReport(rawText: string, maxChars = SCOUT_REPORT_MAX_CHARS): string {
  const stripped = rawText.replace(/^(?:\s*<think>[\s\S]*?<\/think>\s*)+/i, "").trim();
  if (!stripped) return "";
  const normalized = stripped.replace(/\r\n?/g, "\n");
  if (normalized.length <= maxChars) return normalized;
  const tailLen = Math.min(900, Math.floor(maxChars / 4));
  const headLen = Math.max(1, maxChars - tailLen - 24);
  return `${normalized.slice(0, headLen)}\n…(truncated)…\n${normalized.slice(-tailLen)}`;
}

function extractLatestAssistantReportInTx(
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

type CallbackDispatchAllowances = {
  readonly canDispatch: boolean;
  readonly allowedWorkerIds: ReadonlySet<string> | null;
  readonly allowedHandoffTopics: ReadonlyMap<string, ScoutHandoffTopicAllowance> | null;
};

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

function resolveCallbackDispatchAllowancesInTx(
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

function evaluateControlCallbackDispatchInTx(params: {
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

function consumeCallbackHandoffInTx(
  store: SessionStore,
  allowance: ScoutHandoffTopicAllowance,
): boolean {
  store.sessions.setExecutionConfig(allowance.sourceWorkerId, {
    scoutHandoffConsumedRunId: allowance.sourceRunId,
  });
  return Boolean(
    store.resolveOpenAttentionForWorker(allowance.sourceWorkerId, "READY_FOR_REVIEW", "dismissed"),
  );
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

function seedWorkerFromPriorTopicScoutInTx(params: {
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
  const targetExec = snapshots
    ? snapshots.resolveExecutionDir(activeSnap, topic.workspacePath)
    : { executionRootDir: topic.workspacePath };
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

interface AwaitedSubagentOutcome {
  readonly status: AwaitedSubagentStatus;
  readonly report: string;
  readonly verifiedFiles: readonly string[];
}

export const ScoutHandoff = Object.freeze({
  DESK_UPDATE_REPORT_MAX_CHARS,
  isReadOnlyAgentType,
  resolveWorkflowNodeSandboxMode,
  clampResearchReport,
  resolveCallbackAllowances: resolveCallbackDispatchAllowancesInTx,
  evaluateCallbackDispatch: evaluateControlCallbackDispatchInTx,
  consumeCallbackHandoff: consumeCallbackHandoffInTx,
  seedWorkerPrompt: seedWorkerFromPriorTopicScoutInTx,
});

const MAX_ACTIVE_SUBAGENTS_PER_PARENT = 4;
const AUTH_FORK_ERROR_CODES = new Set(["depth_limit_exceeded", "capability_pack_escalation"]);
const READONLY_AGENT_SET = new Set<AgentType>(["scout", "reviewer"]);

function failSpawn(
  code: Extract<SpawnSubagentResult, { accepted: false }>["code"],
  reason: string,
): SpawnSubagentResult {
  return { accepted: false, code, reason };
}

function resolveSubagentRole(input: SpawnSubagentInput): {
  agentType: Exclude<WorkerSession["agentType"], "general">;
  mode: "scout" | "subworker";
} {
  const rawType = input.agentType ?? (input.mode === "subworker" ? "worker" : "scout");
  const agentType: Exclude<WorkerSession["agentType"], "general"> =
    rawType === "general" ? "worker" : rawType;
  const mode = input.mode ?? (READONLY_AGENT_SET.has(agentType) ? "scout" : "subworker");
  return { agentType, mode };
}

function validateVerifyCommandInput(
  mode: "scout" | "subworker",
  verifyCommand: string | undefined,
): SpawnSubagentResult | null {
  if (verifyCommand === undefined) return null;
  if (mode === "scout") {
    return failSpawn(
      "invalid_command",
      "scout mode is read-only and does not support verifyCommand.",
    );
  }
  const parsed = parseShellFreeArgv(verifyCommand);
  const canonical = parsed.ok ? canonicalizeExecArgv(verifyCommand) : parsed;
  return canonical.ok ? null : failSpawn(canonical.code, "Invalid verifyCommand.");
}

function countActiveChildrenInTx(store: SessionStore, topicId: string, parentId: string): number {
  let count = 0;
  for (const w of store.listWorkerSessions(topicId, {
    includeSubagents: true,
    includeDismissed: true,
  })) {
    if (w.parentThreadId !== parentId || w.depth < 2) continue;
    if (w.workerState === "running" || store.getActiveRunId(w.id)) count += 1;
  }
  return count;
}

function resolveChildWriteScope(
  agentType: Exclude<WorkerSession["agentType"], "general">,
  explicitScope: readonly string[] | undefined,
): readonly string[] | null {
  if (explicitScope && explicitScope.length > 0) return explicitScope;
  return agentType === "tester" ? TESTER_DEFAULT_WRITE_SCOPE : null;
}

function buildSubagentNotice(params: {
  child: WorkerSession;
  topicTitle: string;
  parentThreadId: string;
  kind: DeskQueuedUpdate["kind"];
  summary: string;
  report?: string;
  blocker: string | null;
  receiptIds: readonly string[];
  changedFiles?: readonly string[];
  verification?: string | null;
  checkpointId?: string | null;
}): DeskQueuedUpdate {
  const { changedFiles = [], verification = null, checkpointId = null } = params;
  return {
    kind: params.kind,
    wakeSecretary: true,
    targetSessionId: params.parentThreadId,
    topicId: params.child.topicId,
    topicTitle: params.topicTitle,
    workerSessionId: params.child.id,
    workerName: params.child.name,
    summary: params.summary,
    ...(params.report ? { report: params.report } : {}),
    blocker: params.blocker,
    receiptIds: [...new Set(params.receiptIds)].slice(-16),
    changedFiles,
    verification,
    checkpointId,
    timestamp: new Date().toISOString(),
  };
}

export function createSubagentOperations(deps: {
  defer(task: () => void): void;
  readonly store: SessionStore;
  readonly env: SessionEnvironment;
  readonly liveHandles: ScopedLiveHandles;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly snapshots?: SnapshotStore | undefined;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  readonly workflows?: Pick<WorkflowRunLookup, "findByWorkerThreadId"> | undefined;
  isClosed?(): boolean;
  drainMailbox(targetThreadId?: string): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ): Promise<void>;
}) {
  const {
    store,
    env,
    liveHandles,
    emitUpdate,
    snapshots,
    skillSessions,
    workflows,
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
  } = deps;
  const isClosed = () => deps.isClosed?.() ?? false;
  const snapshotCtx = { store, snapshots, env };
  const promoteCtx = { store, snapshots, emitUpdate };
  const verifyGateCtx = { store, snapshots, env };
  const noticeCtx = { store, isClosed, drainMailbox };
  const lifecycleCtx = { store, snapshots, liveHandles, skillSessions };

  const parentSettlementMutex = createKeyedAsyncMutex();
  const awaitedSubagentWaiters = new Map<string, (outcome: AwaitedSubagentOutcome) => void>();

  function settleAwaitedSubagentWaiter(
    childThreadId: string,
    outcome: AwaitedSubagentOutcome,
  ): boolean {
    const resolver = awaitedSubagentWaiters.get(childThreadId);
    if (!resolver) return false;
    awaitedSubagentWaiters.delete(childThreadId);
    resolver(outcome);
    return true;
  }

  function resolveScoutOrFailedSubagentDelivery(params: {
    readonly child: WorkerSession;
    readonly isSubworker: boolean;
    readonly turnFailed: boolean;
    readonly settledStatus: string;
    readonly report: string;
    readonly verifiedFiles: readonly string[];
    readonly buildNotice: (info: {
      kind: DeskQueuedUpdate["kind"];
      summary: string;
      report?: string;
      blocker: string | null;
    }) => DeskQueuedUpdate;
  }): DeskQueuedUpdate | null {
    const { child, isSubworker, turnFailed, settledStatus, report, verifiedFiles } = params;
    const receipt = child.lastReceipt;
    const roleLabel = isSubworker ? "subworker" : "scout";
    const summary = `[${roleLabel} 子代理「${child.name}」回执] ${receipt?.summary ?? settledStatus}`;
    const waiterReport = !turnFailed
      ? report || summary
      : report
        ? `${summary}\n${report}`
        : summary;
    if (
      settleAwaitedSubagentWaiter(child.id, {
        status: turnFailed ? "failed" : "completed",
        report: clampResearchReport(waiterReport, SCOUT_REPORT_MAX_CHARS),
        verifiedFiles,
      })
    ) {
      return null;
    }
    const noticeReport =
      !turnFailed && !isSubworker && report.length > 0
        ? clampResearchReport(`[${child.name}]\n${report}`, DESK_UPDATE_REPORT_MAX_CHARS)
        : undefined;
    return params.buildNotice({
      kind: turnFailed ? "worker_error" : "worker_done",
      summary,
      ...(noticeReport ? { report: noticeReport } : {}),
      blocker: receipt?.blocker ?? (turnFailed ? settledStatus : null),
    });
  }

  const dropChildSnapshot = (snapshotId: string): void => {
    if (snapshots) dropSnapshotSubtreeOp(snapshotCtx, snapshotId);
  };

  const isParentTurnLive = (fence: EpochFenceToken): boolean =>
    !isClosed() && store.transaction(() => store.mailbox.isFenceCurrent(fence), "BEGIN");

  const abortChildOnCancel = (childThreadId: string, snapshotId: string | null): void => {
    if (isClosed()) return;
    try {
      store.transaction(() => {
        store.sessions.setExecutionConfig(childThreadId, {
          verifyCommand: null,
          subagentMode: null,
        });
        transitionWorkerLifecycle(lifecycleCtx, childThreadId, "worker_stop");
      });
      if (snapshotId) dropChildSnapshot(snapshotId);
    } catch {
      // Ignore teardown race when database is already closing.
    }
  };

  const awaitSpawnedCompletion = async (params: {
    readonly parentId: string;
    readonly childThreadId: string;
    readonly snapshotId: string | null;
    readonly promptText: string;
    readonly baseResult: Extract<SpawnSubagentResult, { accepted: true }>;
    readonly signal?: AbortSignal | undefined;
    readonly onExecStart?: (() => void) | undefined;
    readonly onExecEnd?: (() => void) | undefined;
  }): Promise<SpawnSubagentResult> => {
    const effectiveSignal = params.signal ?? liveHandles.get(params.parentId)?.signal;
    if (effectiveSignal?.aborted || isClosed()) {
      abortChildOnCancel(params.childThreadId, params.snapshotId);
      return {
        ...params.baseResult,
        waited: true,
        status: "cancelled",
        report: "",
        verifiedFiles: [],
      };
    }

    params.onExecStart?.();
    try {
      const outcome = await new Promise<AwaitedSubagentOutcome>((resolve) => {
        let finished = false;
        const finish = (res: AwaitedSubagentOutcome) => {
          if (finished) return;
          finished = true;
          awaitedSubagentWaiters.delete(params.childThreadId);
          effectiveSignal?.removeEventListener("abort", onAbort);
          resolve(res);
        };
        const onAbort = () => {
          abortChildOnCancel(params.childThreadId, params.snapshotId);
          finish({ status: "cancelled", report: "", verifiedFiles: [] });
        };

        awaitedSubagentWaiters.set(params.childThreadId, finish);
        effectiveSignal?.addEventListener("abort", onAbort, { once: true });

        deps.defer(() =>
          runGuarded("subagent_turn", async () => {
            await spawnDelegatedTurn(params.childThreadId, params.promptText, "system");
            deps.defer(() => {
              if (!awaitedSubagentWaiters.has(params.childThreadId)) return;
              if (isClosed()) {
                finish({ status: "cancelled", report: "", verifiedFiles: [] });
                return;
              }
              const hasActive = store.transaction(
                () => Boolean(store.getActiveRunId(params.childThreadId)),
                "BEGIN",
              );
              if (!hasActive) {
                finish({ status: "failed", report: "", verifiedFiles: [] });
              }
            });
          }),
        );
      });

      return {
        ...params.baseResult,
        waited: true,
        status: outcome.status,
        report: outcome.report,
        verifiedFiles: outcome.verifiedFiles,
      };
    } finally {
      params.onExecEnd?.();
    }
  };

  const buildSeededPrompt = (
    parentId: string,
    topic: Topic,
    childSnapshotId: string | null,
    allowedPacks: readonly CapabilityPackId[],
    basePrompt: string,
  ): string => {
    if (!topic.workspacePath || !allowedPacks.includes("project_fs")) {
      return basePrompt;
    }
    const slices = store.transaction(() => {
      const childSnap = childSnapshotId ? (snapshots?.getById(childSnapshotId) ?? null) : null;
      const childExec = snapshots
        ? snapshots.resolveExecutionDir(childSnap, topic.workspacePath)
        : { executionRootDir: topic.workspacePath };
      const validRunIds = collectValidThreadRunIdsInTx(store, parentId);
      return store.receipts.collectInheritedReadSlices({
        threadId: parentId,
        validRunIds,
        workspacePath: topic.workspacePath,
        childExecutionRootDir: childExec.executionRootDir,
        childHeadManifest: childSnap?.headManifest ?? null,
        maxTotalChars: INHERITED_READS_MAX_CHARS,
      });
    }, "BEGIN");
    const inheritedBlock = formatInheritedFileReadsBlock(slices, INHERITED_READS_MAX_CHARS);
    return inheritedBlock ? `${inheritedBlock}\n\n${basePrompt}` : basePrompt;
  };

  const validateSpawnPreconditions = (
    parentThreadId: string,
    input: SpawnSubagentInput,
  ):
    | {
        ok: true;
        parent: WorkerSession;
        topic: Topic;
        allowedPacks: readonly CapabilityPackId[];
        agentType: Exclude<WorkerSession["agentType"], "general">;
        mode: "scout" | "subworker";
      }
    | { ok: false; result: SpawnSubagentResult } => {
    const { agentType, mode } = resolveSubagentRole(input);
    if (READONLY_AGENT_SET.has(agentType) && mode === "subworker") {
      return {
        ok: false,
        result: failSpawn(
          "agent_type_forbidden",
          `Read-only agentType "${agentType}" cannot run in writable subworker mode.`,
        ),
      };
    }

    const loaded = store.transaction(() => {
      const parent = store.getWorkerSession(parentThreadId);
      if (!parent) return null;
      const topic = store.getTopic(parent.topicId);
      if (!topic) return null;
      const parentSnap = parent.activeSnapshotId
        ? (snapshots?.getById(parent.activeSnapshotId) ?? null)
        : null;
      const parentWorkflow =
        parent.workflowRunId ??
        parentSnap?.workflowRunId ??
        workflows?.findByWorkerThreadId(parent.id)?.id ??
        null;
      return {
        parent,
        parentSnap,
        parentWorkflow,
        topic,
        activeCount: countActiveChildrenInTx(store, topic.id, parent.id),
      };
    }, "BEGIN");

    if (!loaded) {
      return { ok: false, result: failSpawn("parent_not_found", "Parent Co-Worker not found.") };
    }
    const { parent, parentSnap, parentWorkflow, topic, activeCount } = loaded;
    if (parentWorkflow !== null) {
      return {
        ok: false,
        result: failSpawn(
          "workflow_subagent_forbidden",
          "Workflow task nodes cannot dynamically spawn sub-agents.",
        ),
      };
    }
    if (READONLY_AGENT_SET.has(parent.agentType)) {
      return {
        ok: false,
        result: failSpawn(
          "agent_type_forbidden",
          `Read-only parent agentType "${parent.agentType}" cannot spawn sub-agents.`,
        ),
      };
    }
    if (
      parentSnap?.sandboxMode === "readonly_shared" &&
      (mode === "subworker" || !READONLY_AGENT_SET.has(agentType))
    ) {
      return {
        ok: false,
        result: failSpawn(
          "readonly_sandbox_violation",
          "Parent session in readonly_shared sandbox cannot spawn writable sub-agents.",
        ),
      };
    }
    if (parent.depth >= 2) {
      return {
        ok: false,
        result: failSpawn(
          "depth_limit_exceeded",
          "Sub-agents (depth >= 2) cannot spawn sub-agents.",
        ),
      };
    }
    if (activeCount >= MAX_ACTIVE_SUBAGENTS_PER_PARENT) {
      return {
        ok: false,
        result: failSpawn(
          "fanout_limit_reached",
          `Active sub-agent limit (${MAX_ACTIVE_SUBAGENTS_PER_PARENT}) reached for parent.`,
        ),
      };
    }
    const capCheck = SnapshotMergePolicy.validateChildCapabilities({
      parentDepth: parent.depth,
      childDepth: parent.depth + 1,
      parentPacks: parent.allowedPacks ?? topic.capabilityPackIds,
      requestedPacks: input.packs ?? null,
    });
    if (!capCheck.ok) {
      return { ok: false, result: failSpawn(capCheck.code, capCheck.reason) };
    }
    const cmdErr = validateVerifyCommandInput(mode, input.verifyCommand);
    if (cmdErr) return { ok: false, result: cmdErr };
    return {
      ok: true,
      parent,
      topic,
      allowedPacks: capCheck.allowedPacks,
      agentType,
      mode,
    };
  };

  const provisionSession = (
    parent: WorkerSession,
    topic: Topic,
    input: SpawnSubagentInput,
    allowedPacks: readonly CapabilityPackId[],
    agentType: Exclude<WorkerSession["agentType"], "general">,
    mode: "scout" | "subworker",
  ):
    | { ok: true; childThreadId: string; snapshotId: string | null }
    | { ok: false; result: SpawnSubagentResult } => {
    const childName = input.brief.trim().slice(0, 48);
    const writeScope = resolveChildWriteScope(agentType, input.writeScope);
    const verifyCommand = mode === "subworker" ? input.verifyCommand?.trim() || null : null;

    if (!topic.workspacePath || (!snapshots && mode !== "subworker" && !parent.activeSnapshotId)) {
      if (mode === "subworker") {
        return {
          ok: false,
          result: failSpawn("snapshot_fork_failed", "Workspace not bound for isolated subworker."),
        };
      }
      const childThreadId = store.transaction(() => {
        const worker = store.createWorkerSession({
          topicId: topic.id,
          sessionKind: "subagent",
          agentType,
          name: childName,
          parentThreadId: parent.id,
          workerState: "running",
          depth: parent.depth + 1,
          activeSnapshotId: null,
          allowedPacks,
        });
        store.tasks.ensure({
          taskId: worker.id,
          stage: null,
          originSessionId: parent.id,
          originMessageId: null,
          originText: childName,
        });
        store.sessions.setExecutionConfig(worker.id, {
          verifyCommand: null,
          writeScope,
          subagentMode: mode,
        });
        return worker.id;
      });
      return { ok: true, childThreadId, snapshotId: null };
    }

    if (!snapshots) {
      return {
        ok: false,
        result: failSpawn("snapshot_fork_failed", "Workspace engine not mounted."),
      };
    }
    const forked = forkSnapshotOp(snapshotCtx, {
      topicId: topic.id,
      parentSnapshotId: parent.activeSnapshotId,
      branchKey: `${mode}-${randomUUID().slice(0, 6)}`,
      sandboxMode: mode === "subworker" ? "cow_isolated" : "readonly_shared",
      workflowRunId: null,
      createWorker: {
        name: childName,
        agentType,
        parentThreadId: parent.id,
        depth: parent.depth + 1,
        allowedPacks,
      },
    });
    if (!forked.ok) {
      const code = AUTH_FORK_ERROR_CODES.has(forked.code)
        ? (forked.code as "depth_limit_exceeded" | "capability_pack_escalation")
        : "snapshot_fork_failed";
      return { ok: false, result: failSpawn(code, forked.code) };
    }
    const childThreadId = forked.workerThreadId as string;
    store.transaction(() => {
      store.updateWorkerState(childThreadId, "running");
      store.tasks.touchHeartbeat(childThreadId);
      store.sessions.setExecutionConfig(childThreadId, {
        verifyCommand,
        writeScope,
        subagentMode: mode,
      });
    });
    return { ok: true, childThreadId, snapshotId: forked.snapshot.id };
  };

  const propagateAndExtractChildReport = (
    child: WorkerSession,
    parentThreadId: string,
    parentSnap: SnapshotRecord | null,
    turnFailed: boolean,
  ): { readonly report: string; readonly verifiedFiles: readonly string[] } =>
    store.transaction(() => {
      const topic = store.getTopic(child.topicId);
      const parentExec = snapshots
        ? snapshots.resolveExecutionDir(parentSnap, topic?.workspacePath ?? null)
        : { executionRootDir: topic?.workspacePath ?? null };
      const prop = !turnFailed
        ? store.receipts.propagateVerifiedFileReads({
            sourceThreadId: child.id,
            targetThreadId: parentThreadId,
            workspacePath: topic?.workspacePath ?? null,
            executionRootDir: parentExec.executionRootDir,
          })
        : { verifiedFiles: [] as string[] };
      const report = extractLatestAssistantReportInTx(store, child.id, SCOUT_REPORT_MAX_CHARS);
      return { report, verifiedFiles: prop.verifiedFiles };
    });

  const deliverNoticeToParent = (
    parentThreadId: string,
    dedupKey: string,
    update: DeskQueuedUpdate,
  ): void => {
    enqueueParentNotice(noticeCtx, dedupKey, {
      ...update,
      targetSessionId: parentThreadId,
    });
  };

  const runVerifyGate = async (
    child: WorkerSession,
    childSnap: SnapshotRecord,
    workspacePath: string,
    verifyCommand: string,
    latestRunId: string | null,
    receiptIds: string[],
  ): Promise<
    { ok: true; summary: string; snapshot: SnapshotRecord } | { ok: false; reason: string }
  > => {
    const canonical = canonicalizeExecArgv(verifyCommand);
    if (!canonical.ok) return { ok: false, reason: canonical.message };
    const [command, ...args] = canonical.argv;
    const gate: WorkflowVerifyGatePredicate = {
      kind: "script_exit_zero",
      command: command as string,
      args,
    };
    if (!snapshots) return { ok: false, reason: "Workspace engine unavailable." };
    const evalRes = await evaluateAndRunVerifyGate({
      ctx: verifyGateCtx,
      gate,
      snapshot: childSnap,
      workspacePath,
      threadId: child.id,
      runId: latestRunId,
      workerReceipt: child.lastReceipt,
      callIdPrefix: "subv",
    });
    if (evalRes.spawnedReceiptId) receiptIds.push(evalRes.spawnedReceiptId);
    if (evalRes.status !== "passed") {
      return { ok: false, reason: evalRes.reason };
    }
    if (evalRes.receiptId) receiptIds.push(evalRes.receiptId);
    store.transaction(() => {
      snapshots.markStatus(evalRes.snapshot.id, "verified", {
        verifyReceiptId: evalRes.receiptId,
        verifySummary: evalRes.summary,
      });
    });
    return { ok: true, summary: evalRes.summary, snapshot: evalRes.snapshot };
  };

  const handleMergeFailure = (
    child: WorkerSession,
    childSnapId: string,
    topicTitle: string,
    parentThreadId: string,
    receiptIds: readonly string[],
    failure: { readonly code: string; readonly conflictPaths?: readonly string[] },
  ): DeskQueuedUpdate => {
    if (failure.code === "snapshot_conflict" && failure.conflictPaths) {
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_error",
        summary: `[subworker 子代理「${child.name}」合流冲突 snapshot_conflict] 冲突文件：${failure.conflictPaths.join(", ")}。父工作区与主目录未受影响，请协调解决。`,
        blocker: "snapshot_conflict",
        receiptIds,
      });
    }
    dropChildSnapshot(childSnapId);
    return buildSubagentNotice({
      child,
      topicTitle,
      parentThreadId,
      kind: "worker_error",
      summary: `[subworker 子代理「${child.name}」合流失败] ${failure.code}`,
      blocker: failure.code,
      receiptIds,
    });
  };

  const mergeOrPromote = (params: {
    child: WorkerSession;
    childSnap: SnapshotRecord;
    parent: WorkerSession | null;
    parentSnap: SnapshotRecord | null;
    topicTitle: string;
    parentThreadId: string;
    receiptIds: readonly string[];
    verifySummary: string | null;
  }): DeskQueuedUpdate => {
    const { child, childSnap, parent, parentSnap, topicTitle, parentThreadId, receiptIds } = params;
    const liveParent = resolveActiveParentForSubagentSettle(store, child.parentThreadId, parent);
    if (!liveParent) {
      dropChildSnapshot(childSnap.id);
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_error",
        summary: `[subworker 子代理「${child.name}」已丢弃隔离改动] 父会话已暂停或归档，跳过落盘晋升。`,
        blocker: "parent_inactive",
        receiptIds,
      });
    }
    if (
      parentSnap?.sandboxMode === "readonly_shared" ||
      READONLY_AGENT_SET.has(liveParent.agentType)
    ) {
      dropChildSnapshot(childSnap.id);
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_error",
        summary: `[subworker 子代理「${child.name}」阻断越权落盘] 父会话处于只读沙箱，严禁向主工作区晋升写入。`,
        blocker: "readonly_sandbox_violation",
        receiptIds,
      });
    }

    const parentIsolated = Boolean(
      parentSnap?.sandboxMode === "cow_isolated" && parentSnap.sandboxRelDir,
    );
    const childSummary = child.lastReceipt?.summary ?? "已完成隔离变更";

    if (!snapshots) {
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_error",
        summary: `[subworker 子代理「${child.name}」合流失败] workspace_unavailable`,
        blocker: "workspace_unavailable",
        receiptIds,
      });
    }
    if (parentIsolated) {
      const merged = mergeChildSnapshotOp(snapshotCtx, { childSnapshotId: childSnap.id });
      if (merged.ok) {
        return buildSubagentNotice({
          child,
          topicTitle,
          parentThreadId,
          kind: "worker_done",
          summary: `[subworker 子代理「${child.name}」已合入父沙箱] ${childSummary}`,
          blocker: null,
          receiptIds,
          changedFiles: merged.mergedWriteSet.map((c) => c.path),
          verification: params.verifySummary,
        });
      }
      return handleMergeFailure(
        child,
        childSnap.id,
        topicTitle,
        parentThreadId,
        receiptIds,
        merged,
      );
    }

    const promoted = promoteSnapshotOp(promoteCtx, {
      snapshotId: childSnap.id,
      intentSummary: `合并子代理「${child.name}」变更`,
    });
    if (promoted.ok) {
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_done",
        summary: `[subworker 子代理「${child.name}」已晋升落盘] ${childSummary}`,
        blocker: null,
        receiptIds,
        changedFiles: promoted.writeSet.map((c) => c.path),
        verification: params.verifySummary,
        checkpointId: promoted.checkpoint.id,
      });
    }
    return handleMergeFailure(
      child,
      childSnap.id,
      topicTitle,
      parentThreadId,
      receiptIds,
      promoted,
    );
  };

  const loadSettlementContext = (childThreadId: string) =>
    store.transaction(() => {
      const child = store.getWorkerSession(childThreadId);
      if (!child) return null;
      const execCfg = store.sessions.getExecutionConfig(child.id);
      if (execCfg.subagentMode === null) return null;

      store.sessions.setExecutionConfig(child.id, {
        verifyCommand: null,
        subagentMode: null,
      });
      settleEphemeralSubagentInTx(store, childThreadId);
      store.tasks.setUndeliveredCompletion(childThreadId, false);
      store.mailbox.deleteParentNotice("secretary", `worker:${child.id}`);

      let parent: WorkerSession | null = null;
      let parentSnap: SnapshotRecord | null = null;
      if (child.parentThreadId) {
        store.mailbox.deleteParentNotice(child.parentThreadId, `worker:${child.id}`);
        parent = store.getWorkerSession(child.parentThreadId);
        const parentSnapId = parent?.activeSnapshotId;
        if (parentSnapId) parentSnap = snapshots?.getById(parentSnapId) ?? null;
      }
      const topicTitle = store.getTopic(child.topicId)?.title ?? child.topicId;
      const childSnap = child.activeSnapshotId
        ? (snapshots?.getById(child.activeSnapshotId) ?? null)
        : (snapshots
            ?.listByTopic(child.topicId, { limit: 100 })
            .find((s) => s.ownerThreadId === child.id) ?? null);
      const latestRunId = store.getLatestRun(child.id)?.id ?? null;
      const receiptIds = store.receipts.listReplayReceipts(child.id).map((r) => r.receiptId);
      return {
        child,
        parent,
        topicTitle,
        childSnap,
        parentSnap,
        latestRunId,
        receiptIds,
        verifyCommand: execCfg.verifyCommand ?? undefined,
      };
    });

  const settleSubworkerBranch = async (params: {
    child: WorkerSession;
    childSnap: SnapshotRecord;
    parent: WorkerSession | null;
    parentSnap: SnapshotRecord | null;
    topicTitle: string;
    parentThreadId: string;
    latestRunId: string | null;
    verifyCommand: string | undefined;
    receiptIds: string[];
  }): Promise<DeskQueuedUpdate> => {
    const { child, childSnap, parent, parentSnap, topicTitle, parentThreadId, receiptIds } = params;
    if (!snapshots) {
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_error",
        summary: `[subworker 子代理「${child.name}」快照刷新失败] workspace_unavailable`,
        blocker: "workspace_unavailable",
        receiptIds,
      });
    }
    const refreshed = refreshSnapshotStateOp(snapshotCtx, childSnap.id);
    if (!refreshed.ok) {
      dropChildSnapshot(childSnap.id);
      return buildSubagentNotice({
        child,
        topicTitle,
        parentThreadId,
        kind: "worker_error",
        summary: `[subworker 子代理「${child.name}」快照刷新失败] ${refreshed.code}`,
        blocker: refreshed.code,
        receiptIds,
      });
    }

    let verifySummary: string | null = null;
    if (params.verifyCommand) {
      const verified = await runVerifyGate(
        child,
        refreshed.snapshot,
        refreshed.workspacePath,
        params.verifyCommand,
        params.latestRunId,
        receiptIds,
      );
      if (!verified.ok) {
        dropChildSnapshot(childSnap.id);
        return buildSubagentNotice({
          child,
          topicTitle,
          parentThreadId,
          kind: "worker_error",
          summary: `[subworker 子代理「${child.name}」验证门禁失败，已丢弃隔离改动] ${verified.reason}`,
          blocker: "verify_gate_failed",
          receiptIds,
        });
      }
      verifySummary = verified.summary;
    }

    return mergeOrPromote({
      child,
      childSnap: refreshed.snapshot,
      parent,
      parentSnap,
      topicTitle,
      parentThreadId,
      receiptIds,
      verifySummary,
    });
  };

  function spawnSubagent(params: {
    readonly parentThreadId: string;
    readonly input: SpawnSubagentInput;
    readonly fence?: EpochFenceToken | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onExecStart?: (() => void) | undefined;
    readonly onExecEnd?: (() => void) | undefined;
  }): Promise<SpawnSubagentResult> | SpawnSubagentResult {
    if (params.fence && !isParentTurnLive(params.fence)) {
      return failSpawn("unavailable", "stale_epoch");
    }
    const checked = validateSpawnPreconditions(params.parentThreadId, params.input);
    if (!checked.ok) return checked.result;

    const provisioned = provisionSession(
      checked.parent,
      checked.topic,
      params.input,
      checked.allowedPacks,
      checked.agentType,
      checked.mode,
    );
    if (!provisioned.ok) return provisioned.result;

    const inheritedSubagentSkills = SkillPolicy.mergeSkillNames(
      skillSessions?.getAssignedSkills(checked.parent.id),
    );
    if (inheritedSubagentSkills.length > 0) {
      skillSessions?.assignSkills(provisioned.childThreadId, inheritedSubagentSkills);
    }

    emitUpdate("worker_updated", {
      topicId: checked.topic.id,
      threadId: provisioned.childThreadId,
      workerSessionId: provisioned.childThreadId,
    });
    const promptText = buildSeededPrompt(
      checked.parent.id,
      checked.topic,
      provisioned.snapshotId,
      checked.allowedPacks,
      params.input.prompt,
    );
    const baseResult: Extract<SpawnSubagentResult, { accepted: true }> = {
      accepted: true,
      mode: checked.mode,
      agentType: checked.agentType,
      subagentSessionId: provisioned.childThreadId,
      snapshotId: provisioned.snapshotId,
      allowedPacks: checked.allowedPacks,
    };
    const shouldWait = params.input.wait ?? READONLY_AGENT_SET.has(checked.agentType);
    if (shouldWait) {
      return awaitSpawnedCompletion({
        parentId: checked.parent.id,
        childThreadId: provisioned.childThreadId,
        snapshotId: provisioned.snapshotId,
        promptText,
        baseResult,
        signal: params.signal,
        onExecStart: params.onExecStart,
        onExecEnd: params.onExecEnd,
      });
    }
    deps.defer(() =>
      runGuarded("subagent_turn", () =>
        spawnDelegatedTurn(provisioned.childThreadId, promptText, "system"),
      ),
    );
    return baseResult;
  }

  async function settleSubagentTurn(threadId: string, settledStatus: string): Promise<boolean> {
    const worker = store.transaction(() => store.getWorkerSession(threadId), "BEGIN");
    if (!worker) return false;

    if (worker.depth < 2) {
      drainMailbox(worker.id);
      return store.transaction(
        () => countActiveChildrenInTx(store, worker.topicId, worker.id) > 0,
        "BEGIN",
      );
    }

    const loaded = loadSettlementContext(threadId);
    if (!loaded) return true;
    skillSessions?.clearThread(loaded.child.id);
    const {
      child,
      parent,
      topicTitle,
      childSnap,
      parentSnap,
      latestRunId,
      receiptIds,
      verifyCommand,
    } = loaded;

    const parentThreadId = child.parentThreadId;
    if (!parentThreadId) {
      if (childSnap) dropChildSnapshot(childSnap.id);
      return true;
    }
    const isSubworker = childSnap?.sandboxMode === "cow_isolated";
    const receipt = child.lastReceipt;
    const turnFailed = settledStatus !== "completed" || receipt?.status !== "done";
    const dedupKey = `subagent:${child.id}:${latestRunId ?? "settled"}`;

    await parentSettlementMutex.withLock(parentThreadId, async () => {
      const { report, verifiedFiles } = propagateAndExtractChildReport(
        child,
        parentThreadId,
        parentSnap,
        turnFailed,
      );
      if (!isSubworker || !childSnap || turnFailed) {
        if (childSnap) dropChildSnapshot(childSnap.id);
        const notice = resolveScoutOrFailedSubagentDelivery({
          child,
          isSubworker,
          turnFailed,
          settledStatus,
          report,
          verifiedFiles,
          buildNotice: (info) =>
            buildSubagentNotice({
              child,
              topicTitle,
              parentThreadId,
              receiptIds,
              ...info,
            }),
        });
        if (notice) deliverNoticeToParent(parentThreadId, dedupKey, notice);
        return;
      }

      const notice = await settleSubworkerBranch({
        child,
        childSnap,
        parent,
        parentSnap,
        topicTitle,
        parentThreadId,
        latestRunId,
        verifyCommand,
        receiptIds,
      });
      const subworkerOk = notice.kind === "worker_done";
      const subworkerReport = subworkerOk ? report || notice.summary : notice.summary;
      if (
        settleAwaitedSubagentWaiter(child.id, {
          status: subworkerOk ? "completed" : "failed",
          report: clampResearchReport(subworkerReport, SCOUT_REPORT_MAX_CHARS),
          verifiedFiles,
        })
      ) {
        return;
      }
      deliverNoticeToParent(parentThreadId, dedupKey, notice);
    });
    return true;
  }

  return Object.freeze({ spawnSubagent, settleSubagentTurn });
}
