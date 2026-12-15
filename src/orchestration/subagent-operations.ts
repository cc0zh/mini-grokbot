import { randomUUID } from "node:crypto";
import {
  type AgentType,
  type CapabilityPackId,
  type DeskQueuedUpdate,
  type EpochFenceToken,
  escapeXmlAttr,
  type SnapshotRecord,
  type SpawnSubagentInput,
  type SpawnSubagentResult,
  TESTER_DEFAULT_WRITE_SCOPE,
  type Topic,
  type WorkerSession,
  type WorkflowVerifyGatePredicate,
} from "../contracts/index.js";
import { canonicalizeExecArgv, parseShellFreeArgv } from "../governance/exec-argv.js";
import { SkillPolicy } from "../governance/skill-policy.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import type { DeskStore } from "../state/desk-store.js";
import type { InheritedReadSlice } from "../state/receipt-read-seeding.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import { isTurnLive } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import {
  dropSnapshotSubtreeOp,
  forkSnapshotOp,
  mergeChildSnapshotOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  resolveSnapshotExecutionDir,
} from "./snapshot-operations.js";
import { createKeyedAsyncMutex, evaluateAndRunVerifyGate } from "./verify-gate-runner.js";
import {
  applyWorkerLifecycleInTx,
  flushWorkerLifecyclePostCommit,
  resolveActiveParentForSubagentSettle,
  settleEphemeralSubagentInTx,
} from "./worker-lifecycle.js";

export const MAX_ACTIVE_SUBAGENTS_PER_PARENT = 4;
export const INHERITED_READS_MAX_CHARS = 20_000;

const INHERITED_READS_OPEN =
  '<inherited-file-reads note="以上文件切片已在父会话读取且当前哈希未变，可直接参考，编辑前或怀疑变更时再重读">';
const INHERITED_READS_CLOSE = "</inherited-file-reads>";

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

function buildSeededSubagentPrompt(params: {
  ctx: DeskRuntimeContext;
  parent: WorkerSession;
  topic: Topic;
  childSnapshotId: string | null;
  allowedPacks: readonly CapabilityPackId[];
  basePrompt: string;
}): string {
  const { ctx, parent, topic, childSnapshotId, allowedPacks, basePrompt } = params;
  if (!topic.workspacePath || !allowedPacks.includes("project_fs")) {
    return basePrompt;
  }
  const slices = ctx.store.transaction(() => {
    const childSnap = childSnapshotId ? ctx.store.snapshots.getById(childSnapshotId) : null;
    const childExec = resolveSnapshotExecutionDir(ctx.store, childSnap, topic.workspacePath);
    const taskMeta = ctx.store.tasks.get(parent.id);
    const activeMsgs = ctx.store.sessions
      .listMessagesSinceHandoffBoundary(parent.id)
      .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
    const activeMsgIds = new Set(activeMsgs.map((m) => m.id));
    const validRunIds = new Set(
      ctx.store
        .listRuns(parent.id, 200)
        .filter((r) => activeMsgIds.has(r.inputMessageId))
        .map((r) => r.id),
    );
    const liveRunId = ctx.store.getActiveRunId(parent.id);
    if (liveRunId) validRunIds.add(liveRunId);
    return ctx.store.receipts.collectInheritedReadSlices({
      threadId: parent.id,
      validRunIds,
      workspacePath: topic.workspacePath,
      childExecutionRootDir: childExec.executionRootDir,
      childHeadManifest: childSnap?.headManifest ?? null,
      maxTotalChars: INHERITED_READS_MAX_CHARS,
    });
  }, "BEGIN");
  const inheritedBlock = formatInheritedFileReadsBlock(slices, INHERITED_READS_MAX_CHARS);
  return inheritedBlock ? `${inheritedBlock}\n\n${basePrompt}` : basePrompt;
}
const AUTH_FORK_ERROR_CODES = new Set(["depth_limit_exceeded", "capability_pack_escalation"]);
const READONLY_AGENT_SET = new Set<AgentType>(["scout", "reviewer"]);
const parentSettlementMutex = createKeyedAsyncMutex();

export interface SpawnSubagentOpInput {
  readonly parentThreadId: string;
  readonly input: SpawnSubagentInput;
  readonly fence?: EpochFenceToken;
}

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
  const agentType = input.agentType ?? (input.mode === "subworker" ? "worker" : "scout");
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

function countActiveChildrenInTx(store: DeskStore, topicId: string, parentId: string): number {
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

function validateSpawnPreconditions(
  ctx: DeskRuntimeContext,
  parentThreadId: string,
  input: SpawnSubagentInput,
):
  | {
      ok: true;
      parent: WorkerSession;
      parentSnap: SnapshotRecord | null;
      topic: Topic;
      allowedPacks: readonly CapabilityPackId[];
      agentType: Exclude<WorkerSession["agentType"], "general">;
      mode: "scout" | "subworker";
    }
  | { ok: false; result: SpawnSubagentResult } {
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

  const loaded = ctx.store.transaction(() => {
    const parent = ctx.store.getWorkerSession(parentThreadId);
    if (!parent) return null;
    const topic = ctx.store.getTopic(parent.topicId);
    if (!topic) return null;
    const parentSnap = parent.activeSnapshotId
      ? ctx.store.snapshots.getById(parent.activeSnapshotId)
      : null;
    const parentWorkflow =
      parent.workflowRunId ??
      parentSnap?.workflowRunId ??
      ctx.store.workflows.findByWorkerThreadId(parent.id)?.id ??
      null;
    return {
      parent,
      parentSnap,
      parentWorkflow,
      topic,
      activeCount: countActiveChildrenInTx(ctx.store, topic.id, parent.id),
    };
  }, "BEGIN");

  if (!loaded) {
    return {
      ok: false,
      result: failSpawn("parent_not_found", "Parent Co-Worker not found."),
    };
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
      result: failSpawn("depth_limit_exceeded", "Sub-agents (depth >= 2) cannot spawn sub-agents."),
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
    parentSnap,
    topic,
    allowedPacks: capCheck.allowedPacks,
    agentType,
    mode,
  };
}

function resolveChildWriteScope(
  agentType: Exclude<WorkerSession["agentType"], "general">,
  explicitScope: readonly string[] | undefined,
): readonly string[] | null {
  if (explicitScope && explicitScope.length > 0) return explicitScope;
  return agentType === "tester" ? TESTER_DEFAULT_WRITE_SCOPE : null;
}

function provisionSubagentSession(params: {
  ctx: DeskRuntimeContext;
  parent: WorkerSession;
  topic: Topic;
  input: SpawnSubagentInput;
  allowedPacks: readonly CapabilityPackId[];
  agentType: Exclude<WorkerSession["agentType"], "general">;
  mode: "scout" | "subworker";
}):
  | { ok: true; childThreadId: string; snapshotId: string | null }
  | { ok: false; result: SpawnSubagentResult } {
  const { ctx, parent, topic, input, allowedPacks, agentType, mode } = params;
  const childName = input.brief.trim().slice(0, 48);
  const writeScope = resolveChildWriteScope(agentType, input.writeScope);
  const verifyCommand = mode === "subworker" ? input.verifyCommand?.trim() || null : null;

  if (!topic.workspacePath) {
    if (mode === "subworker") {
      return {
        ok: false,
        result: failSpawn("snapshot_fork_failed", "Workspace not bound for isolated subworker."),
      };
    }
    const childThreadId = ctx.store.transaction(() => {
      const worker = ctx.store.createWorkerSession({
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
      ctx.store.tasks.ensure({
        taskId: worker.id,
        stage: null,
        originSessionId: parent.id,
        originMessageId: null,
        originText: childName,
      });
      ctx.store.sessions.setExecutionConfig(worker.id, {
        verifyCommand: null,
        writeScope,
        subagentMode: mode,
      });
      return worker.id;
    });
    return { ok: true, childThreadId, snapshotId: null };
  }

  const forked = forkSnapshotOp(ctx, {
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
  ctx.store.transaction(() => {
    ctx.store.updateWorkerState(childThreadId, "running");
    ctx.store.tasks.touchHeartbeat(childThreadId);
    ctx.store.sessions.setExecutionConfig(childThreadId, {
      verifyCommand,
      writeScope,
      subagentMode: mode,
    });
  });
  return { ok: true, childThreadId, snapshotId: forked.snapshot.id };
}

export function spawnSubagentOp(
  ctx: DeskRuntimeContext,
  params: SpawnSubagentOpInput,
): SpawnSubagentResult {
  if (params.fence && !isTurnLive(ctx, params.fence)) {
    return failSpawn("unavailable", "stale_epoch");
  }
  const checked = validateSpawnPreconditions(ctx, params.parentThreadId, params.input);
  if (!checked.ok) return checked.result;

  const provisioned = provisionSubagentSession({
    ctx,
    parent: checked.parent,
    topic: checked.topic,
    input: params.input,
    allowedPacks: checked.allowedPacks,
    agentType: checked.agentType,
    mode: checked.mode,
  });
  if (!provisioned.ok) return provisioned.result;

  const inheritedSubagentSkills = SkillPolicy.mergeSkillNames(
    ctx.skillSessions?.getAssignedSkills(checked.parent.id),
  );
  if (inheritedSubagentSkills.length > 0) {
    ctx.skillSessions?.assignSkills(provisioned.childThreadId, inheritedSubagentSkills);
  }

  ctx.emitUpdate("worker_updated", {
    topicId: checked.topic.id,
    threadId: provisioned.childThreadId,
    workerSessionId: provisioned.childThreadId,
  });
  const promptText = buildSeededSubagentPrompt({
    ctx,
    parent: checked.parent,
    topic: checked.topic,
    childSnapshotId: provisioned.snapshotId,
    allowedPacks: checked.allowedPacks,
    basePrompt: params.input.prompt,
  });
  setImmediate(() =>
    ctx.runGuarded("subagent_turn", () =>
      ctx.spawnDelegatedTurn(provisioned.childThreadId, promptText, "system"),
    ),
  );
  return {
    accepted: true,
    mode: checked.mode,
    agentType: checked.agentType,
    subagentSessionId: provisioned.childThreadId,
    snapshotId: provisioned.snapshotId,
    allowedPacks: checked.allowedPacks,
  };
}

function deliverNoticeToParent(
  ctx: DeskRuntimeContext,
  parentThreadId: string,
  dedupKey: string,
  update: DeskQueuedUpdate,
): void {
  ctx.enqueueParentNotice(dedupKey, {
    ...update,
    targetSessionId: parentThreadId,
  });
}

async function runSubworkerVerifyGate(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  workspacePath: string;
  verifyCommand: string;
  latestRunId: string | null;
  receiptIds: string[];
}): Promise<
  { ok: true; summary: string; snapshot: SnapshotRecord } | { ok: false; reason: string }
> {
  const { ctx, child, workspacePath, verifyCommand, latestRunId, receiptIds } = params;
  const canonical = canonicalizeExecArgv(verifyCommand);
  if (!canonical.ok) return { ok: false, reason: canonical.message };
  const [command, ...args] = canonical.argv;
  const gate: WorkflowVerifyGatePredicate = {
    kind: "script_exit_zero",
    command: command as string,
    args,
  };
  const evalRes = await evaluateAndRunVerifyGate({
    ctx,
    gate,
    snapshot: params.childSnap,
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
  ctx.store.transaction(() => {
    ctx.store.snapshots.markStatus(evalRes.snapshot.id, "verified", {
      verifyReceiptId: evalRes.receiptId,
      verifySummary: evalRes.summary,
    });
  });
  return { ok: true, summary: evalRes.summary, snapshot: evalRes.snapshot };
}

function buildSubagentNotice(params: {
  child: WorkerSession;
  topicTitle: string;
  parentThreadId: string;
  kind: DeskQueuedUpdate["kind"];
  summary: string;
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
    blocker: params.blocker,
    receiptIds: [...new Set(params.receiptIds)].slice(-16),
    changedFiles,
    verification,
    checkpointId,
    timestamp: new Date().toISOString(),
  };
}

function buildSubworkerMergeFailureNotice(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  topicTitle: string;
  parentThreadId: string;
  receiptIds: readonly string[];
  failure: {
    readonly code: string;
    readonly conflictPaths?: readonly string[];
  };
}): DeskQueuedUpdate {
  const { ctx, child, childSnap, topicTitle, parentThreadId, receiptIds, failure } = params;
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
  dropSnapshotSubtreeOp(ctx, childSnap.id);
  return buildSubagentNotice({
    child,
    topicTitle,
    parentThreadId,
    kind: "worker_error",
    summary: `[subworker 子代理「${child.name}」合流失败] ${failure.code}`,
    blocker: failure.code,
    receiptIds,
  });
}

function mergeOrPromoteSubworker(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  parent: WorkerSession | null;
  parentSnap: SnapshotRecord | null;
  topicTitle: string;
  parentThreadId: string;
  receiptIds: readonly string[];
  verifySummary: string | null;
}): DeskQueuedUpdate {
  const { ctx, child, childSnap, parent, parentSnap, topicTitle, parentThreadId, receiptIds } =
    params;
  const liveParent = resolveActiveParentForSubagentSettle(ctx.store, child.parentThreadId, parent);
  if (!liveParent) {
    dropSnapshotSubtreeOp(ctx, childSnap.id);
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
    dropSnapshotSubtreeOp(ctx, childSnap.id);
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

  if (parentIsolated) {
    const merged = mergeChildSnapshotOp(ctx, { childSnapshotId: childSnap.id });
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
    return buildSubworkerMergeFailureNotice({
      ctx,
      child,
      childSnap,
      topicTitle,
      parentThreadId,
      receiptIds,
      failure: merged,
    });
  }

  const promoted = promoteSnapshotOp(ctx, {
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
  return buildSubworkerMergeFailureNotice({
    ctx,
    child,
    childSnap,
    topicTitle,
    parentThreadId,
    receiptIds,
    failure: promoted,
  });
}

function loadSubagentSettlementContext(ctx: DeskRuntimeContext, childThreadId: string) {
  return ctx.store.transaction(() => {
    const child = ctx.store.getWorkerSession(childThreadId);
    if (!child) return null;
    const execCfg = ctx.store.sessions.getExecutionConfig(child.id);
    if (execCfg.subagentMode === null) return null;

    ctx.store.sessions.setExecutionConfig(child.id, {
      verifyCommand: null,
      subagentMode: null,
    });
    settleEphemeralSubagentInTx(ctx.store, childThreadId);
    ctx.store.tasks.setUndeliveredCompletion(childThreadId, false);
    ctx.store.mailbox.deleteParentNotice("secretary", `worker:${child.id}`);

    let parent: WorkerSession | null = null;
    let parentSnap: SnapshotRecord | null = null;
    if (child.parentThreadId) {
      ctx.store.mailbox.deleteParentNotice(child.parentThreadId, `worker:${child.id}`);
      parent = ctx.store.getWorkerSession(child.parentThreadId);
      const parentSnapId = parent?.activeSnapshotId;
      if (parentSnapId) parentSnap = ctx.store.snapshots.getById(parentSnapId);
    }
    const topicTitle = ctx.store.getTopic(child.topicId)?.title ?? child.topicId;
    const childSnap = child.activeSnapshotId
      ? ctx.store.snapshots.getById(child.activeSnapshotId)
      : (ctx.store.snapshots
          .listByTopic(child.topicId, { limit: 100 })
          .find((s) => s.ownerThreadId === child.id) ?? null);
    const latestRunId = ctx.store.getLatestRun(child.id)?.id ?? null;
    const receiptIds = ctx.store.receipts.listReplayReceipts(child.id).map((r) => r.receiptId);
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
}

async function settleSubworkerBranch(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  parent: WorkerSession | null;
  parentSnap: SnapshotRecord | null;
  topicTitle: string;
  parentThreadId: string;
  latestRunId: string | null;
  verifyCommand: string | undefined;
  receiptIds: string[];
}): Promise<DeskQueuedUpdate> {
  const { ctx, child, childSnap, parent, parentSnap, topicTitle, parentThreadId, receiptIds } =
    params;
  const refreshed = refreshSnapshotStateOp(ctx, childSnap.id);
  if (!refreshed.ok) {
    dropSnapshotSubtreeOp(ctx, childSnap.id);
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
    const verified = await runSubworkerVerifyGate({
      ctx,
      child,
      childSnap: refreshed.snapshot,
      workspacePath: refreshed.workspacePath,
      verifyCommand: params.verifyCommand,
      latestRunId: params.latestRunId,
      receiptIds,
    });
    if (!verified.ok) {
      dropSnapshotSubtreeOp(ctx, childSnap.id);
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

  return mergeOrPromoteSubworker({
    ctx,
    child,
    childSnap: refreshed.snapshot,
    parent,
    parentSnap,
    topicTitle,
    parentThreadId,
    receiptIds,
    verifySummary,
  });
}

/**
 * Post-commit sub-agent settlement hook invoked from `DeskCoordinator.onTurnSettled`.
 * Returns `true` when this hook took ownership of the settled thread.
 */
export async function settleSubagentTurnOp(
  ctx: DeskRuntimeContext,
  threadId: string,
  settledStatus: string,
): Promise<boolean> {
  const worker = ctx.store.transaction(() => ctx.store.getWorkerSession(threadId), "BEGIN");
  if (!worker) return false;

  if (worker.depth < 2) {
    ctx.drainMailbox(worker.id);
    return ctx.store.transaction(
      () => countActiveChildrenInTx(ctx.store, worker.topicId, worker.id) > 0,
      "BEGIN",
    );
  }

  const loaded = loadSubagentSettlementContext(ctx, threadId);
  if (!loaded) return true;
  flushWorkerLifecyclePostCommit(ctx, {
    abortTargets: [],
    sandboxDirsToCleanup: [],
    skillThreadsToRelease: [loaded.child.id],
  });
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
    if (childSnap) dropSnapshotSubtreeOp(ctx, childSnap.id);
    return true;
  }
  const isSubworker = childSnap?.sandboxMode === "cow_isolated";
  const receipt = child.lastReceipt;
  const turnFailed = settledStatus !== "completed" || receipt?.status !== "done";
  const dedupKey = `subagent:${child.id}:${latestRunId ?? "settled"}`;

  await parentSettlementMutex.withLock(parentThreadId, async () => {
    if (!isSubworker || !childSnap || turnFailed) {
      if (childSnap) dropSnapshotSubtreeOp(ctx, childSnap.id);
      deliverNoticeToParent(
        ctx,
        parentThreadId,
        dedupKey,
        buildSubagentNotice({
          child,
          topicTitle,
          parentThreadId,
          kind: turnFailed ? "worker_error" : "worker_done",
          summary: `[${isSubworker ? "subworker" : "scout"} 子代理「${child.name}」回执] ${receipt?.summary ?? settledStatus}`,
          blocker: receipt?.blocker ?? (turnFailed ? settledStatus : null),
          receiptIds,
        }),
      );
      return;
    }

    const notice = await settleSubworkerBranch({
      ctx,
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
    deliverNoticeToParent(ctx, parentThreadId, dedupKey, notice);
  });
  return true;
}

function collectDescendantThreadIds(
  allWorkers: readonly WorkerSession[],
  seedThreadIds: ReadonlySet<string>,
  checkpointCreatedAt: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  const descendants = new Set<string>();
  const queue: string[] = [...seedThreadIds];
  for (const w of allWorkers) {
    if (w.parentThreadId) {
      const bucket = childrenByParent.get(w.parentThreadId) ?? [];
      bucket.push(w.id);
      childrenByParent.set(w.parentThreadId, bucket);
    }
    if (w.depth >= 2 && (w.createdAt >= checkpointCreatedAt || w.activeSnapshotId !== null)) {
      descendants.add(w.id);
      queue.push(w.id);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    for (const childId of childrenByParent.get(queue[head] as string) ?? []) {
      if (!descendants.has(childId)) {
        descendants.add(childId);
        queue.push(childId);
      }
    }
  }
  return [...descendants];
}

/**
 * Transactional cascading rewind helper invoked from `rewindCheckpointOp` inside SQLite tx.
 */
export function collectCascadingRewindSubtreeInTx(
  store: DeskStore,
  input: {
    readonly topicId: string;
    readonly checkpointCreatedAt: string;
    readonly rewoundThreadIds: readonly string[];
  },
): {
  droppedIds: string[];
  sandboxDirs: string[];
  droppedMemories: number;
  pausedThreadIds: string[];
} {
  const allWorkers = store.listWorkerSessions(input.topicId, {
    includeSubagents: true,
    includeDismissed: true,
  });
  const seedSet = new Set(input.rewoundThreadIds);
  const pausedThreadIds = collectDescendantThreadIds(
    allWorkers,
    seedSet,
    input.checkpointCreatedAt,
  );
  const descendantSet = new Set(pausedThreadIds);

  for (const tid of pausedThreadIds) {
    applyWorkerLifecycleInTx(store, tid, "rewind_cascade_child");
    store.updateWorkerSnapshotBinding(tid, { activeSnapshotId: null });
    store.tasks.setUndeliveredCompletion(tid, false);
  }

  const allSnapshots = store.snapshots.listByTopic(input.topicId, {
    limit: 200,
  });
  const targetSnapshots = allSnapshots.filter((snap) => {
    if (snap.status === "dropped") return false;
    const inTree =
      snap.ownerThreadId !== null &&
      (seedSet.has(snap.ownerThreadId) || descendantSet.has(snap.ownerThreadId));
    return snap.status !== "promoted" || snap.createdAt >= input.checkpointCreatedAt || inTree;
  });
  const targetIds = new Set(targetSnapshots.map((s) => s.id));
  const roots = targetSnapshots.filter((s) => !targetIds.has(s.parentSnapshotId ?? ""));

  const droppedIds: string[] = [];
  const sandboxDirs: string[] = [];
  let droppedMemories = 0;
  for (const root of roots) {
    const res = store.dropSnapshotSubtreeInTx(root.id);
    droppedIds.push(...res.droppedIds);
    sandboxDirs.push(...res.sandboxDirs);
    droppedMemories += res.droppedMemories;
  }
  return { droppedIds, sandboxDirs, droppedMemories, pausedThreadIds };
}
