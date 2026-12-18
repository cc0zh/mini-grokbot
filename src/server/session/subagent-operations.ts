import { randomUUID } from "node:crypto";
import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";
import type { Topic, WorkerSession } from "../../shared/session-protocol.js";
import type { WorkflowVerifyGatePredicate } from "../../shared/workflow-protocol.js";
import { MAX_CALLER_DEPTH, TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import { canonicalizeExecArgv, parseShellFreeArgv } from "../infra/exec-argv.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import type {
  ChildCapabilityValidationResult,
  SnapshotRecord,
} from "../workspace/snapshot-types.js";
import { isTurnLive } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { SpawnSubagentInput, SpawnSubagentResult } from "./receipt-schemas.js";
import {
  clampResearchReport,
  formatInheritedFileReadsBlock,
  INHERITED_READS_MAX_CHARS,
  SCOUT_REPORT_MAX_CHARS,
} from "./scout-handoff.js";
import { enqueueParentNotice } from "./session-mailbox.js";
import type { SessionStore } from "./session-store.js";
import { SkillPolicy } from "./skill-policy.js";
import {
  awaitSpawnedSubagentCompletion,
  collectCascadingRewindSubtreeInTx,
  propagateAndExtractChildReport,
  resolveScoutOrFailedSubagentDelivery,
  settleAwaitedSubagentWaiter,
} from "./subagent-settlement.js";
import { isMessageExcludedByRewind } from "./task-meta.js";
import {
  flushWorkerLifecyclePostCommit,
  resolveActiveParentForSubagentSettle,
  settleEphemeralSubagentInTx,
} from "./worker-lifecycle.js";

export {
  collectCascadingRewindSubtreeInTx,
  formatInheritedFileReadsBlock,
  INHERITED_READS_MAX_CHARS,
};
export const MAX_ACTIVE_SUBAGENTS_PER_PARENT = 4;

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
    const childSnap = childSnapshotId ? (ctx.snapshots?.getById(childSnapshotId) ?? null) : null;
    const childExec = ctx.snapshots
      ? ctx.snapshots.resolveExecutionDir(childSnap, topic.workspacePath)
      : { executionRootDir: topic.workspacePath };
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
function createLocalKeyedMutex() {
  const chains = new Map<string, Promise<void>>();
  return {
    async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = chains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = prev.then(() => gate);
      chains.set(key, next);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (chains.get(key) === next) chains.delete(key);
      }
    },
  };
}

function validateChildCapabilitiesLocal(input: {
  parentDepth: number;
  childDepth: number;
  parentPacks: readonly CapabilityPackId[];
  requestedPacks?: readonly CapabilityPackId[] | null;
}): ChildCapabilityValidationResult {
  const { parentDepth, childDepth, parentPacks, requestedPacks } = input;
  const validParent =
    Number.isInteger(parentDepth) && parentDepth >= 0 && parentDepth <= MAX_CALLER_DEPTH;
  const validChild =
    Number.isInteger(childDepth) && childDepth >= 0 && childDepth <= MAX_CALLER_DEPTH;
  if (!validParent || !validChild || childDepth <= parentDepth) {
    return {
      ok: false,
      code: "depth_limit_exceeded",
      reason: `Invalid child depth transition: parentDepth=${parentDepth}, childDepth=${childDepth} (max ${MAX_CALLER_DEPTH}).`,
    };
  }
  const parentSet = new Set(parentPacks);
  if (requestedPacks === undefined || requestedPacks === null) {
    return { ok: true, allowedPacks: [...parentSet] };
  }
  const escalated: CapabilityPackId[] = [];
  const allowed: CapabilityPackId[] = [];
  const seen = new Set<CapabilityPackId>();
  for (const pack of requestedPacks) {
    if (seen.has(pack)) continue;
    seen.add(pack);
    if (parentSet.has(pack)) allowed.push(pack);
    else escalated.push(pack);
  }
  if (escalated.length > 0) {
    return {
      ok: false,
      code: "capability_pack_escalation",
      reason: `Requested capability packs exceed parent scope: ${escalated.sort().join(", ")}.`,
    };
  }
  return { ok: true, allowedPacks: allowed };
}

const parentSettlementMutex = createLocalKeyedMutex();

export interface SpawnSubagentOpInput {
  readonly parentThreadId: string;
  readonly input: SpawnSubagentInput;
  readonly fence?: EpochFenceToken | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onExecStart?: (() => void) | undefined;
  readonly onExecEnd?: (() => void) | undefined;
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
      ? (ctx.snapshots?.getById(parent.activeSnapshotId) ?? null)
      : null;
    const parentWorkflow =
      parent.workflowRunId ??
      parentSnap?.workflowRunId ??
      ctx.workflows?.findByWorkerThreadId(parent.id)?.id ??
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
  const capCheck = validateChildCapabilitiesLocal({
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

  if (
    !topic.workspacePath ||
    (!ctx.snapshots && mode !== "subworker" && !parent.activeSnapshotId)
  ) {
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

  if (!ctx.workspace) {
    return {
      ok: false,
      result: failSpawn("snapshot_fork_failed", "Workspace engine not mounted."),
    };
  }
  const forked = ctx.workspace.forkSnapshot(ctx, {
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
): Promise<SpawnSubagentResult> | SpawnSubagentResult {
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
    return awaitSpawnedSubagentCompletion(ctx, {
      parent: checked.parent,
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
    ctx.runGuarded("subagent_turn", () =>
      ctx.spawnDelegatedTurn(provisioned.childThreadId, promptText, "system"),
    ),
  );
  return baseResult;
}

function deliverNoticeToParent(
  ctx: DeskRuntimeContext,
  parentThreadId: string,
  dedupKey: string,
  update: DeskQueuedUpdate,
): void {
  enqueueParentNotice(ctx, dedupKey, {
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
  if (!ctx.workspace) return { ok: false, reason: "Workspace engine unavailable." };
  const evalRes = await ctx.workspace.evaluateAndRunVerifyGate({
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
    ctx.snapshots?.markStatus(evalRes.snapshot.id, "verified", {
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
  ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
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
    ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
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
    ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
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

  if (!ctx.workspace) {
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
    const merged = ctx.workspace.mergeChildSnapshot(ctx, { childSnapshotId: childSnap.id });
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

  const promoted = ctx.workspace.promoteSnapshot(ctx, {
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
      if (parentSnapId) parentSnap = ctx.snapshots?.getById(parentSnapId) ?? null;
    }
    const topicTitle = ctx.store.getTopic(child.topicId)?.title ?? child.topicId;
    const childSnap = child.activeSnapshotId
      ? (ctx.snapshots?.getById(child.activeSnapshotId) ?? null)
      : (ctx.snapshots
          ?.listByTopic(child.topicId, { limit: 100 })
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
  if (!ctx.workspace) {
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
  const refreshed = ctx.workspace.refreshSnapshotState(ctx, childSnap.id);
  if (!refreshed.ok) {
    ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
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
      ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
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
    if (childSnap) ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
    return true;
  }
  const isSubworker = childSnap?.sandboxMode === "cow_isolated";
  const receipt = child.lastReceipt;
  const turnFailed = settledStatus !== "completed" || receipt?.status !== "done";
  const dedupKey = `subagent:${child.id}:${latestRunId ?? "settled"}`;

  await parentSettlementMutex.withLock(parentThreadId, async () => {
    const { report, verifiedFiles } = propagateAndExtractChildReport({
      ctx,
      child,
      parentThreadId,
      parentSnap,
      turnFailed,
    });
    if (!isSubworker || !childSnap || turnFailed) {
      if (childSnap) ctx.workspace?.dropSnapshotSubtree(ctx, childSnap.id);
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
      if (notice) deliverNoticeToParent(ctx, parentThreadId, dedupKey, notice);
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
    deliverNoticeToParent(ctx, parentThreadId, dedupKey, notice);
  });
  return true;
}
