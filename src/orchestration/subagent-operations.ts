import { randomUUID } from "node:crypto";
import {
  type CapabilityPackId,
  type DeskQueuedUpdate,
  type EpochFenceToken,
  type SnapshotRecord,
  type SpawnSubagentInput,
  type SpawnSubagentResult,
  type Topic,
  TREE_HASH_EXEC_TOOL_SET,
  type WorkerSession,
  type WorkflowVerifyGatePredicate,
} from "../contracts/index.js";
import { canonicalizeExecArgv, parseShellFreeArgv } from "../governance/exec-argv.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import type { DeskStore } from "../state/desk-store.js";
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

export const MAX_ACTIVE_SUBAGENTS_PER_PARENT = 4;
const AUTH_FORK_ERROR_CODES = new Set(["depth_limit_exceeded", "capability_pack_escalation"]);

interface SubagentRuntimeState {
  readonly verifyCommands: Map<string, string>;
  readonly pendingParentNotices: Map<string, DeskQueuedUpdate[]>;
  readonly wakingParents: Set<string>;
  readonly parentLocks: Map<string, Promise<void>>;
  readonly settledRunIds: Set<string>;
}

const runtimeStates = new WeakMap<DeskRuntimeContext, SubagentRuntimeState>();

function getSubagentState(ctx: DeskRuntimeContext): SubagentRuntimeState {
  let state = runtimeStates.get(ctx);
  if (!state) {
    state = {
      verifyCommands: new Map(),
      pendingParentNotices: new Map(),
      wakingParents: new Set(),
      parentLocks: new Map(),
      settledRunIds: new Set(),
    };
    runtimeStates.set(ctx, state);
  }
  return state;
}

async function withParentLock<T>(
  ctx: DeskRuntimeContext,
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const state = getSubagentState(ctx);
  const prev = state.parentLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  state.parentLocks.set(lockKey, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (state.parentLocks.get(lockKey) === next) state.parentLocks.delete(lockKey);
  }
}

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

function validateVerifyCommandInput(
  mode: SpawnSubagentInput["mode"],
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
  for (const w of store.listWorkerSessions(topicId)) {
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
  | { ok: true; parent: WorkerSession; topic: Topic; allowedPacks: readonly CapabilityPackId[] }
  | { ok: false; result: SpawnSubagentResult } {
  const loaded = ctx.store.transaction(() => {
    const parent = ctx.store.getWorkerSession(parentThreadId);
    if (!parent) return null;
    const topic = ctx.store.getTopic(parent.topicId);
    if (!topic) return null;
    return {
      parent,
      topic,
      activeCount: countActiveChildrenInTx(ctx.store, topic.id, parent.id),
    };
  }, "BEGIN");

  if (!loaded) {
    return { ok: false, result: failSpawn("parent_not_found", "Parent Co-Worker not found.") };
  }
  const { parent, topic, activeCount } = loaded;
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
  const cmdErr = validateVerifyCommandInput(input.mode, input.verifyCommand);
  if (cmdErr) return { ok: false, result: cmdErr };
  return { ok: true, parent, topic, allowedPacks: capCheck.allowedPacks };
}

function incrementParentWorkflowSubagentCountInTx(store: DeskStore, parentThreadId: string): void {
  const run = store.workflows.findByWorkerThreadId(parentThreadId);
  if (run?.status !== "running") return;
  const match = Object.entries(run.nodeStates).find(
    ([, ns]) => ns.workerSessionId === parentThreadId && ns.status === "running",
  );
  if (!match) return;
  const [key, ns] = match;
  store.workflows.saveTransition({
    runId: run.id,
    nodeStates: {
      ...run.nodeStates,
      [key]: { ...ns, subagentCount: ns.subagentCount + 1 },
    },
  });
}

function provisionSubagentSession(params: {
  ctx: DeskRuntimeContext;
  parent: WorkerSession;
  topic: Topic;
  input: SpawnSubagentInput;
  allowedPacks: readonly CapabilityPackId[];
}):
  | { ok: true; childThreadId: string; snapshotId: string | null }
  | { ok: false; result: SpawnSubagentResult } {
  const { ctx, parent, topic, input, allowedPacks } = params;
  const childName = input.brief.trim().slice(0, 48);

  if (!topic.workspacePath) {
    if (input.mode === "subworker") {
      return {
        ok: false,
        result: failSpawn("snapshot_fork_failed", "Workspace not bound for isolated subworker."),
      };
    }
    const childThreadId = ctx.store.transaction(() => {
      const worker = ctx.store.createWorkerSession({
        topicId: topic.id,
        name: childName,
        parentThreadId: parent.id,
        workerState: "running",
        depth: parent.depth + 1,
        activeSnapshotId: null,
        allowedPacks,
      });
      ctx.store.tasks.ensure({
        taskId: worker.id,
        stage: topic.stages[0] ?? null,
        originSessionId: parent.id,
        originMessageId: null,
        originText: childName,
      });
      incrementParentWorkflowSubagentCountInTx(ctx.store, parent.id);
      return worker.id;
    });
    return { ok: true, childThreadId, snapshotId: null };
  }

  const forked = forkSnapshotOp(ctx, {
    topicId: topic.id,
    parentSnapshotId: parent.activeSnapshotId,
    branchKey: `${input.mode}-${randomUUID().slice(0, 6)}`,
    sandboxMode: input.mode === "subworker" ? "cow_isolated" : "readonly_shared",
    workflowRunId: null,
    createWorker: {
      name: childName,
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
    incrementParentWorkflowSubagentCountInTx(ctx.store, parent.id);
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
  });
  if (!provisioned.ok) return provisioned.result;

  const state = getSubagentState(ctx);
  if (params.input.mode === "subworker" && params.input.verifyCommand) {
    state.verifyCommands.set(provisioned.childThreadId, params.input.verifyCommand);
  }
  ctx.emitUpdate("worker_updated", {
    topicId: checked.topic.id,
    threadId: provisioned.childThreadId,
    workerSessionId: provisioned.childThreadId,
  });
  const promptText = params.input.prompt;
  setImmediate(() =>
    ctx.runGuarded("subagent_turn", () =>
      ctx.spawnDelegatedTurn(provisioned.childThreadId, promptText, "system"),
    ),
  );
  return {
    accepted: true,
    mode: params.input.mode,
    subagentSessionId: provisioned.childThreadId,
    snapshotId: provisioned.snapshotId,
    allowedPacks: checked.allowedPacks,
  };
}

function canWakeParentInTx(store: DeskStore, parentThreadId: string): WorkerSession | null {
  const parent = store.getWorkerSession(parentThreadId);
  const blocked =
    !parent ||
    parent.workerState === "paused" ||
    Boolean(store.getActiveRunId(parentThreadId)) ||
    store.mailbox.listWorkerAskRelays(parentThreadId, true).length > 0;
  return blocked ? null : parent;
}

function scheduleParentWake(ctx: DeskRuntimeContext, parentThreadId: string): void {
  const state = getSubagentState(ctx);
  if (ctx.isClosed() || state.wakingParents.has(parentThreadId)) return;
  if (!state.pendingParentNotices.get(parentThreadId)?.length) return;

  state.wakingParents.add(parentThreadId);
  setImmediate(() =>
    ctx.runGuarded("subagent_parent_wake", async () => {
      const batch = state.pendingParentNotices.get(parentThreadId);
      state.pendingParentNotices.delete(parentThreadId);
      if (!batch?.length) {
        state.wakingParents.delete(parentThreadId);
        return;
      }
      const activated = ctx.store.transaction(() => {
        const parent = canWakeParentInTx(ctx.store, parentThreadId);
        if (!parent) return null;
        ctx.store.updateWorkerState(parentThreadId, "running");
        ctx.store.tasks.touchHeartbeat(parentThreadId);
        return parent;
      });
      if (!activated) {
        state.pendingParentNotices.set(parentThreadId, [
          ...batch,
          ...(state.pendingParentNotices.get(parentThreadId) ?? []),
        ]);
        state.wakingParents.delete(parentThreadId);
        return;
      }
      ctx.emitUpdate("worker_updated", {
        topicId: activated.topicId,
        threadId: parentThreadId,
        workerSessionId: parentThreadId,
      });
      const turnPromise = ctx.spawnDelegatedTurn(
        parentThreadId,
        ctx.driver.formatDeskUpdates(batch),
        "system",
      );
      state.wakingParents.delete(parentThreadId);
      await turnPromise;
    }),
  );
}

function deliverNoticeToParent(
  ctx: DeskRuntimeContext,
  parentThreadId: string,
  update: DeskQueuedUpdate,
): void {
  const state = getSubagentState(ctx);
  const list = state.pendingParentNotices.get(parentThreadId);
  if (list) list.push(update);
  else state.pendingParentNotices.set(parentThreadId, [update]);
  scheduleParentWake(ctx, parentThreadId);
}

async function executeSubworkerVerifyScript(params: {
  ctx: DeskRuntimeContext;
  workspacePath: string;
  execRoot: string;
  threadId: string;
  runId: string | null;
  command: string;
  args: readonly string[];
}): Promise<{ receiptId: string | null; failureReason?: string }> {
  const { ctx, workspacePath, execRoot, threadId, runId, command, args } = params;
  const execToolName = [...TREE_HASH_EXEC_TOOL_SET][0];
  if (!ctx.workspaceHooks || !execToolName) {
    return { receiptId: null, failureReason: "Workspace execution hooks unavailable." };
  }
  const rawRes = (await ctx.workspaceHooks.runProjectScript(execRoot, {
    command,
    args: [...args],
  })) as {
    ok?: boolean;
    exitCode?: number | null;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
    postExecTreeSha256?: string;
  };
  const passed = Boolean(rawRes.ok) && rawRes.exitCode === 0;
  let receiptId: string | null = null;
  if (runId) {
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
            toolCallId: `subv_${randomUUID().slice(0, 8)}`,
            toolName: execToolName,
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
  if (passed) return { receiptId };
  const tail = [rawRes.stderr, rawRes.stdout].filter(Boolean).join("\n").trim().slice(-600);
  return { receiptId, failureReason: `exitCode=${String(rawRes.exitCode)}: ${tail}` };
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
  let snap = params.childSnap;
  const readReceipts = () =>
    ctx.store.transaction(() => ctx.store.workflows.listExecReceiptsForThread(child.id), "BEGIN");

  let evalRes = WorkflowKernel.evaluateVerifyGate({
    gate,
    currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
    receiptsInTurn: readReceipts(),
    existingFiles: snap.headManifest,
    workerReceipt: child.lastReceipt,
  });
  if (evalRes.status === "needs_host_rerun") {
    const execRoot =
      resolveSnapshotExecutionDir(ctx.store, snap, workspacePath).executionRootDir ?? workspacePath;
    const rerun = await executeSubworkerVerifyScript({
      ctx,
      workspacePath,
      execRoot,
      threadId: child.id,
      runId: latestRunId,
      command: evalRes.command,
      args: evalRes.args,
    });
    if (rerun.receiptId) receiptIds.push(rerun.receiptId);
    const post = refreshSnapshotStateOp(ctx, snap.id);
    if (post.ok) snap = post.snapshot;
    evalRes = WorkflowKernel.evaluateVerifyGate({
      gate,
      currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
      receiptsInTurn: readReceipts(),
      existingFiles: snap.headManifest,
      workerReceipt: child.lastReceipt,
      hostRerunAttempted: true,
      hostRerunReceiptId: rerun.receiptId,
      ...(rerun.failureReason ? { hostRerunFailureReason: rerun.failureReason } : {}),
    });
  }

  if (evalRes.status !== "passed") {
    const reason = evalRes.status === "failed" ? evalRes.reason : "Subworker verifyCommand failed.";
    return { ok: false, reason };
  }
  if (evalRes.receiptId) receiptIds.push(evalRes.receiptId);
  ctx.store.transaction(() => {
    ctx.store.snapshots.markStatus(snap.id, "verified", {
      verifyReceiptId: evalRes.receiptId,
      verifySummary: evalRes.summary,
    });
  });
  return { ok: true, summary: evalRes.summary, snapshot: snap };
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

function mergeOrPromoteSubworker(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  parentSnap: SnapshotRecord | null;
  topicTitle: string;
  parentThreadId: string;
  receiptIds: readonly string[];
  verifySummary: string | null;
}): DeskQueuedUpdate {
  const { ctx, child, childSnap, parentSnap, topicTitle, parentThreadId, receiptIds } = params;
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

function buildSubworkerMergeFailureNotice(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  topicTitle: string;
  parentThreadId: string;
  receiptIds: readonly string[];
  failure: { readonly code: string; readonly conflictPaths?: readonly string[] };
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

function loadSubagentSettlementContext(ctx: DeskRuntimeContext, childThreadId: string) {
  return ctx.store.transaction(() => {
    ctx.store.resolveOpenAttentionForWorker(childThreadId, "STALLED_OR_ERROR", "dismissed");
    ctx.store.resolveOpenAttentionForWorker(childThreadId, "READY_FOR_REVIEW", "dismissed");
    ctx.store.resolveOpenAttentionForWorker(childThreadId, "NEED_DECISION", "dismissed");
    ctx.store.tasks.setUndeliveredCompletion(childThreadId, false);
    const child = ctx.store.getWorkerSession(childThreadId);
    if (!child) return null;
    ctx.store.mailbox.deleteParentNotice("secretary", `worker:${child.id}`);
    let parentSnap: SnapshotRecord | null = null;
    if (child.parentThreadId) {
      ctx.store.mailbox.deleteParentNotice(child.parentThreadId, `worker:${child.id}`);
      const parentSnapId = ctx.store.getWorkerSession(child.parentThreadId)?.activeSnapshotId;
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
    return { child, topicTitle, childSnap, parentSnap, latestRunId, receiptIds };
  });
}

async function settleSubworkerBranch(params: {
  ctx: DeskRuntimeContext;
  child: WorkerSession;
  childSnap: SnapshotRecord;
  parentSnap: SnapshotRecord | null;
  topicTitle: string;
  parentThreadId: string;
  latestRunId: string | null;
  verifyCommand: string | undefined;
  receiptIds: string[];
}): Promise<DeskQueuedUpdate> {
  const { ctx, child, childSnap, parentSnap, topicTitle, parentThreadId, receiptIds } = params;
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

  const state = getSubagentState(ctx);
  if (worker.depth < 2) {
    if (state.pendingParentNotices.has(worker.id)) {
      scheduleParentWake(ctx, worker.id);
      return true;
    }
    return ctx.store.transaction(
      () => countActiveChildrenInTx(ctx.store, worker.topicId, worker.id) > 0,
      "BEGIN",
    );
  }

  const loaded = loadSubagentSettlementContext(ctx, threadId);
  if (!loaded) return true;
  const { child, topicTitle, childSnap, parentSnap, latestRunId, receiptIds } = loaded;
  if (latestRunId) {
    if (state.settledRunIds.has(latestRunId)) return true;
    state.settledRunIds.add(latestRunId);
  }

  const verifyCommand = state.verifyCommands.get(child.id);
  state.verifyCommands.delete(child.id);

  const parentThreadId = child.parentThreadId;
  if (!parentThreadId) {
    if (childSnap) dropSnapshotSubtreeOp(ctx, childSnap.id);
    return true;
  }
  const isSubworker = childSnap?.sandboxMode === "cow_isolated";
  const receipt = child.lastReceipt;
  const turnFailed = settledStatus !== "completed" || receipt?.status !== "done";

  await withParentLock(ctx, parentThreadId, async () => {
    if (!isSubworker || !childSnap || turnFailed) {
      if (childSnap) dropSnapshotSubtreeOp(ctx, childSnap.id);
      deliverNoticeToParent(
        ctx,
        parentThreadId,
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
      parentSnap,
      topicTitle,
      parentThreadId,
      latestRunId,
      verifyCommand,
      receiptIds,
    });
    deliverNoticeToParent(ctx, parentThreadId, notice);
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
  const allWorkers = store.listWorkerSessions(input.topicId);
  const seedSet = new Set(input.rewoundThreadIds);
  const pausedThreadIds = collectDescendantThreadIds(
    allWorkers,
    seedSet,
    input.checkpointCreatedAt,
  );
  const descendantSet = new Set(pausedThreadIds);

  for (const tid of pausedThreadIds) {
    store.resetWorkerExecutionInTx(tid, {
      failRunningReason: "interrupted",
      resetAutoRetry: true,
      nextWorkerState: "paused",
    });
    store.updateWorkerSnapshotBinding(tid, { activeSnapshotId: null });
    store.resolveOpenAttentionForWorker(tid, "STALLED_OR_ERROR", "dismissed");
    store.resolveOpenAttentionForWorker(tid, "READY_FOR_REVIEW", "dismissed");
    store.resolveOpenAttentionForWorker(tid, "NEED_DECISION", "dismissed");
    store.tasks.setUndeliveredCompletion(tid, false);
  }

  const allSnapshots = store.snapshots.listByTopic(input.topicId, { limit: 200 });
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
