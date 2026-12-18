import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type {
  AgentType,
  CapabilityPackId,
  SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type { AttentionItemType } from "../../shared/attention-protocol.js";
import type {
  RunOwnerKind,
  Topic,
  WorkerReceipt,
  WorkerSession,
} from "../../shared/session-protocol.js";
import type { WorkflowVerifyGatePredicate } from "../../shared/workflow-protocol.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type {
  Checkpoint,
  CheckpointFileChange,
  ForkPromoteStrategy,
  SnapshotStatus,
} from "../../shared/workspace-protocol.js";
import { TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import {
  canonicalizeExecArgv,
  DEFAULT_TREE_HASH_EXEC_TOOL_ID,
  parseShellFreeArgv,
} from "../infra/exec-argv.js";
import type { ScopedLiveHandles } from "../infra/live-handles.js";
import { type DeskQueuedUpdate, escapeXmlAttr } from "../infra/prompt-xml.js";
import { createKeyedAsyncMutex } from "../infra/timers.js";
import type {
  CowReadonlyMount,
  SnapshotReadSet,
  WorkspaceManifest,
} from "../infra/workspace-manifest.js";
import { runProjectScript } from "../tools/project-exec.js";
import type {
  AwaitedSubagentStatus,
  SpawnSubagentInput,
  SpawnSubagentResult,
} from "../tools/tool-core.js";
import {
  insertCheckpoint,
  prepareCheckpointDiffAssets,
  snapshotBaselineBlobs,
} from "../workspace/checkpoints.js";
import {
  evaluateVerifyGate,
  persistSandboxBlobs,
  type SnapshotConflictEntry,
  type SnapshotConflictReason,
  SnapshotMergePolicy,
  type SnapshotRecord,
  type SnapshotStore,
} from "../workspace/snapshots.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  materializeCowSandbox,
  pruneEmptyParents,
  resolveVerifiedCowSandboxMounts,
  scanWorkspaceManifest,
  teardownSandboxDirsSafe,
} from "../workspace/workspace-fs.js";
import { getReceiptById } from "./session-receipts.js";
import { type SkillAssignmentTracker, SkillPolicy } from "./session-skills.js";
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
  const waiterReport = !turnFailed ? report || summary : report ? `${summary}\n${report}` : summary;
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
const parentSettlementMutex = createKeyedAsyncMutex();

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

        setImmediate(() =>
          runGuarded("subagent_turn", async () => {
            await spawnDelegatedTurn(params.childThreadId, params.promptText, "system");
            setImmediate(() => {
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
    setImmediate(() =>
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

/* -------------------------------------------------------------------------- */
/* Lifted Session-Coupled Snapshot Operations & Host VerifyGate Runner        */
/* -------------------------------------------------------------------------- */

type ForkSnapshotInput = {
  readonly topicId: string;
  readonly parentSnapshotId?: string | null;
  readonly branchKey?: string;
  readonly sandboxMode?: SnapshotSandboxMode;
  readonly workflowRunId?: string | null;
  readonly ownerThreadId?: string | null;
  readonly createWorker?: {
    readonly name?: string;
    readonly agentType?: AgentType;
    readonly parentThreadId?: string | null;
    readonly depth?: number;
    readonly allowedPacks?: readonly CapabilityPackId[] | null;
  };
  readonly bindWorkerId?: string | null;
  readonly allowedPacks?: readonly CapabilityPackId[] | null;
  readonly depth?: number;
};

type PromoteSnapshotInput = {
  readonly snapshotId: string;
  readonly intentSummary?: string | undefined;
  readonly decisionNotes?: string | undefined;
  readonly stage?: string | null | undefined;
  readonly strategy?: ForkPromoteStrategy | undefined;
};

type MergeSnapshotsInput = {
  readonly snapshotIds: readonly string[];
  readonly promoteToWorkspace?: boolean;
  readonly mergedBranchKey?: string;
  readonly intentSummary?: string;
  readonly decisionNotes?: string;
  readonly stage?: string | null;
};

type MergeChildSnapshotInput = {
  readonly childSnapshotId: string;
};

type SnapshotConflictFailure = {
  readonly ok: false;
  readonly code: "snapshot_conflict";
  readonly reason: SnapshotConflictReason;
  readonly conflictPaths: readonly string[];
  readonly conflicts: readonly SnapshotConflictEntry[];
};

const TERMINAL_SNAPSHOT_STATUSES = new Set<SnapshotStatus>(["promoted", "dropped"]);

function toConflictFailure(evalRes: {
  readonly reason: SnapshotConflictReason;
  readonly conflictingPaths: readonly string[];
  readonly conflicts: readonly SnapshotConflictEntry[];
}): SnapshotConflictFailure {
  return {
    ok: false,
    code: "snapshot_conflict",
    reason: evalRes.reason,
    conflictPaths: evalRes.conflictingPaths,
    conflicts: evalRes.conflicts,
  };
}

type SnapshotContext = {
  readonly store: SessionStore;
  readonly snapshots?: SnapshotStore | undefined;
};

export function requireSnapshots(ctx: {
  readonly snapshots?: SnapshotStore | undefined;
}): SnapshotStore {
  if (!ctx.snapshots) {
    throw new Error("SnapshotStore is not mounted");
  }
  return ctx.snapshots;
}

export function isSnapshotPromotionReadonlyBlocked(
  store: SessionStore,
  snapshots: SnapshotStore,
  snapshot: Pick<SnapshotRecord, "id" | "sandboxMode" | "ownerThreadId">,
): boolean {
  if (snapshot.sandboxMode === "readonly_shared") return true;
  for (const anc of snapshots.listAncestorChain(snapshot.id)) {
    if (anc.id === snapshot.id || anc.parentSnapshotId === null || anc.workflowRunId !== null) {
      continue;
    }
    if (anc.sandboxMode === "readonly_shared") return true;
  }
  const visited = new Set<string>();
  let curId = snapshot.ownerThreadId;
  let step = 0;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const worker = store.getWorkerSession(curId);
    if (!worker) break;
    const isReusedWorkflowSlotOwner = step === 0 && worker.workflowRunId !== null;
    if (
      !isReusedWorkflowSlotOwner &&
      (worker.agentType === "scout" || worker.agentType === "reviewer")
    ) {
      return true;
    }
    if (step > 0 && worker.activeSnapshotId) {
      const parentSnap = snapshots.getById(worker.activeSnapshotId);
      if (parentSnap?.sandboxMode === "readonly_shared") return true;
    }
    curId = worker.parentThreadId;
    step += 1;
  }
  return false;
}

export function resolveSnapshotExecutionDir(
  snapshots: SnapshotStore | undefined,
  snapshot: SnapshotRecord | null,
  workspacePath: string | null,
): {
  executionRootDir: string | null;
  sandboxMode?: SnapshotSandboxMode;
  readonlyMounts?: readonly CowReadonlyMount[];
} {
  if (!snapshot || !snapshots) return { executionRootDir: workspacePath };
  return snapshots.resolveExecutionDir(snapshot, workspacePath);
}

function mergeReadSetsPreservingFirst(
  existing: Readonly<SnapshotReadSet>,
  incoming: Readonly<SnapshotReadSet>,
): SnapshotReadSet {
  const merged: SnapshotReadSet = { ...existing };
  for (const [relPath, sha] of Object.entries(incoming)) {
    if (!(relPath in merged)) merged[relPath] = sha;
  }
  return merged;
}

function collectSnapshotThreadIds(store: SessionStore, snapshot: SnapshotRecord): string[] {
  const ids = new Set<string>(snapshot.ownerThreadId ? [snapshot.ownerThreadId] : []);
  for (const worker of store.listWorkerSessions(snapshot.topicId, {
    includeSubagents: true,
    includeDismissed: true,
  })) {
    if (worker.activeSnapshotId === snapshot.id) ids.add(worker.id);
  }
  return [...ids];
}

function commitWalPromotionAndNotify(params: {
  ctx: {
    readonly snapshots?: SnapshotStore | undefined;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  };
  snapshotIds: readonly string[];
  topic: Topic;
  workspacePath: string;
  targetTree: WorkspaceManifest;
  liveManifest: WorkspaceManifest;
  taskId: string | null;
  stage: string | null | undefined;
  intentSummary: string;
  decisionNotes: string | undefined;
}) {
  const { ctx, topic, workspacePath } = params;
  const walRes = requireSnapshots(ctx).promoteWithWal({
    snapshotIds: params.snapshotIds,
    topicId: topic.id,
    workspacePath,
    targetTree: params.targetTree,
    currentManifest: params.liveManifest,
    checkpoint: {
      taskId: params.taskId,
      stage: params.stage ?? null,
      kind: "task_complete",
      intentSummary: params.intentSummary,
      ...(params.decisionNotes !== undefined ? { decisionNotes: params.decisionNotes } : {}),
    },
  });
  if (!walRes.ok) return walRes;
  teardownSandboxDirsSafe(walRes.sandboxDirsToCleanup);
  ctx.emitUpdate("checkpoint_updated", {
    topicId: topic.id,
    ...(params.taskId ? { workerSessionId: params.taskId } : {}),
  });
  return walRes;
}

function resolveForkBaseline(
  ctx: SnapshotContext,
  topic: Topic,
  workspacePath: string,
  parentSnapshotId?: string | null,
):
  | { ok: true; parent: SnapshotRecord; baseManifest: WorkspaceManifest }
  | { ok: false; code: "snapshot_not_found" } {
  const snapshots = requireSnapshots(ctx);
  if (!parentSnapshotId) {
    const baseManifest = snapshotBaselineBlobs(workspacePath);
    const parent = ctx.store.transaction(() =>
      snapshots.ensureRootSnapshot({ topicId: topic.id, baseManifest }),
    );
    return { ok: true, parent, baseManifest };
  }
  const parent = ctx.store.transaction(() => snapshots.getById(parentSnapshotId), "BEGIN");
  if (!parent || parent.topicId !== topic.id) {
    return { ok: false, code: "snapshot_not_found" };
  }
  const hasSandbox =
    parent.sandboxMode === "cow_isolated" &&
    Boolean(parent.sandboxRelDir) &&
    existsSync(parent.sandboxRelDir as string);
  if (hasSandbox) {
    const sandboxDir = parent.sandboxRelDir as string;
    const baseManifest = scanWorkspaceManifest(sandboxDir);
    persistSandboxBlobs(workspacePath, sandboxDir, baseManifest);
    return { ok: true, parent, baseManifest };
  }
  const parentExec = ctx.store.transaction(
    () => resolveSnapshotExecutionDir(snapshots, parent, workspacePath),
    "BEGIN",
  );
  const blobSourceDir =
    parentExec.executionRootDir && existsSync(parentExec.executionRootDir)
      ? parentExec.executionRootDir
      : workspacePath;
  persistSandboxBlobs(workspacePath, blobSourceDir, parent.headManifest);
  return { ok: true, parent, baseManifest: parent.headManifest };
}

function validateForkWorkerSetup(
  ctx: { readonly store: SessionStore },
  topic: Topic,
  parent: SnapshotRecord,
  input: ForkSnapshotInput,
):
  | {
      ok: true;
      parentThreadId: string;
      childDepth: number;
      allowedPacks: readonly CapabilityPackId[] | null;
    }
  | {
      ok: false;
      code:
        | "worker_not_found"
        | "cross_topic_denied"
        | "depth_limit_exceeded"
        | "capability_pack_escalation";
      reason?: string;
    } {
  const parentThreadId = input.createWorker?.parentThreadId ?? parent.ownerThreadId ?? "secretary";
  const parentWorker = ctx.store.transaction(
    () => ctx.store.getWorkerSession(parentThreadId),
    "BEGIN",
  );
  if (input.bindWorkerId) {
    const target = ctx.store.transaction(
      () => ctx.store.getWorkerSession(input.bindWorkerId as string),
      "BEGIN",
    );
    if (!target) return { ok: false, code: "worker_not_found" };
    if (target.topicId !== topic.id) return { ok: false, code: "cross_topic_denied" };
  }
  const parentDepth = parentWorker?.depth ?? 0;
  const parentPacks = parentWorker?.allowedPacks ?? topic.capabilityPackIds;
  const childDepth = input.createWorker?.depth ?? input.depth ?? parentDepth + 1;
  const requestedPacks = input.createWorker?.allowedPacks ?? input.allowedPacks;
  const needsValidation =
    Boolean(input.createWorker) || input.depth !== undefined || input.allowedPacks !== undefined;
  if (!needsValidation) {
    return {
      ok: true,
      parentThreadId,
      childDepth,
      allowedPacks: parentWorker?.allowedPacks ?? null,
    };
  }
  const check = SnapshotMergePolicy.validateChildCapabilities({
    parentDepth,
    childDepth,
    parentPacks,
    ...(requestedPacks !== undefined ? { requestedPacks } : {}),
  });
  if (!check.ok) return { ok: false, code: check.code, reason: check.reason };
  const effectivePacks =
    requestedPacks !== undefined ? check.allowedPacks : (parentWorker?.allowedPacks ?? null);
  return { ok: true, parentThreadId, childDepth, allowedPacks: effectivePacks };
}

export function forkSnapshotOp(
  ctx: SnapshotContext & { readonly env: SessionEnvironment },
  input: ForkSnapshotInput,
) {
  const topic = ctx.store.transaction(() => ctx.store.getTopic(input.topicId), "BEGIN");
  if (!topic) return { ok: false as const, code: "topic_not_found" as const };
  if (!topic.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };

  const baseline = resolveForkBaseline(ctx, topic, topic.workspacePath, input.parentSnapshotId);
  if (!baseline.ok) return baseline;

  const setup = validateForkWorkerSetup(ctx, topic, baseline.parent, input);
  if (!setup.ok) return setup;

  const snapshotId = randomUUID();
  const sandboxMode: SnapshotSandboxMode = input.sandboxMode ?? "cow_isolated";
  const branchKey = input.branchKey?.trim() || `branch-${snapshotId.slice(0, 8)}`;
  const sandboxDir =
    sandboxMode === "cow_isolated"
      ? materializeCowSandbox({
          workspacePath: topic.workspacePath,
          snapshotId,
          baseManifest: baseline.baseManifest,
          sandboxRoot: ctx.env.DESK_SANDBOX_ROOT ?? null,
        }).sandboxDir
      : null;

  try {
    const committed = ctx.store.transaction(() => {
      let workerThreadId: string | undefined = input.bindWorkerId ?? undefined;
      if (input.createWorker) {
        const isSubagent = setup.childDepth >= 2 || Boolean(input.workflowRunId);
        const worker = ctx.store.createWorkerSession({
          topicId: topic.id,
          sessionKind: isSubagent ? "subagent" : "coworker",
          ...(input.createWorker.agentType ? { agentType: input.createWorker.agentType } : {}),
          workflowRunId: isSubagent ? (input.workflowRunId ?? null) : null,
          name: input.createWorker.name?.trim() || `${topic.title}-${branchKey}`,
          parentThreadId: setup.parentThreadId,
          workerState: "idle",
          depth: setup.childDepth,
          activeSnapshotId: null,
          allowedPacks: setup.allowedPacks,
        });
        ctx.store.tasks.ensure({
          taskId: worker.id,
          stage: null,
          originSessionId: setup.parentThreadId,
          originMessageId: null,
          originText: branchKey,
        });
        workerThreadId = worker.id;
      }
      const snapshots = requireSnapshots(ctx);
      const snapshot = snapshots.forkSnapshot({
        id: snapshotId,
        topicId: topic.id,
        parentSnapshotId: baseline.parent.id,
        ownerThreadId: workerThreadId ?? input.ownerThreadId ?? null,
        workflowRunId: input.workflowRunId ?? null,
        branchKey,
        sandboxMode,
        sandboxRelDir: sandboxDir,
        baseManifest: baseline.baseManifest,
        headManifest: baseline.baseManifest,
      });
      if (workerThreadId) {
        ctx.store.updateWorkerSnapshotBinding(workerThreadId, {
          activeSnapshotId: snapshot.id,
          allowedPacks: setup.allowedPacks,
        });
      }
      const execDir = resolveSnapshotExecutionDir(
        snapshots,
        snapshot,
        topic.workspacePath,
      ).executionRootDir;
      return { snapshot, workerThreadId, executionRootDir: execDir };
    });
    return {
      ok: true as const,
      snapshot: committed.snapshot,
      sandboxDir,
      executionRootDir: committed.executionRootDir,
      ...(committed.workerThreadId ? { workerThreadId: committed.workerThreadId } : {}),
    };
  } catch (err) {
    teardownSandboxDirsSafe([sandboxDir]);
    throw err;
  }
}

export function refreshSnapshotStateOp(ctx: SnapshotContext, snapshotId: string) {
  const snapshots = requireSnapshots(ctx);
  const loaded = ctx.store.transaction(() => {
    const snapshot = snapshots.getById(snapshotId);
    if (!snapshot) return { ok: false as const, code: "snapshot_not_found" as const };
    const topic = ctx.store.getTopic(snapshot.topicId);
    if (!topic?.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
    const threadIds = collectSnapshotThreadIds(ctx.store, snapshot);
    const execInfo = resolveSnapshotExecutionDir(snapshots, snapshot, topic.workspacePath);
    const extractedReadSet = ctx.store.receipts.extractReadSetForThreads({
      workspacePath: topic.workspacePath,
      threadIds,
      baseManifest: snapshot.baseManifest,
    });
    return {
      ok: true as const,
      snapshot,
      topic,
      workspacePath: topic.workspacePath,
      scanRoot: execInfo.executionRootDir,
      extractedReadSet,
    };
  }, "BEGIN");
  if (!loaded.ok) return loaded;
  if (TERMINAL_SNAPSHOT_STATUSES.has(loaded.snapshot.status)) {
    return {
      ok: true as const,
      snapshot: loaded.snapshot,
      topic: loaded.topic,
      workspacePath: loaded.workspacePath,
    };
  }

  const canScan =
    loaded.snapshot.sandboxMode === "cow_isolated" &&
    Boolean(loaded.scanRoot) &&
    existsSync(loaded.scanRoot as string);
  const headManifest = canScan
    ? scanWorkspaceManifest(loaded.scanRoot as string)
    : loaded.snapshot.headManifest;
  if (canScan) {
    persistSandboxBlobs(loaded.workspacePath, loaded.scanRoot as string, headManifest);
  }
  const writeSet = SnapshotMergePolicy.diffManifests(loaded.snapshot.baseManifest, headManifest);
  const readSet = mergeReadSetsPreservingFirst(loaded.snapshot.readSet, loaded.extractedReadSet);

  const updated = ctx.store.transaction(() =>
    snapshots.updateHeadAndSets(loaded.snapshot.id, {
      headManifest,
      readSet,
      writeSet,
    }),
  );
  if (!updated) return { ok: false as const, code: "snapshot_not_found" as const };
  return {
    ok: true as const,
    snapshot: updated,
    topic: loaded.topic,
    workspacePath: loaded.workspacePath,
  };
}

function resolvePromotionLineageBaseline(
  snapshots: SnapshotStore,
  snapshot: SnapshotRecord,
): {
  readonly originBaseManifest: WorkspaceManifest;
  readonly cumulativeReadSet: SnapshotReadSet;
} {
  const { origin, unpromotedChain } = snapshots.resolveLineageOrigin(snapshot.id);
  const originBaseManifest = origin?.baseManifest ?? snapshot.baseManifest;
  let cumulativeReadSet: SnapshotReadSet = {};
  for (const node of unpromotedChain) {
    cumulativeReadSet = mergeReadSetsPreservingFirst(cumulativeReadSet, node.readSet);
  }
  return { originBaseManifest, cumulativeReadSet };
}

export function promoteSnapshotOp(
  ctx: SnapshotContext & { readonly emitUpdate: DeskEventBus["emitUpdate"] },
  input: PromoteSnapshotInput,
) {
  const snapshots = requireSnapshots(ctx);
  const preSnap = ctx.store.transaction(() => snapshots.getById(input.snapshotId), "BEGIN");
  if (!preSnap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (TERMINAL_SNAPSHOT_STATUSES.has(preSnap.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  const refreshed = refreshSnapshotStateOp(ctx, input.snapshotId);
  if (!refreshed.ok) return refreshed;
  const { snapshot, topic, workspacePath } = refreshed;
  if (TERMINAL_SNAPSHOT_STATUSES.has(snapshot.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  if (
    ctx.store.transaction(
      () => isSnapshotPromotionReadonlyBlocked(ctx.store, snapshots, snapshot),
      "BEGIN",
    )
  ) {
    return { ok: false as const, code: "readonly_sandbox_violation" as const };
  }

  const { originBaseManifest, cumulativeReadSet } = ctx.store.transaction(
    () => resolvePromotionLineageBaseline(snapshots, snapshot),
    "BEGIN",
  );
  const liveManifest = scanWorkspaceManifest(workspacePath);
  const evalRes = SnapshotMergePolicy.evaluateSinglePromotion({
    baseManifest: originBaseManifest,
    headManifest: snapshot.headManifest,
    readSet: cumulativeReadSet,
    liveManifest,
    snapshotId: snapshot.id,
  });
  const strategy: ForkPromoteStrategy = input.strategy ?? "strict_patch";
  if (!evalRes.conflictFree && strategy === "strict_patch") {
    ctx.store.transaction(() => snapshots.markStatus(snapshot.id, "conflicted"));
    return toConflictFailure(evalRes);
  }

  let targetTree: WorkspaceManifest;
  let writeSet: readonly CheckpointFileChange[];
  let backupCheckpoint: Checkpoint | null = null;
  if (evalRes.conflictFree) {
    targetTree = evalRes.targetManifest;
    writeSet = evalRes.writeSet;
  } else {
    const overlay = SnapshotMergePolicy.applyBranchOverlayToManifest({
      baseManifest: originBaseManifest,
      headManifest: snapshot.headManifest,
      liveManifest,
    });
    targetTree = overlay.targetManifest;
    writeSet = overlay.effectiveWriteSet;
    if (overlay.overwrittenDriftPaths.length > 0) {
      const preparedBackup = prepareCheckpointDiffAssets({
        topicId: topic.id,
        workspacePath,
        baselineManifest: originBaseManifest,
        currentManifest: liveManifest,
        taskId: snapshot.ownerThreadId,
        kind: "rewind_backup",
        intentSummary: `候选分支「${snapshot.branchKey}」合入前主线自动备份`,
        decisionNotes: `合入候选分支前自动备份主工作区并发修改（涉及：${overlay.overwrittenDriftPaths.slice(0, 6).join(", ")}）`,
      });
      backupCheckpoint = ctx.store.transaction(() =>
        insertCheckpoint(ctx.store.executor.db, preparedBackup),
      );
    }
  }

  const walRes = commitWalPromotionAndNotify({
    ctx,
    snapshotIds: [snapshot.id],
    topic,
    workspacePath,
    targetTree,
    liveManifest,
    taskId: snapshot.ownerThreadId,
    stage: input.stage,
    intentSummary: input.intentSummary ?? `晋升快照分支 ${snapshot.branchKey}`,
    decisionNotes: input.decisionNotes,
  });
  if (!walRes.ok) return walRes;
  return {
    ok: true as const,
    checkpoint: walRes.checkpoint,
    backupCheckpoint,
    restoredFiles: walRes.restoredFiles,
    promotedMemoryIds: walRes.promotedMemoryIds,
    supersededMemoryIds: walRes.supersededMemoryIds,
    writeSet,
  };
}

function materializeMergedSnapshot(params: {
  ctx: SnapshotContext & { readonly env: SessionEnvironment };
  topic: Topic;
  workspacePath: string;
  baseManifest: WorkspaceManifest;
  mergedManifest: WorkspaceManifest;
  mergedReadSet: SnapshotReadSet;
  mergedWriteSet: readonly CheckpointFileChange[];
  branches: readonly SnapshotRecord[];
  mergedBranchKey: string;
}): { snapshot: SnapshotRecord; sandboxDir: string } {
  const { ctx, topic, workspacePath, branches } = params;
  for (const branch of branches) {
    if (branch.sandboxRelDir && existsSync(branch.sandboxRelDir)) {
      persistSandboxBlobs(workspacePath, branch.sandboxRelDir, params.mergedManifest);
    }
  }
  const mergedId = randomUUID();
  const mat = materializeCowSandbox({
    workspacePath,
    snapshotId: mergedId,
    baseManifest: params.mergedManifest,
    sandboxRoot: ctx.env.DESK_SANDBOX_ROOT ?? null,
  });
  const oldSandboxDirs: string[] = [];
  try {
    const snapshots = requireSnapshots(ctx);
    const mergedSnapshot = ctx.store.transaction(() => {
      const created = snapshots.forkSnapshot({
        id: mergedId,
        topicId: topic.id,
        parentSnapshotId: branches[0]?.parentSnapshotId ?? null,
        branchKey: params.mergedBranchKey,
        sandboxMode: "cow_isolated",
        sandboxRelDir: mat.sandboxDir,
        baseManifest: params.baseManifest,
        headManifest: params.mergedManifest,
      });
      const updated =
        snapshots.updateHeadAndSets(created.id, {
          headManifest: params.mergedManifest,
          readSet: params.mergedReadSet,
          writeSet: params.mergedWriteSet,
        }) ?? created;
      for (const branch of branches) {
        if (branch.sandboxRelDir) oldSandboxDirs.push(branch.sandboxRelDir);
        snapshots.markStatus(branch.id, "dropped", { clearSandboxRelDir: true });
      }
      snapshots.clearSnapshotBindings(branches.map((b) => b.id));
      return updated;
    });
    teardownSandboxDirsSafe(oldSandboxDirs);
    return { snapshot: mergedSnapshot, sandboxDir: mat.sandboxDir };
  } catch (err) {
    teardownSandboxDirsSafe([mat.sandboxDir]);
    throw err;
  }
}

export function mergeSnapshotsOp(
  ctx: SnapshotContext & {
    readonly env: SessionEnvironment;
    readonly emitUpdate: DeskEventBus["emitUpdate"];
  },
  input: MergeSnapshotsInput,
) {
  const uniqueIds = [...new Set(input.snapshotIds)];
  if (uniqueIds.length === 0) return { ok: false as const, code: "invalid_request" as const };

  const refreshedList: Array<{ snapshot: SnapshotRecord; topic: Topic; workspacePath: string }> =
    [];
  for (const sid of uniqueIds) {
    const res = refreshSnapshotStateOp(ctx, sid);
    if (!res.ok) return res;
    if (TERMINAL_SNAPSHOT_STATUSES.has(res.snapshot.status)) {
      return { ok: false as const, code: "invalid_snapshot_status" as const };
    }
    refreshedList.push(res);
  }
  const first = refreshedList[0] as {
    snapshot: SnapshotRecord;
    topic: Topic;
    workspacePath: string;
  };
  if (refreshedList.some((item) => item.topic.id !== first.topic.id)) {
    return { ok: false as const, code: "cross_topic_denied" as const };
  }

  const liveManifest = scanWorkspaceManifest(first.workspacePath);
  const mergeEval = SnapshotMergePolicy.evaluateDisjointMerge({
    liveManifest,
    allowReadWriteOverlap: input.promoteToWorkspace === false,
    branches: refreshedList.map(({ snapshot }) => ({
      snapshotId: snapshot.id,
      baseManifest: snapshot.baseManifest,
      headManifest: snapshot.headManifest,
      readSet: snapshot.readSet,
      writeSet: snapshot.writeSet,
    })),
  });
  if (!mergeEval.conflictFree) return toConflictFailure(mergeEval);

  if (input.promoteToWorkspace === false) {
    const mat = materializeMergedSnapshot({
      ctx,
      topic: first.topic,
      workspacePath: first.workspacePath,
      baseManifest: liveManifest,
      mergedManifest: mergeEval.mergedManifest,
      mergedReadSet: mergeEval.mergedReadSet,
      mergedWriteSet: mergeEval.mergedWriteSet,
      branches: refreshedList.map((r) => r.snapshot),
      mergedBranchKey: input.mergedBranchKey?.trim() || "merged",
    });
    return {
      ok: true as const,
      promoted: false as const,
      snapshot: mat.snapshot,
      sandboxDir: mat.sandboxDir,
      mergedWriteSet: mergeEval.mergedWriteSet,
    };
  }

  const snapshots = requireSnapshots(ctx);
  if (
    ctx.store.transaction(
      () =>
        refreshedList.some((r) =>
          isSnapshotPromotionReadonlyBlocked(ctx.store, snapshots, r.snapshot),
        ),
      "BEGIN",
    )
  ) {
    return { ok: false as const, code: "readonly_sandbox_violation" as const };
  }

  const branchKeys = refreshedList.map((r) => r.snapshot.branchKey).join(", ");
  const walRes = commitWalPromotionAndNotify({
    ctx,
    snapshotIds: uniqueIds,
    topic: first.topic,
    workspacePath: first.workspacePath,
    targetTree: mergeEval.mergedManifest,
    liveManifest,
    taskId: first.snapshot.ownerThreadId,
    stage: input.stage,
    intentSummary: input.intentSummary ?? `合并晋升 ${refreshedList.length} 个分支 (${branchKeys})`,
    decisionNotes: input.decisionNotes,
  });
  if (!walRes.ok) return walRes;
  return {
    ok: true as const,
    promoted: true as const,
    checkpoint: walRes.checkpoint,
    restoredFiles: walRes.restoredFiles,
    promotedMemoryIds: walRes.promotedMemoryIds,
    supersededMemoryIds: walRes.supersededMemoryIds,
    mergedWriteSet: mergeEval.mergedWriteSet,
  };
}

function applyWriteSetToSandboxDir(
  childSandboxDir: string,
  parentSandboxDir: string,
  writeSet: readonly CheckpointFileChange[],
): void {
  for (const change of writeSet) {
    const norm = normalizeWorkspaceRelPath(change.path);
    if (!norm.ok) continue;
    const dstAbs = path.join(parentSandboxDir, ...norm.relPath.split("/"));
    if (change.change === "deleted") {
      rmSync(dstAbs, { force: true });
      pruneEmptyParents(path.dirname(dstAbs), parentSandboxDir);
      continue;
    }
    const srcAbs = path.join(childSandboxDir, ...norm.relPath.split("/"));
    if (!existsSync(srcAbs)) continue;
    mkdirSync(path.dirname(dstAbs), { recursive: true });
    copyFileSync(srcAbs, dstAbs);
  }
}

function mergeChildSnapshotOp(ctx: SnapshotContext, input: MergeChildSnapshotInput) {
  const childRef = refreshSnapshotStateOp(ctx, input.childSnapshotId);
  if (!childRef.ok) return childRef;
  const child = childRef.snapshot;
  if (TERMINAL_SNAPSHOT_STATUSES.has(child.status)) {
    return { ok: false as const, code: "invalid_snapshot_status" as const };
  }
  if (!child.parentSnapshotId) return { ok: false as const, code: "no_parent_snapshot" as const };

  const parentRef = refreshSnapshotStateOp(ctx, child.parentSnapshotId);
  if (!parentRef.ok) return parentRef;
  const parent = parentRef.snapshot;
  const parentDir = parent.sandboxMode === "cow_isolated" ? parent.sandboxRelDir : null;
  if (!parentDir || !existsSync(parentDir)) {
    return { ok: false as const, code: "parent_not_isolated" as const };
  }

  const evalRes = SnapshotMergePolicy.evaluateSinglePromotion({
    baseManifest: child.baseManifest,
    headManifest: child.headManifest,
    readSet: child.readSet,
    liveManifest: parent.headManifest,
    snapshotId: child.id,
  });
  const snapshots = requireSnapshots(ctx);
  if (!evalRes.conflictFree) {
    ctx.store.transaction(() => snapshots.markStatus(child.id, "conflicted"));
    return toConflictFailure(evalRes);
  }

  if (child.sandboxRelDir && existsSync(child.sandboxRelDir)) {
    persistSandboxBlobs(childRef.workspacePath, child.sandboxRelDir, child.headManifest);
    applyWriteSetToSandboxDir(child.sandboxRelDir, parentDir, evalRes.writeSet);
  }

  const newParentHead = scanWorkspaceManifest(parentDir);
  const newParentWriteSet = SnapshotMergePolicy.diffManifests(parent.baseManifest, newParentHead);
  const mergedParentReadSet = mergeReadSetsPreservingFirst(parent.readSet, child.readSet);

  const committed = ctx.store.transaction(() => {
    const updatedParent = snapshots.updateHeadAndSets(parent.id, {
      headManifest: newParentHead,
      readSet: mergedParentReadSet,
      writeSet: newParentWriteSet,
    });
    snapshots.markStatus(child.id, "promoted", { clearSandboxRelDir: true });
    snapshots.clearSnapshotBindings([child.id]);
    return { updatedParent: updatedParent ?? parent, reparentedMemories: 0 };
  });

  teardownSandboxDirsSafe([child.sandboxRelDir]);
  return {
    ok: true as const,
    parentSnapshot: committed.updatedParent,
    mergedWriteSet: evalRes.writeSet,
    reparentedMemories: committed.reparentedMemories,
  };
}

function dropSnapshotSubtreeOp(ctx: SnapshotContext, snapshotId: string) {
  const snapshots = requireSnapshots(ctx);
  const existing = ctx.store.transaction(() => snapshots.getById(snapshotId), "BEGIN");
  if (!existing) return { ok: false as const, code: "snapshot_not_found" as const };
  const dropped = snapshots.dropSubtreeInTx(snapshotId);
  teardownSandboxDirsSafe(dropped.sandboxDirs);
  return {
    ok: true as const,
    droppedIds: dropped.droppedIds,
    droppedMemories: dropped.droppedMemories,
    cleanedSandboxCount: dropped.sandboxDirs.length,
  };
}

export function getSnapshotFileDiffOp(
  ctx: SnapshotContext,
  input: {
    topicId: string;
    snapshotId: string;
    path: string;
    against?: "base" | "live" | undefined;
  },
) {
  return ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(input.topicId);
    if (!topic) {
      return { ok: false as const, status: 404 as const, code: "topic_not_found" as const };
    }
    if (!ctx.snapshots) {
      return { ok: false as const, status: 404 as const, code: "snapshot_not_found" as const };
    }
    const snap = ctx.snapshots.getById(input.snapshotId);
    const verifyReceipt = snap?.verifyReceiptId
      ? getReceiptById(ctx.store.executor.db, snap.verifyReceiptId)
      : null;
    return ctx.snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: topic.workspacePath,
      snapshotId: input.snapshotId,
      relPath: input.path,
      ...(input.against ? { against: input.against } : {}),
      verifyReceipt,
    });
  }, "BEGIN");
}

const MAX_VERIFY_STREAM_CHARS = 8_000;

function clampVerifyStreamLog(raw: string | undefined): string {
  if (!raw) return "";
  return raw.length <= MAX_VERIFY_STREAM_CHARS
    ? raw
    : `${raw.slice(0, 3_600)}\n…(truncated)…\n${raw.slice(-4_000)}`;
}

function extractStreamsFromReceiptOutput(
  ctx: { readonly store: SessionStore },
  threadId: string,
  workspacePath: string,
  receiptId: string | null,
): { stdout: string; stderr: string } {
  if (!receiptId) return { stdout: "", stderr: "" };
  const hit = ctx.store.transaction(
    () =>
      ctx.store.receipts
        .listTurnReceipts({ threadId, workspacePath, limit: 60 })
        .find((r) => r.receiptId === receiptId) ?? null,
    "BEGIN",
  );
  if (!hit?.outputPreview) return { stdout: "", stderr: "" };
  try {
    const parsed = JSON.parse(hit.outputPreview) as {
      stdout?: unknown;
      stderr?: unknown;
    };
    return {
      stdout: clampVerifyStreamLog(typeof parsed.stdout === "string" ? parsed.stdout : ""),
      stderr: clampVerifyStreamLog(typeof parsed.stderr === "string" ? parsed.stderr : ""),
    };
  } catch {
    return { stdout: clampVerifyStreamLog(hit.outputPreview), stderr: "" };
  }
}

type VerifyGateScriptOutcome = {
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly receiptId: string | null;
  readonly failureReason?: string;
};

type VerifyGateHostContext = {
  readonly store: SessionStore;
  readonly snapshots?: SnapshotStore | undefined;
  readonly env?: SessionEnvironment | NodeJS.ProcessEnv | undefined;
};

const CANCELLED_VERIFY_GATE: VerifyGateScriptOutcome = {
  passed: false,
  exitCode: null,
  stdout: "",
  stderr: "VerifyGate aborted.",
  receiptId: null,
  failureReason: "VerifyGate aborted.",
};

async function executeVerifyGateScript(params: {
  readonly ctx: VerifyGateHostContext;
  readonly workspacePath: string;
  readonly execRoot: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly callIdPrefix?: string;
}): Promise<VerifyGateScriptOutcome> {
  const { ctx, workspacePath, execRoot, threadId, runId, command, args } = params;
  if (params.signal?.aborted) return CANCELLED_VERIFY_GATE;
  const readonlyMounts = resolveVerifiedCowSandboxMounts(execRoot, workspacePath);
  const baseRes = await runProjectScript({
    rootDir: execRoot,
    ...(readonlyMounts.length > 0 ? { readonlyMounts } : {}),
    command,
    args: [...args],
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    ...(ctx.env ? { env: ctx.env as NodeJS.ProcessEnv } : {}),
  });
  const rawRes =
    isBoundWorkspaceDir(execRoot) && baseRes.code !== "workspace_not_bound"
      ? {
          ...baseRes,
          postExecTreeSha256: computeManifestTreeSha256(scanWorkspaceManifest(execRoot)),
        }
      : baseRes;
  if (params.signal?.aborted) return CANCELLED_VERIFY_GATE;
  const passed = Boolean(rawRes.ok) && rawRes.exitCode === 0;
  const stdout = clampVerifyStreamLog(rawRes.stdout);
  const stderr = clampVerifyStreamLog(rawRes.stderr);
  const exitCode = rawRes.exitCode ?? null;

  let receiptId: string | null = null;
  if (runId) {
    const prefix = params.callIdPrefix ?? "vgate";
    const recorded = ctx.store.transaction(() => {
      const nextSeq =
        ctx.store.receipts
          .listReplayReceipts(threadId)
          .filter((r) => r.runId === runId)
          .reduce((max, r) => Math.max(max, r.seq), 0) + 1;
      return ctx.store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath,
        executionRootDir: execRoot,
        executions: [
          {
            seq: nextSeq,
            toolCallId: `${prefix}_${randomUUID().slice(0, 8)}`,
            toolName: DEFAULT_TREE_HASH_EXEC_TOOL_ID,
            args: { command, args: [...args] },
            ok: passed,
            durationMs: Number(rawRes.durationMs ?? 0),
            rawOutput: JSON.stringify(rawRes),
            ...(rawRes.postExecTreeSha256 ? { postExecTreeSha256: rawRes.postExecTreeSha256 } : {}),
          },
        ],
      });
    });
    receiptId = recorded[0]?.receiptId ?? null;
  }

  if (passed) {
    return { passed: true, exitCode, stdout, stderr, receiptId };
  }
  const tail = [rawRes.stderr, rawRes.stdout].filter(Boolean).join("\n").trim().slice(-600);
  return {
    passed: false,
    exitCode,
    stdout,
    stderr,
    receiptId,
    failureReason: `exitCode=${String(exitCode ?? "null")}${tail ? `: ${tail}` : ""}`,
  };
}

type CanonicalVerifyGateResult =
  | {
      readonly status: "passed";
      readonly receiptId: string | null;
      readonly summary: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly snapshot: SnapshotRecord;
      readonly spawnedReceiptId: string | null;
    }
  | {
      readonly status: "failed";
      readonly receiptId: string | null;
      readonly reason: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly snapshot: SnapshotRecord;
      readonly spawnedReceiptId: string | null;
    };

export async function evaluateAndRunVerifyGate(params: {
  readonly ctx: VerifyGateHostContext;
  readonly gate: WorkflowVerifyGatePredicate;
  readonly snapshot: SnapshotRecord;
  readonly workspacePath: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly turnStartIso?: string;
  readonly workerReceipt: WorkerReceipt | null;
  readonly signal?: AbortSignal;
  readonly callIdPrefix?: string;
}): Promise<CanonicalVerifyGateResult> {
  const { ctx, gate, workspacePath, threadId, runId, workerReceipt } = params;
  let snap = params.snapshot;
  const readReceipts = () =>
    ctx.store.transaction(
      () => ctx.store.receipts.listExecForThread(threadId, params.turnStartIso),
      "BEGIN",
    );

  let evalRes = evaluateVerifyGate({
    gate,
    currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
    receiptsInTurn: readReceipts(),
    existingFiles: snap.headManifest,
    workerReceipt,
  });

  let rerunStdout = "";
  let rerunStderr = "";
  let spawnedReceiptId: string | null = null;

  if (evalRes.status === "needs_host_rerun") {
    const execRoot =
      resolveSnapshotExecutionDir(ctx.snapshots, snap, workspacePath).executionRootDir ??
      workspacePath;
    const rerun = await executeVerifyGateScript({
      ctx,
      workspacePath,
      execRoot,
      threadId,
      runId,
      command: evalRes.command,
      args: evalRes.args,
      ...(evalRes.timeoutMs !== undefined ? { timeoutMs: evalRes.timeoutMs } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.callIdPrefix ? { callIdPrefix: params.callIdPrefix } : {}),
    });
    rerunStdout = rerun.stdout;
    rerunStderr = rerun.stderr;
    spawnedReceiptId = rerun.receiptId;

    if (params.signal?.aborted) {
      return {
        status: "failed",
        receiptId: null,
        reason: "VerifyGate aborted.",
        stdout: "",
        stderr: "VerifyGate aborted.",
        snapshot: snap,
        spawnedReceiptId: null,
      };
    }
    const postRefresh = refreshSnapshotStateOp(ctx, snap.id);
    if (postRefresh.ok) snap = postRefresh.snapshot;

    evalRes = evaluateVerifyGate({
      gate,
      currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
      receiptsInTurn: readReceipts(),
      existingFiles: snap.headManifest,
      workerReceipt,
      hostRerunAttempted: true,
      hostRerunReceiptId: rerun.receiptId,
      ...(rerun.failureReason ? { hostRerunFailureReason: rerun.failureReason } : {}),
    });
  }

  if (evalRes.status === "passed") {
    const streams =
      rerunStdout || rerunStderr
        ? { stdout: rerunStdout, stderr: rerunStderr }
        : extractStreamsFromReceiptOutput(ctx, threadId, workspacePath, evalRes.receiptId);
    return {
      status: "passed",
      receiptId: evalRes.receiptId,
      summary: evalRes.summary,
      stdout: streams.stdout,
      stderr: streams.stderr,
      snapshot: snap,
      spawnedReceiptId,
    };
  }

  const failedReceiptId = evalRes.status === "failed" ? (evalRes.receiptId ?? null) : null;
  const streams =
    rerunStdout || rerunStderr
      ? { stdout: rerunStdout, stderr: rerunStderr }
      : extractStreamsFromReceiptOutput(ctx, threadId, workspacePath, failedReceiptId);
  return {
    status: "failed",
    receiptId: failedReceiptId,
    reason: evalRes.status === "failed" ? evalRes.reason : "Host verification did not pass.",
    stdout: streams.stdout,
    stderr: streams.stderr,
    snapshot: snap,
    spawnedReceiptId,
  };
}
