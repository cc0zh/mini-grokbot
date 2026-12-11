import { randomUUID } from "node:crypto";
import {
  type CapabilityPackId,
  type SnapshotRecord,
  TREE_HASH_EXEC_TOOL_SET,
  type WorkflowEffect,
  type WorkflowEvaluateJoinResult,
  type WorkflowJoinBranchResult,
  type WorkflowJoinNode,
  type WorkflowNodeRuntimeState,
  type WorkflowRunRecord,
  type WorkflowTaskNode,
  type WorkflowVerifyGateNode,
} from "../contracts/index.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import type { DeskStore } from "../state/desk-store.js";
import { scanWorkspaceManifest } from "../state/workspace-fs.js";
import { type DeskRuntimeContext, parsePositiveIntEnv } from "./desk-types.js";
import {
  forkSnapshotOp,
  mergeSnapshotsOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  resolveSnapshotExecutionDir,
  teardownSandboxDirsSafe,
} from "./snapshot-operations.js";

const DEFAULT_MAX_CONCURRENT_WORKFLOW_TURNS = 4;
const EXEC_TOOL_NAME = [...TREE_HASH_EXEC_TOOL_SET][0] ?? "run_project_script";

class BoundedTurnSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}

interface RunnerRuntimeState {
  readonly semaphore: BoundedTurnSemaphore;
  readonly runChains: Map<string, Promise<void>>;
}

const runnerStates = new WeakMap<DeskRuntimeContext, RunnerRuntimeState>();

function getRunnerState(ctx: DeskRuntimeContext): RunnerRuntimeState {
  let state = runnerStates.get(ctx);
  if (!state) {
    const cap =
      parsePositiveIntEnv(ctx.env.DESK_MAX_CONCURRENT_WORKFLOW_TURNS) ??
      DEFAULT_MAX_CONCURRENT_WORKFLOW_TURNS;
    state = { semaphore: new BoundedTurnSemaphore(cap), runChains: new Map() };
    runnerStates.set(ctx, state);
  }
  return state;
}

export async function withRunLock<T>(
  ctx: DeskRuntimeContext,
  runId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const state = getRunnerState(ctx);
  const prev = state.runChains.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  state.runChains.set(runId, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (state.runChains.get(runId) === next) state.runChains.delete(runId);
  }
}

function enqueueWorkflowWorkerTurn(
  ctx: DeskRuntimeContext,
  workerId: string,
  prompt: string,
): void {
  const { semaphore } = getRunnerState(ctx);
  setImmediate(() =>
    ctx.runGuarded("workflow_worker_turn", async () => {
      await semaphore.acquire();
      try {
        await ctx.spawnDelegatedTurn(workerId, prompt, "system");
      } finally {
        semaphore.release();
      }
    }),
  );
}

export function collectRunSnapshotIds(store: DeskStore, run: WorkflowRunRecord): string[] {
  const ids = new Set<string>([run.rootSnapshotId]);
  for (const snap of store.snapshots.listByTopic(run.topicId, {
    workflowRunId: run.id,
    limit: 200,
  })) {
    ids.add(snap.id);
  }
  for (const ns of Object.values(run.nodeStates)) {
    if (ns.snapshotId) ids.add(ns.snapshotId);
  }
  return [...ids];
}

export function collectRunWorkerIds(run: WorkflowRunRecord): string[] {
  const ids = new Set<string>(Object.values(run.slotThreads));
  for (const ns of Object.values(run.nodeStates)) {
    if (ns.workerSessionId) ids.add(ns.workerSessionId);
  }
  return [...ids];
}

export function dropRunSnapshots(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  excludeIds: ReadonlySet<string> = new Set(),
): void {
  const ids = collectRunSnapshotIds(ctx.store, run).filter((id) => !excludeIds.has(id));
  const sandboxDirs: string[] = [];
  ctx.store.transaction(() => {
    for (const sid of ids) {
      const res = ctx.store.dropSnapshotSubtreeInTx(sid);
      sandboxDirs.push(...res.sandboxDirs);
    }
  });
  teardownSandboxDirsSafe(sandboxDirs);
}

export function resolveWorkflowAttentionInTx(
  store: DeskStore,
  topicId: string,
  runId: string,
  decision: "dismissed" | "resolved",
): number {
  let count = 0;
  for (const item of store.listAttentionItems({ status: "open", topicId })) {
    const payload = item.payload as { workflowRunId?: string };
    if (payload.workflowRunId === runId) {
      store.resolveAttentionItem(item.id, decision);
      count += 1;
    }
  }
  return count;
}

function createWorkflowAttention(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  input: {
    type: "READY_FOR_REVIEW" | "NEED_DECISION" | "STALLED_OR_ERROR";
    summary: string;
    joinNodeId?: string;
    candidateBranchKeys?: readonly string[];
  },
): void {
  const created = ctx.store.transaction(() => {
    const alreadyOpen = ctx.store
      .listAttentionItems({ status: "open", topicId: run.topicId })
      .some((item) => (item.payload as { workflowRunId?: string }).workflowRunId === run.id);
    if (alreadyOpen) return null;
    if (input.type === "STALLED_OR_ERROR") {
      return ctx.store.createAttentionItem({
        type: "STALLED_OR_ERROR",
        topicId: run.topicId,
        workerSessionId: null,
        payload: { status: "stalled", summary: input.summary, blocker: "workflow_failed" },
      });
    }
    const base = {
      summary: input.summary,
      workflowRunId: run.id,
      workflowTitle: run.title,
      ...(input.joinNodeId ? { joinNodeId: input.joinNodeId } : {}),
      ...(input.candidateBranchKeys
        ? {
            candidateBranchCount: input.candidateBranchKeys.length,
            options: [...input.candidateBranchKeys],
          }
        : {}),
    };
    return ctx.store.createAttentionItem({
      type: input.type,
      topicId: run.topicId,
      workerSessionId: null,
      payload: base,
    });
  });
  if (created) {
    ctx.emitUpdate("attention_updated", { topicId: run.topicId, attentionItemId: created.id });
  }
}

function ensureTaskSnapshot(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  node: WorkflowTaskNode,
  branchKey: string,
  incomingSnapshotId: string | null,
): string | null {
  const baseSnapId = incomingSnapshotId ?? run.rootSnapshotId;
  const existing = ctx.store.transaction(() => ctx.store.snapshots.getById(baseSnapId), "BEGIN");
  const needsCowFork =
    node.sandboxMode !== "readonly_shared" && existing?.sandboxMode !== "cow_isolated";
  if (!needsCowFork) return baseSnapId;
  const forked = forkSnapshotOp(ctx, {
    topicId: run.topicId,
    parentSnapshotId: baseSnapId,
    branchKey,
    sandboxMode: "cow_isolated",
    workflowRunId: run.id,
  });
  return forked.ok ? forked.snapshot.id : null;
}

function dispatchTaskNodeEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  effect: Extract<WorkflowEffect, { kind: "dispatch_task_node" }>,
): void {
  const node = run.blueprint.nodes.find(
    (n): n is WorkflowTaskNode => n.kind === "task" && n.nodeId === effect.nodeId,
  );
  if (!node) return;
  const snapshotId = ensureTaskSnapshot(ctx, run, node, effect.branchKey, effect.snapshotId);
  if (!snapshotId) return;

  const key = WorkflowKernel.makeNodeStateKey(node.nodeId, effect.branchKey);
  const prevNodeState = run.nodeStates[key];
  const reuseThreadId =
    (node.sessionSlot ? run.slotThreads[node.sessionSlot] : undefined) ??
    prevNodeState?.workerSessionId ??
    null;
  const allowedPacks: readonly CapabilityPackId[] | null = node.capabilityPacks ?? null;
  const ts = new Date().toISOString();

  const workerId = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(run.topicId);
    let targetId = reuseThreadId;
    if (targetId && ctx.store.getWorkerSession(targetId)) {
      ctx.store.updateWorkerState(targetId, "running");
      ctx.store.updateWorkerSnapshotBinding(targetId, {
        activeSnapshotId: snapshotId,
        allowedPacks,
      });
    } else {
      const worker = ctx.store.createWorkerSession({
        topicId: run.topicId,
        name: `${node.title}-${effect.branchKey}`.slice(0, 48),
        parentThreadId: run.originSessionId ?? "secretary",
        workerState: "running",
        depth: 1,
        activeSnapshotId: snapshotId,
        allowedPacks,
      });
      ctx.store.tasks.ensure({
        taskId: worker.id,
        stage: topic?.stages[0] ?? null,
        originSessionId: run.originSessionId ?? "secretary",
        originMessageId: run.originMessageId ?? null,
        originText: node.title,
      });
      targetId = worker.id;
    }
    const snap = ctx.store.snapshots.getById(snapshotId);
    if (snap && !snap.ownerThreadId) {
      ctx.store.snapshots.updateHeadAndSets(snapshotId, { ownerThreadId: targetId });
    }
    const nextNodeStates: Record<string, WorkflowNodeRuntimeState> = {
      ...run.nodeStates,
      [key]: {
        nodeId: node.nodeId,
        branchKey: effect.branchKey,
        status: "running",
        snapshotId,
        workerSessionId: targetId,
        verifyReceiptId: null,
        verifySummary: "",
        errorMessage: null,
        bounceCount: prevNodeState?.bounceCount ?? 0,
        subagentCount: prevNodeState?.subagentCount ?? 0,
        startedAt: ts,
        endedAt: null,
        updatedAt: ts,
      },
    };
    const nextSlots = node.sessionSlot
      ? { ...run.slotThreads, [node.sessionSlot]: targetId }
      : run.slotThreads;
    ctx.store.workflows.saveTransition({
      runId: run.id,
      nodeStates: nextNodeStates,
      slotThreads: nextSlots,
      status: "running",
      updatedAt: ts,
    });
    return targetId;
  });

  const basePrompt = effect.promptOverride ?? node.promptTemplate;
  const fullPrompt = effect.promptFeedback
    ? `${basePrompt}\n\n[门禁/复核打回反馈，请修复以下实证问题后重试]\n${effect.promptFeedback.slice(0, 1200)}`
    : basePrompt;
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId, workerSessionId: workerId });
  enqueueWorkflowWorkerTurn(ctx, workerId, fullPrompt);
}

function resolveBranchWorkerForVerify(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  branchKey: string,
  snap: SnapshotRecord,
): { threadId: string; runId: string | null; startedAt?: string } {
  const withWorker = Object.values(run.nodeStates)
    .filter((ns) => Boolean(ns.workerSessionId))
    .sort(
      (a, b) =>
        Number(b.branchKey === branchKey) - Number(a.branchKey === branchKey) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
  return ctx.store.transaction(() => {
    for (const ns of withWorker) {
      const tid = ns.workerSessionId as string;
      const latestRun = ctx.store.getLatestRun(tid);
      if (!latestRun) continue;
      const sameBranchStart = ns.branchKey === branchKey ? ns.startedAt : null;
      return {
        threadId: tid,
        runId: latestRun.id,
        ...(sameBranchStart ? { startedAt: sameBranchStart } : {}),
      };
    }
    const fallback = snap.ownerThreadId ?? run.originSessionId ?? "secretary";
    if (fallback === "secretary") ctx.store.ensureSecretarySession();
    return { threadId: fallback, runId: ctx.store.getLatestRun(fallback)?.id ?? null };
  }, "BEGIN");
}

async function executeHostVerifyScript(params: {
  ctx: DeskRuntimeContext;
  workspacePath: string;
  execRoot: string;
  threadId: string;
  runId: string | null;
  command: string;
  args: readonly string[];
  timeoutMs?: number;
}): Promise<{ receiptId: string | null; failureReason?: string }> {
  const { ctx, workspacePath, execRoot, threadId, runId, command, args, timeoutMs } = params;
  if (!ctx.workspaceHooks) {
    return { receiptId: null, failureReason: "Workspace execution hooks unavailable." };
  }
  const rawRes = (await ctx.workspaceHooks.runProjectScript(execRoot, {
    command,
    args: [...args],
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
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
            toolCallId: `vgate_${randomUUID().slice(0, 8)}`,
            toolName: EXEC_TOOL_NAME,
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
  return {
    receiptId,
    failureReason: `exitCode=${String(rawRes.exitCode ?? "null")}${tail ? `: ${tail}` : ""}`,
  };
}

async function runHostVerifyGateEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  effect: Extract<WorkflowEffect, { kind: "run_host_verify" }>,
): Promise<readonly WorkflowEffect[]> {
  const gateNode = run.blueprint.nodes.find(
    (n): n is WorkflowVerifyGateNode => n.kind === "verify_gate" && n.nodeId === effect.nodeId,
  );
  if (!gateNode) return [];

  const snapId = effect.snapshotId ?? run.rootSnapshotId;
  let refreshed = refreshSnapshotStateOp(ctx, snapId);
  if (!refreshed.ok) return [];

  const workerInfo = resolveBranchWorkerForVerify(ctx, run, effect.branchKey, refreshed.snapshot);
  const readReceipts = () =>
    ctx.store.transaction(
      () =>
        ctx.store.workflows.listExecReceiptsForThread(workerInfo.threadId, workerInfo.startedAt),
      "BEGIN",
    );
  const workerReceipt = ctx.store.transaction(
    () => ctx.store.getWorkerSession(workerInfo.threadId)?.lastReceipt ?? null,
    "BEGIN",
  );

  let evalRes = WorkflowKernel.evaluateVerifyGate({
    gate: gateNode.gate,
    currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(refreshed.snapshot.headManifest),
    receiptsInTurn: readReceipts(),
    existingFiles: refreshed.snapshot.headManifest,
    workerReceipt,
  });

  if (evalRes.status === "needs_host_rerun") {
    const execRoot =
      resolveSnapshotExecutionDir(ctx.store, refreshed.snapshot, refreshed.workspacePath)
        .executionRootDir ?? refreshed.workspacePath;
    const rerun = await executeHostVerifyScript({
      ctx,
      workspacePath: refreshed.workspacePath,
      execRoot,
      threadId: workerInfo.threadId,
      runId: workerInfo.runId,
      command: evalRes.command,
      args: evalRes.args,
      ...(evalRes.timeoutMs !== undefined ? { timeoutMs: evalRes.timeoutMs } : {}),
    });
    const postRefresh = refreshSnapshotStateOp(ctx, snapId);
    if (postRefresh.ok) refreshed = postRefresh;
    evalRes = WorkflowKernel.evaluateVerifyGate({
      gate: gateNode.gate,
      currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(refreshed.snapshot.headManifest),
      receiptsInTurn: readReceipts(),
      existingFiles: refreshed.snapshot.headManifest,
      workerReceipt,
      hostRerunAttempted: true,
      hostRerunReceiptId: rerun.receiptId,
      ...(rerun.failureReason ? { hostRerunFailureReason: rerun.failureReason } : {}),
    });
  }

  const nowIso = new Date().toISOString();
  const failedEval = evalRes.status === "failed" ? evalRes : null;
  const outcome =
    evalRes.status === "passed"
      ? {
          kind: "verify_passed" as const,
          receiptId: evalRes.receiptId,
          summary: evalRes.summary,
          snapshotId: refreshed.snapshot.id,
        }
      : {
          kind: "verify_failed" as const,
          reason: failedEval?.reason ?? "Host verification did not pass.",
          receiptId: failedEval?.receiptId ?? null,
          snapshotId: refreshed.snapshot.id,
        };

  const adv = WorkflowKernel.advanceAfterNode({
    blueprint: run.blueprint,
    nodeStates: run.nodeStates,
    edgeBounces: run.edgeBounces,
    completedNodeId: gateNode.nodeId,
    branchKey: effect.branchKey,
    outcome,
    nowIso,
  });
  ctx.store.transaction(() => {
    if (outcome.kind === "verify_passed") {
      ctx.store.snapshots.markStatus(refreshed.snapshot.id, "verified", {
        verifyReceiptId: outcome.receiptId,
        verifySummary: outcome.summary,
      });
    }
    ctx.store.workflows.saveTransition({
      runId: run.id,
      nodeStates: adv.nodeStates,
      edgeBounces: adv.edgeBounces,
      status: adv.nextRunStatus,
      updatedAt: nowIso,
    });
  });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  return adv.effects;
}

function collectJoinBranchResults(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
): {
  branches: WorkflowJoinBranchResult[];
  workspacePath: string | null;
  baseManifest: SnapshotRecord["baseManifest"];
} {
  const { rootSnap, topic, snaps } = ctx.store.transaction(
    () => ({
      rootSnap: ctx.store.snapshots.getById(run.rootSnapshotId),
      topic: ctx.store.getTopic(run.topicId),
      snaps: ctx.store.snapshots.listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 }),
    }),
    "BEGIN",
  );
  const latestByBranch = new Map<string, SnapshotRecord>();
  for (const snap of [...snaps].reverse()) {
    if (snap.id !== run.rootSnapshotId) latestByBranch.set(snap.branchKey, snap);
  }
  const verifyIds = new Set(
    run.blueprint.nodes.filter((n) => n.kind === "verify_gate").map((n) => n.nodeId),
  );
  const allStates = Object.values(run.nodeStates);
  const branches: WorkflowJoinBranchResult[] = [];
  for (const [branchKey, snap] of latestByBranch.entries()) {
    const ref = refreshSnapshotStateOp(ctx, snap.id);
    const activeSnap = ref.ok ? ref.snapshot : snap;
    const bStates = allStates.filter((ns) => ns.branchKey === branchKey);
    const gateStates = bStates.filter((ns) => verifyIds.has(ns.nodeId));
    const verified =
      gateStates.length > 0
        ? gateStates.every((ns) => ns.status === "passed")
        : bStates.length > 0 && bStates.every((ns) => ns.status === "passed");
    branches.push({
      branchKey,
      label: branchKey,
      snapshotId: activeSnap.id,
      verified,
      headManifest: activeSnap.headManifest,
      readSet: activeSnap.readSet,
      writeSet: activeSnap.writeSet,
    });
  }
  return {
    branches,
    workspacePath: topic?.workspacePath ?? null,
    baseManifest: rootSnap?.baseManifest ?? {},
  };
}

function makePatchedJoinStates(
  run: WorkflowRunRecord,
  joinNode: WorkflowJoinNode,
  status: WorkflowNodeRuntimeState["status"],
  nowIso: string,
): Record<string, WorkflowNodeRuntimeState> {
  const joinKey = WorkflowKernel.makeNodeStateKey(joinNode.nodeId, "main");
  return {
    ...run.nodeStates,
    [joinKey]: {
      nodeId: joinNode.nodeId,
      branchKey: "main",
      status,
      snapshotId: null,
      workerSessionId: null,
      verifyReceiptId: null,
      verifySummary: "",
      errorMessage: null,
      bounceCount: 0,
      subagentCount: 0,
      startedAt: run.nodeStates[joinKey]?.startedAt ?? nowIso,
      endedAt: status === "waiting_human" ? null : nowIso,
      updatedAt: nowIso,
    },
  };
}

function applyJoinDecision(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  joinNode: WorkflowJoinNode,
  decision: WorkflowEvaluateJoinResult,
): readonly WorkflowEffect[] {
  const nowIso = new Date().toISOString();
  if (decision.decision === "silent_drop") {
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        nodeStates: makePatchedJoinStates(run, joinNode, "dropped", nowIso),
        status: "dropped",
        updatedAt: nowIso,
      });
    });
    dropRunSnapshots(ctx, run);
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    return [];
  }
  if (decision.decision === "suspend_human_compare") {
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        nodeStates: makePatchedJoinStates(run, joinNode, "waiting_human", nowIso),
        status: "waiting_human",
        updatedAt: nowIso,
      });
    });
    createWorkflowAttention(ctx, run, {
      type: decision.attentionType,
      summary: decision.reason,
      joinNodeId: joinNode.nodeId,
      candidateBranchKeys: decision.candidateBranchKeys,
    });
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    return [];
  }
  if (decision.decision === "promote_directly") {
    const promo = mergeSnapshotsOp(ctx, {
      snapshotIds: decision.winningSnapshotIds,
      promoteToWorkspace: true,
      intentSummary: `工作流自动合流：${run.title}`,
    });
    if (!promo.ok || !promo.promoted) {
      return applyJoinDecision(ctx, run, joinNode, {
        decision: "suspend_human_compare",
        attentionType: "NEED_DECISION",
        candidateBranchKeys: [],
        reason: `自动晋升受阻，转人工裁决。`,
      });
    }
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        nodeStates: makePatchedJoinStates(run, joinNode, "passed", nowIso),
        status: "completed",
        mergedCheckpointId: promo.checkpoint.id,
        updatedAt: nowIso,
      });
    });
    dropRunSnapshots(ctx, run, new Set(decision.winningSnapshotIds));
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    return [];
  }
  const mat = mergeSnapshotsOp(ctx, {
    snapshotIds: decision.sourceSnapshotIds,
    promoteToWorkspace: false,
    mergedBranchKey: "merged",
  });
  if (!mat.ok || mat.promoted) {
    return applyJoinDecision(ctx, run, joinNode, {
      decision: "suspend_human_compare",
      attentionType: "NEED_DECISION",
      candidateBranchKeys: [],
      reason: "合并中间快照失败，转人工裁决。",
    });
  }
  const adv = WorkflowKernel.advanceAfterNode({
    blueprint: run.blueprint,
    nodeStates: run.nodeStates,
    edgeBounces: run.edgeBounces,
    completedNodeId: joinNode.nodeId,
    branchKey: "main",
    outcome: { kind: "join_settled", mergedSnapshotId: mat.snapshot.id },
    nowIso,
  });
  ctx.store.transaction(() => {
    ctx.store.workflows.saveTransition({
      runId: run.id,
      nodeStates: adv.nodeStates,
      edgeBounces: adv.edgeBounces,
      status: adv.nextRunStatus,
      updatedAt: nowIso,
    });
  });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  return adv.effects;
}

function forkSnapshotsEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  effect: Extract<WorkflowEffect, { kind: "fork_snapshots" }>,
): WorkflowEffect[] {
  const dispatched: WorkflowEffect[] = [];
  for (const br of effect.branches) {
    const targetNode = run.blueprint.nodes.find((n) => n.nodeId === br.targetNodeId);
    const mode =
      targetNode?.kind === "task" && targetNode.sandboxMode === "readonly_shared"
        ? "readonly_shared"
        : "cow_isolated";
    const forked = forkSnapshotOp(ctx, {
      topicId: run.topicId,
      parentSnapshotId: effect.fromSnapshotId ?? run.rootSnapshotId,
      branchKey: br.branchKey,
      sandboxMode: mode,
      workflowRunId: run.id,
    });
    if (forked.ok) {
      dispatched.push({
        kind: "dispatch_task_node",
        nodeId: br.targetNodeId,
        branchKey: br.branchKey,
        snapshotId: forked.snapshot.id,
        ...(br.promptOverride !== undefined ? { promptOverride: br.promptOverride } : {}),
      });
    }
  }
  return dispatched;
}

function evaluateJoinEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  effect: Extract<WorkflowEffect, { kind: "evaluate_join" }>,
): readonly WorkflowEffect[] {
  const joinNode = run.blueprint.nodes.find(
    (n): n is WorkflowJoinNode => n.kind === "join" && n.nodeId === effect.nodeId,
  );
  if (!joinNode) return [];
  const { branches, workspacePath, baseManifest } = collectJoinBranchResults(ctx, run);
  const liveManifest = workspacePath ? scanWorkspaceManifest(workspacePath) : {};
  const hasDownstreamEdge = run.blueprint.edges.some(
    (e) => e.kind !== "loop" && e.fromNodeId === joinNode.nodeId,
  );
  const decision = WorkflowKernel.evaluateJoin({
    joinNode,
    branchResults: branches,
    baseManifest,
    liveManifest,
    hasDownstreamEdge,
  });
  return applyJoinDecision(ctx, run, joinNode, decision);
}

function finalizeRunStatusEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  status: "dropped" | "failed" | "completed",
  winningSnapshotId?: string | null,
): void {
  ctx.store.transaction(() => {
    ctx.store.workflows.saveTransition({ runId: run.id, status });
  });
  dropRunSnapshots(ctx, run, new Set(winningSnapshotId ? [winningSnapshotId] : []));
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
}

export async function processWorkflowEffects(
  ctx: DeskRuntimeContext,
  runId: string,
  initialEffects: readonly WorkflowEffect[],
): Promise<void> {
  const queue: WorkflowEffect[] = [...initialEffects];
  while (queue.length > 0 && !ctx.isClosed()) {
    const effect = queue.shift() as WorkflowEffect;
    const run = ctx.store.transaction(() => ctx.store.workflows.getById(runId), "BEGIN");
    if (!run) return;
    switch (effect.kind) {
      case "fork_snapshots":
        queue.push(...forkSnapshotsEffect(ctx, run, effect));
        break;
      case "dispatch_task_node":
        dispatchTaskNodeEffect(ctx, run, effect);
        break;
      case "run_host_verify":
        queue.push(...(await runHostVerifyGateEffect(ctx, run, effect)));
        break;
      case "evaluate_join":
        queue.push(...evaluateJoinEffect(ctx, run, effect));
        break;
      case "promote_snapshot": {
        const promo = promoteSnapshotOp(ctx, {
          snapshotId: effect.snapshotId,
          intentSummary: `工作流晋升：${run.title}`,
        });
        if (promo.ok) {
          ctx.store.transaction(() => {
            ctx.store.workflows.saveTransition({
              runId: run.id,
              mergedCheckpointId: promo.checkpoint.id,
            });
          });
          dropRunSnapshots(ctx, run, new Set([effect.snapshotId]));
        }
        break;
      }
      case "create_attention":
        createWorkflowAttention(ctx, run, {
          type: effect.attentionType,
          summary: effect.summary,
          ...(effect.branchKeys ? { candidateBranchKeys: effect.branchKeys } : {}),
        });
        break;
      case "silent_drop_run":
        finalizeRunStatusEffect(ctx, run, "dropped");
        break;
      case "fail_run":
        finalizeRunStatusEffect(ctx, run, "failed");
        break;
      case "complete_run":
        finalizeRunStatusEffect(ctx, run, "completed", effect.winningSnapshotId);
        break;
    }
  }
}
