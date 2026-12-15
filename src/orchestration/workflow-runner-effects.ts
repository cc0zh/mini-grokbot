import {
  type CapabilityPackId,
  escapeXmlAttr,
  type SnapshotRecord,
  type WorkflowEffect,
  type WorkflowJoinBranchResult,
  type WorkflowJoinNode,
  type WorkflowNodeRuntimeState,
  type WorkflowRunRecord,
  type WorkflowTaskNode,
  type WorkflowVerifyGateNode,
  type WorkspaceManifest,
} from "../contracts/index.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import type {
  ResolvedWorkflowTaskPredecessor,
  WorkflowPredecessorHandoffItem,
} from "../governance/workflow-predecessors.js";
import type { DeskStore } from "../state/desk-store.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import { scanWorkspaceManifest } from "../state/workspace-fs.js";
import { type DeskRuntimeContext, parsePositiveIntEnv } from "./desk-types.js";
import {
  forkSnapshotOp,
  refreshSnapshotStateOp,
  resolveSnapshotExecutionDir,
} from "./snapshot-operations.js";
import { formatInheritedFileReadsBlock, INHERITED_READS_MAX_CHARS } from "./subagent-operations.js";
import { createKeyedAsyncMutex, evaluateAndRunVerifyGate } from "./verify-gate-runner.js";
import {
  applyAutoPromoteEffect,
  applyJoinDecision,
  collectRunSnapshotIds,
  collectRunWorkerIds,
  createWorkflowAttention,
  deliverWorkflowBoundaryNotice,
  dropRunSnapshots,
  finalizeRunStatusEffect,
  resolveWorkflowAttentionInTx,
} from "./workflow-settlement-effects.js";

export {
  collectRunSnapshotIds,
  collectRunWorkerIds,
  deliverWorkflowBoundaryNotice,
  dropRunSnapshots,
  resolveWorkflowAttentionInTx,
};

const DEFAULT_MAX_CONCURRENT_WORKFLOW_TURNS = 4;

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

interface RunnerControlHandles {
  readonly semaphore: BoundedTurnSemaphore;
  readonly runMutex: ReturnType<typeof createKeyedAsyncMutex>;
  readonly runControllers: Map<string, AbortController>;
}

const runnerHandles = new WeakMap<DeskRuntimeContext, RunnerControlHandles>();

function getRunnerHandles(ctx: DeskRuntimeContext): RunnerControlHandles {
  let handles = runnerHandles.get(ctx);
  if (!handles) {
    const cap =
      parsePositiveIntEnv(ctx.env.DESK_MAX_CONCURRENT_WORKFLOW_TURNS) ??
      DEFAULT_MAX_CONCURRENT_WORKFLOW_TURNS;
    handles = {
      semaphore: new BoundedTurnSemaphore(cap),
      runMutex: createKeyedAsyncMutex(),
      runControllers: new Map(),
    };
    runnerHandles.set(ctx, handles);
  }
  return handles;
}

export function ensureWorkflowRunSignal(ctx: DeskRuntimeContext, runId: string): AbortSignal {
  const { runControllers } = getRunnerHandles(ctx);
  let ac = runControllers.get(runId);
  if (!ac || ac.signal.aborted) {
    ac = new AbortController();
    runControllers.set(runId, ac);
  }
  return ac.signal;
}

export function abortWorkflowRunController(ctx: DeskRuntimeContext, runId: string): void {
  const { runControllers } = getRunnerHandles(ctx);
  const ac = runControllers.get(runId);
  if (ac) {
    runControllers.delete(runId);
    if (!ac.signal.aborted) ac.abort(new Error("workflow_cancelled"));
  }
}

export function releaseWorkflowRunController(ctx: DeskRuntimeContext, runId: string): void {
  getRunnerHandles(ctx).runControllers.delete(runId);
}

export function withRunLock<T>(
  ctx: DeskRuntimeContext,
  runId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return getRunnerHandles(ctx).runMutex.withLock(runId, fn);
}

function enqueueWorkflowWorkerTurn(
  ctx: DeskRuntimeContext,
  runId: string,
  workerId: string,
  prompt: string,
): void {
  const { semaphore, runControllers } = getRunnerHandles(ctx);
  setImmediate(() =>
    ctx.runGuarded("workflow_worker_turn", async () => {
      if (runControllers.get(runId)?.signal.aborted) return;
      await semaphore.acquire();
      try {
        if (runControllers.get(runId)?.signal.aborted) return;
        await ctx.spawnDelegatedTurn(workerId, prompt, "system");
      } finally {
        semaphore.release();
      }
    }),
  );
}

function ensureTaskSnapshot(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  node: WorkflowTaskNode,
  branchKey: string,
  incomingSnapshotId: string | null,
): string | null {
  const baseSnapId = incomingSnapshotId;
  if (!baseSnapId) return null;
  const existing = ctx.store.transaction(() => ctx.store.snapshots.getById(baseSnapId), "BEGIN");
  if (!existing || existing.status === "dropped") return null;
  const needsCowFork =
    node.sandboxMode !== "readonly_shared" && existing.sandboxMode !== "cow_isolated";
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
  if (!node) {
    finalizeRunStatusEffect(ctx, run, "failed", releaseWorkflowRunController, {
      reason: "missing_task_node",
    });
    return;
  }
  const snapshotId = ensureTaskSnapshot(ctx, run, node, effect.branchKey, effect.snapshotId);
  if (!snapshotId) {
    finalizeRunStatusEffect(ctx, run, "failed", releaseWorkflowRunController, {
      reason: "missing_task_snapshot",
    });
    return;
  }

  const key = WorkflowKernel.makeNodeStateKey(node.nodeId, effect.branchKey);
  const prevNodeState = run.nodeStates[key];
  const slotThread = node.sessionSlot ? run.slotThreads[node.sessionSlot] : undefined;
  const reuseThreadId = slotThread || prevNodeState?.workerSessionId || null;
  const allowedPacks: readonly CapabilityPackId[] | null = node.capabilityPacks ?? null;
  const ts = new Date().toISOString();

  const workerId = ctx.store.transaction(() => {
    let targetId = reuseThreadId;
    if (targetId && ctx.store.getWorkerSession(targetId)) {
      ctx.store.updateWorkerState(targetId, "running");
      ctx.store.updateWorkerSnapshotBinding(targetId, {
        activeSnapshotId: snapshotId,
        allowedPacks,
        agentType: node.agentType,
        workflowNodeId: node.nodeId,
      });
    } else {
      const worker = ctx.store.createWorkerSession({
        topicId: run.topicId,
        sessionKind: "subagent",
        agentType: node.agentType,
        workflowRunId: run.id,
        workflowNodeId: node.nodeId,
        name: `${node.title}-${effect.branchKey}`.slice(0, 48),
        parentThreadId: run.originSessionId ?? "secretary",
        workerState: "running",
        depth: 1,
        activeSnapshotId: snapshotId,
        allowedPacks,
      });
      ctx.store.tasks.ensure({
        taskId: worker.id,
        stage: null,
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
        verifyStdout: "",
        verifyStderr: "",
        errorMessage: null,
        bounceCount: Number(prevNodeState?.bounceCount) || 0,
        subagentCount: Number(prevNodeState?.subagentCount) || 0,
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

  if (node.skills && node.skills.length > 0) {
    ctx.skillSessions?.assignSkills(workerId, node.skills);
  }

  const basePrompt = effect.promptOverride ?? node.promptTemplate;
  const promptWithFeedback = effect.promptFeedback
    ? `${basePrompt}\n\n[门禁/复核打回反馈，请修复以下实证问题后重试]\n${effect.promptFeedback.slice(0, 1200)}`
    : basePrompt;
  const fullPrompt = buildSeededWorkflowTaskPrompt({
    ctx,
    run,
    node,
    branchKey: effect.branchKey,
    snapshotId,
    workerId,
    basePrompt: promptWithFeedback,
  });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId, workerSessionId: workerId });
  enqueueWorkflowWorkerTurn(ctx, run.id, workerId, fullPrompt);
}

function collectActiveRunIdsForThread(store: DeskStore, threadId: string): string[] {
  const taskMeta = store.tasks.get(threadId);
  const activeMsgIds = new Set(
    store.sessions
      .listMessagesSinceHandoffBoundary(threadId)
      .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups))
      .map((m) => m.id),
  );
  const ids = store
    .listRuns(threadId, 200)
    .filter((r) => activeMsgIds.has(r.inputMessageId))
    .map((r) => r.id);
  const liveRunId = store.getActiveRunId(threadId);
  if (liveRunId) ids.push(liveRunId);
  return ids;
}

function isPredecessorAlreadyDelivered(
  existingUserMsgs: ReadonlyArray<{ readonly text: string; readonly createdAt: string }>,
  pred: ResolvedWorkflowTaskPredecessor,
): boolean {
  if (existingUserMsgs.length === 0) return false;
  const marker = `<upstream-node id="${escapeXmlAttr(pred.nodeId)}" branch="${escapeXmlAttr(pred.branchKey)}"`;
  return existingUserMsgs.some(
    (m) => m.text.includes(marker) && (!pred.endedAt || m.createdAt >= pred.endedAt),
  );
}

function resolvePredecessorFallbackSummary(
  store: DeskStore,
  run: WorkflowRunRecord,
  pred: ResolvedWorkflowTaskPredecessor,
): string {
  if (pred.workerSessionId) {
    const lastReply = store
      .listMessages(pred.workerSessionId)
      .filter((m) => m.author === "assistant")
      .at(-1)?.text;
    if (lastReply?.trim()) return lastReply.trim();
  }
  const verifySummary = run.nodeStates[pred.stateKey]?.verifySummary;
  return verifySummary?.trim() || "已完成上游工序。";
}

function buildPredecessorHandoffItem(
  store: DeskStore,
  run: WorkflowRunRecord,
  pred: ResolvedWorkflowTaskPredecessor,
  predSnap: SnapshotRecord | null,
): WorkflowPredecessorHandoffItem {
  const worker = pred.workerSessionId ? store.getWorkerSession(pred.workerSessionId) : null;
  const receipt = worker?.lastReceipt ?? null;
  const replayReceipts = pred.workerSessionId
    ? store.receipts.listReplayReceipts(pred.workerSessionId)
    : [];
  const receiptFiles = receipt?.changedFiles ?? [];
  const changedFiles =
    receiptFiles.length > 0 ? receiptFiles : (predSnap?.writeSet.map((w) => w.path) ?? []);
  return {
    nodeId: pred.nodeId,
    branchKey: pred.branchKey,
    title: pred.title,
    agentType: pred.agentType,
    summary: receipt?.summary || resolvePredecessorFallbackSummary(store, run, pred),
    changedFiles,
    verification: receipt?.verification ?? null,
    receiptAnchors: replayReceipts.slice(-8).map((r) => ({
      receiptId: r.receiptId,
      toolName: r.toolName,
      ...(r.argsSummary ? { argsSummary: r.argsSummary } : {}),
    })),
  };
}

function buildSeededWorkflowTaskPrompt(params: {
  ctx: DeskRuntimeContext;
  run: WorkflowRunRecord;
  node: WorkflowTaskNode;
  branchKey: string;
  snapshotId: string;
  workerId: string;
  basePrompt: string;
}): string {
  const { ctx, run, node, branchKey, snapshotId, workerId, basePrompt } = params;
  const resolved = WorkflowKernel.resolveCompletedTaskPredecessors({
    blueprint: run.blueprint,
    nodeStates: run.nodeStates,
    slotThreads: run.slotThreads,
    targetNodeId: node.nodeId,
    targetBranchKey: branchKey,
    targetThreadId: workerId,
  });
  if (resolved.length === 0) return basePrompt;

  const { handoffBlock, inheritedBlock } = ctx.store.transaction(() => {
    const existingUserMsgs = ctx.store.listMessages(workerId).filter((m) => m.author === "user");
    const activePreds = resolved.filter((p) => !isPredecessorAlreadyDelivered(existingUserMsgs, p));
    if (activePreds.length === 0) return { handoffBlock: "", inheritedBlock: "" };

    const snapById = new Map<string, SnapshotRecord | null>();
    const getSnap = (sid: string | null) => {
      if (!sid) return null;
      if (!snapById.has(sid)) snapById.set(sid, ctx.store.snapshots.getById(sid));
      return snapById.get(sid) ?? null;
    };

    const handoffItems = activePreds.map((pred) =>
      buildPredecessorHandoffItem(ctx.store, run, pred, getSnap(pred.snapshotId)),
    );
    const formattedHandoff = WorkflowKernel.formatUpstreamWorkflowHandoffBlock(handoffItems);

    const topic = ctx.store.getTopic(run.topicId);
    const effectivePacks = node.capabilityPacks ?? topic?.capabilityPackIds ?? [];
    if (!topic?.workspacePath || !effectivePacks.includes("project_fs")) {
      return { handoffBlock: formattedHandoff, inheritedBlock: "" };
    }

    const targetSnap = getSnap(snapshotId);
    const targetExec = resolveSnapshotExecutionDir(ctx.store, targetSnap, topic.workspacePath);
    const validRunIds = new Set<string>();
    const sourceManifestByThread = new Map<string, Readonly<WorkspaceManifest>>();
    const closestFirst = [...activePreds].sort((a, b) => a.distance - b.distance);
    const prioritizedThreadIds: string[] = [];

    for (const pred of closestFirst) {
      if (!pred.workerSessionId) continue;
      prioritizedThreadIds.push(pred.workerSessionId);
      for (const rid of collectActiveRunIdsForThread(ctx.store, pred.workerSessionId)) {
        validRunIds.add(rid);
      }
      const pSnap = getSnap(pred.snapshotId);
      if (pSnap && !sourceManifestByThread.has(pred.workerSessionId)) {
        sourceManifestByThread.set(pred.workerSessionId, pSnap.headManifest);
      }
    }

    const slices = ctx.store.receipts.collectInheritedReadSlices({
      threadIds: prioritizedThreadIds,
      validRunIds,
      workspacePath: topic.workspacePath,
      childExecutionRootDir: targetExec.executionRootDir,
      childHeadManifest: targetSnap?.headManifest ?? null,
      sourceManifestByThread,
      includeWrittenFiles: true,
      maxTotalChars: INHERITED_READS_MAX_CHARS,
    });
    return {
      handoffBlock: formattedHandoff,
      inheritedBlock: formatInheritedFileReadsBlock(slices, INHERITED_READS_MAX_CHARS),
    };
  }, "BEGIN");

  return [basePrompt, handoffBlock, inheritedBlock].filter(Boolean).join("\n\n");
}

function resolveBranchWorkerForVerify(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  branchKey: string,
  snap: SnapshotRecord,
): { threadId: string; runId: string | null; startedAt?: string } {
  const withWorker = Object.values(run.nodeStates)
    .filter((ns) => Boolean(ns.workerSessionId))
    .sort((a, b) => {
      const branchDiff = Number(b.branchKey === branchKey) - Number(a.branchKey === branchKey);
      return branchDiff !== 0 ? branchDiff : b.updatedAt.localeCompare(a.updatedAt);
    });
  return ctx.store.transaction(() => {
    ctx.store.ensureSecretarySession();
    for (const ns of withWorker) {
      const tid = ns.workerSessionId as string;
      const latestRun = ctx.store.getLatestRun(tid);
      if (latestRun) {
        return {
          threadId: tid,
          runId: latestRun.id,
          ...(ns.branchKey === branchKey && ns.startedAt ? { startedAt: ns.startedAt } : {}),
        };
      }
    }
    const fallback = snap.ownerThreadId || run.originSessionId || "secretary";
    return { threadId: fallback, runId: ctx.store.getLatestRun(fallback)?.id ?? null };
  }, "BEGIN");
}

async function runHostVerifyGateEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  effect: Extract<WorkflowEffect, { kind: "run_host_verify" }>,
  signal: AbortSignal,
): Promise<readonly WorkflowEffect[]> {
  const gateNode = run.blueprint.nodes.find(
    (n): n is WorkflowVerifyGateNode => n.kind === "verify_gate" && n.nodeId === effect.nodeId,
  );
  if (signal.aborted) return [];
  if (!gateNode || !effect.snapshotId)
    return [{ kind: "fail_run", reason: "missing_verify_input" }];

  const snapId = effect.snapshotId;
  const refreshed = refreshSnapshotStateOp(ctx, snapId);
  if (!refreshed.ok || refreshed.snapshot.status === "dropped")
    return [{ kind: "fail_run", reason: "missing_verify_snapshot" }];

  const workerInfo = resolveBranchWorkerForVerify(ctx, run, effect.branchKey, refreshed.snapshot);
  const workerReceipt = ctx.store.transaction(
    () => ctx.store.getWorkerSession(workerInfo.threadId)?.lastReceipt ?? null,
    "BEGIN",
  );

  const evalRes = await evaluateAndRunVerifyGate({
    ctx,
    gate: gateNode.gate,
    snapshot: refreshed.snapshot,
    workspacePath: refreshed.workspacePath,
    threadId: workerInfo.threadId,
    runId: workerInfo.runId,
    ...(workerInfo.startedAt ? { turnStartIso: workerInfo.startedAt } : {}),
    workerReceipt,
    signal,
    callIdPrefix: "vgate",
  });
  if (signal.aborted) return [];

  const latestRun = ctx.store.transaction(() => ctx.store.workflows.getById(run.id), "BEGIN");
  if (latestRun?.status !== "running") return [];

  const nowIso = new Date().toISOString();
  const outcome =
    evalRes.status === "passed"
      ? {
          kind: "verify_passed" as const,
          receiptId: evalRes.receiptId,
          summary: evalRes.summary,
          snapshotId: evalRes.snapshot.id,
          stdout: evalRes.stdout,
          stderr: evalRes.stderr,
        }
      : {
          kind: "verify_failed" as const,
          reason: evalRes.reason,
          receiptId: evalRes.receiptId,
          snapshotId: evalRes.snapshot.id,
          stdout: evalRes.stdout,
          stderr: evalRes.stderr,
        };

  const adv = WorkflowKernel.advanceAfterNode({
    blueprint: latestRun.blueprint,
    nodeStates: latestRun.nodeStates,
    edgeBounces: latestRun.edgeBounces,
    completedNodeId: gateNode.nodeId,
    branchKey: effect.branchKey,
    outcome,
    nowIso,
  });
  ctx.store.transaction(() => {
    if (outcome.kind === "verify_passed") {
      ctx.store.snapshots.markStatus(evalRes.snapshot.id, "verified", {
        verifyReceiptId: outcome.receiptId,
        verifySummary: outcome.summary,
      });
    }
    ctx.store.workflows.saveTransition({
      runId: latestRun.id,
      nodeStates: adv.nodeStates,
      edgeBounces: adv.edgeBounces,
      status: adv.nextRunStatus,
      updatedAt: nowIso,
    });
  });
  ctx.emitUpdate("workflow_updated", { topicId: latestRun.topicId });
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
    const targetStates = gateStates.length > 0 ? gateStates : bStates;
    const verified = targetStates.length > 0 && targetStates.every((ns) => ns.status === "passed");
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

function forkSnapshotsEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  effect: Extract<WorkflowEffect, { kind: "fork_snapshots" }>,
): WorkflowEffect[] {
  if (!effect.fromSnapshotId) return [{ kind: "fail_run", reason: "missing_fork_snapshot" }];
  const dispatched: WorkflowEffect[] = [];
  for (const br of effect.branches) {
    const targetNode = run.blueprint.nodes.find((n) => n.nodeId === br.targetNodeId);
    const scheduled = WorkflowKernel.scheduleNode(
      targetNode,
      "fork",
      br.branchKey,
      effect.fromSnapshotId,
      br.promptOverride,
    );
    if (scheduled.kind !== "dispatch_task_node" || targetNode?.kind !== "task")
      return [{ kind: "fail_run", reason: "invalid_fork_target" }];
    const mode = targetNode.sandboxMode ?? "cow_isolated";
    const forked = forkSnapshotOp(ctx, {
      topicId: run.topicId,
      parentSnapshotId: effect.fromSnapshotId,
      branchKey: br.branchKey,
      sandboxMode: mode,
      workflowRunId: run.id,
    });
    if (!forked.ok) return [{ kind: "fail_run", reason: forked.code }];
    dispatched.push({ ...scheduled, snapshotId: forked.snapshot.id });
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
  if (!joinNode) return [{ kind: "fail_run", reason: "missing_join_node" }];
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
  return applyJoinDecision(ctx, run, joinNode, decision, releaseWorkflowRunController);
}

type EffectExecTable = {
  [K in WorkflowEffect["kind"]]: (
    ctx: DeskRuntimeContext,
    run: WorkflowRunRecord,
    effect: Extract<WorkflowEffect, { kind: K }>,
    signal: AbortSignal,
    queue: WorkflowEffect[],
  ) => Promise<void> | void;
};

const EFFECT_EXEC_TABLE: EffectExecTable = {
  fork_snapshots: (ctx, run, effect, _s, queue) => {
    queue.push(...forkSnapshotsEffect(ctx, run, effect));
  },
  dispatch_task_node: (ctx, run, effect) => {
    dispatchTaskNodeEffect(ctx, run, effect);
  },
  run_host_verify: async (ctx, run, effect, signal, queue) => {
    queue.push(...(await runHostVerifyGateEffect(ctx, run, effect, signal)));
  },
  evaluate_join: (ctx, run, effect, _s, queue) => {
    queue.push(...evaluateJoinEffect(ctx, run, effect));
  },
  promote_snapshot: (ctx, run, effect, _s, queue) => {
    if (!applyAutoPromoteEffect(ctx, run, effect.snapshotId, releaseWorkflowRunController)) {
      queue.length = 0;
    }
  },
  create_attention: (ctx, run, effect) => {
    createWorkflowAttention(ctx, run, {
      type: effect.attentionType,
      summary: effect.summary,
      ...(effect.branchKeys ? { candidateBranchKeys: effect.branchKeys } : {}),
    });
  },
  silent_drop_run: (ctx, run) => {
    finalizeRunStatusEffect(ctx, run, "dropped", releaseWorkflowRunController);
  },
  fail_run: (ctx, run, effect) => {
    finalizeRunStatusEffect(ctx, run, "failed", releaseWorkflowRunController, {
      reason: effect.reason,
    });
  },
  complete_run: (ctx, run, effect) => {
    finalizeRunStatusEffect(ctx, run, "completed", releaseWorkflowRunController, {
      winningSnapshotId: effect.winningSnapshotId,
    });
  },
};

export async function processWorkflowEffects(
  ctx: DeskRuntimeContext,
  runId: string,
  initialEffects: readonly WorkflowEffect[],
): Promise<void> {
  const signal = ensureWorkflowRunSignal(ctx, runId);
  const queue: WorkflowEffect[] = [...initialEffects];
  while (queue.length > 0 && !ctx.isClosed()) {
    if (signal.aborted) return;
    const effect = queue.shift() as WorkflowEffect;
    const run = ctx.store.transaction(() => ctx.store.workflows.getById(runId), "BEGIN");
    if (!run || run.stoppedByUser || run.status === "cancelled") return;
    const handler = EFFECT_EXEC_TABLE[effect.kind] as (
      ctx: DeskRuntimeContext,
      run: WorkflowRunRecord,
      effect: WorkflowEffect,
      signal: AbortSignal,
      queue: WorkflowEffect[],
    ) => Promise<void> | void;
    await handler(ctx, run, effect, signal, queue);
  }
}
