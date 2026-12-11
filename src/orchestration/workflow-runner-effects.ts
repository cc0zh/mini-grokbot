import type {
  CapabilityPackId,
  SnapshotRecord,
  WorkflowEffect,
  WorkflowEvaluateJoinResult,
  WorkflowJoinBranchResult,
  WorkflowJoinNode,
  WorkflowNodeRuntimeState,
  WorkflowRunRecord,
  WorkflowTaskNode,
  WorkflowVerifyGateNode,
} from "../contracts/index.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import type { DeskStore } from "../state/desk-store.js";
import { scanWorkspaceManifest } from "../state/workspace-fs.js";
import { type DeskRuntimeContext, parsePositiveIntEnv } from "./desk-types.js";
import {
  forkSnapshotOp,
  mergeSnapshotsOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  teardownSandboxDirsSafe,
} from "./snapshot-operations.js";
import { createKeyedAsyncMutex, evaluateAndRunVerifyGate } from "./verify-gate-runner.js";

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

export function collectRunSnapshotIds(store: DeskStore, run: WorkflowRunRecord): string[] {
  const ids = new Set<string>([run.rootSnapshotId]);
  for (const snap of store.snapshots.listByTopic(run.topicId, {
    workflowRunId: run.id,
    limit: 200,
  })) {
    ids.add(snap.id);
  }
  const stateSnaps = Object.values(run.nodeStates)
    .map((ns) => ns.snapshotId)
    .filter((s): s is string => Boolean(s));
  for (const sid of stateSnaps) ids.add(sid);
  return [...ids];
}

export function collectRunWorkerIds(run: WorkflowRunRecord): string[] {
  const stateWorkers = Object.values(run.nodeStates)
    .map((ns) => ns.workerSessionId)
    .filter((w): w is string => Boolean(w));
  return [...new Set([...Object.values(run.slotThreads), ...stateWorkers])];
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

const BOUNDARY_NOTICE_META = {
  waiting_human: { kind: "worker_waiting_user", label: "待人工裁决", defaultBlocker: null },
  completed: { kind: "worker_done", label: "已完成", defaultBlocker: null },
  failed: { kind: "worker_error", label: "异常熔断", defaultBlocker: "workflow_failed" },
} as const;

export function deliverWorkflowBoundaryNotice(
  ctx: DeskRuntimeContext,
  runId: string,
  boundary: keyof typeof BOUNDARY_NOTICE_META,
  summaryText: string,
  extra?: {
    readonly checkpointId?: string | null;
    readonly blocker?: string | null;
    readonly wakeSecretary?: boolean;
  },
): void {
  const loaded = ctx.store.transaction(() => {
    const latest = ctx.store.workflows.getById(runId);
    if (!latest || latest.stoppedByUser) return null;
    return {
      run: latest,
      topicTitle: ctx.store.getTopic(latest.topicId)?.title ?? latest.topicId,
    };
  }, "BEGIN");
  if (!loaded) return;
  const { run, topicTitle } = loaded;
  const meta = BOUNDARY_NOTICE_META[boundary];
  ctx.enqueueParentNotice(`workflow:${run.id}:${boundary}`, {
    kind: meta.kind,
    wakeSecretary: extra?.wakeSecretary ?? true,
    targetSessionId: run.originSessionId ?? "secretary",
    topicId: run.topicId,
    topicTitle,
    workerSessionId: null,
    workerName: `工作流·${run.title}`,
    summary: `[工作流「${run.title}」${meta.label}] ${summaryText}`.slice(0, 900),
    blocker: extra?.blocker ?? meta.defaultBlocker,
    checkpointId: extra?.checkpointId ?? run.mergedCheckpointId ?? null,
    retryBudget: 0,
    timestamp: new Date().toISOString(),
  });
}

function summarizeCompletedWorkflowReport(ctx: DeskRuntimeContext, run: WorkflowRunRecord): string {
  return ctx.store.transaction(() => {
    const latest = ctx.store.workflows.getById(run.id) ?? run;
    const passed = Object.values(latest.nodeStates).filter((ns) => ns.status === "passed");
    const summaries = passed
      .map((ns) => {
        const workerSummary = ns.workerSessionId
          ? ctx.store.getWorkerSession(ns.workerSessionId)?.lastReceipt?.summary
          : undefined;
        const text = workerSummary || ns.verifySummary;
        return text ? `${ns.nodeId}: ${text}` : "";
      })
      .filter(Boolean);
    return summaries.slice(-3).join(" | ") || "全部工序节点已完成。";
  }, "BEGIN");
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

  const basePrompt = effect.promptOverride ?? node.promptTemplate;
  const fullPrompt = effect.promptFeedback
    ? `${basePrompt}\n\n[门禁/复核打回反馈，请修复以下实证问题后重试]\n${effect.promptFeedback.slice(0, 1200)}`
    : basePrompt;
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId, workerSessionId: workerId });
  enqueueWorkflowWorkerTurn(ctx, run.id, workerId, fullPrompt);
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
  if (!gateNode || signal.aborted) return [];

  const snapId = effect.snapshotId ?? run.rootSnapshotId;
  const refreshed = refreshSnapshotStateOp(ctx, snapId);
  if (!refreshed.ok) return [];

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
      verifyStdout: "",
      verifyStderr: "",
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
    releaseWorkflowRunController(ctx, run.id);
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
    releaseWorkflowRunController(ctx, run.id);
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
    deliverWorkflowBoundaryNotice(ctx, run.id, "waiting_human", decision.reason);
    return [];
  }
  if (decision.decision === "promote_directly") {
    const promo = mergeSnapshotsOp(ctx, {
      snapshotIds: decision.winningSnapshotIds,
      promoteToWorkspace: true,
      intentSummary: `工作流自动合流：${run.title}`,
    });
    if (!(promo.ok && promo.promoted)) {
      return applyJoinDecision(ctx, run, joinNode, {
        decision: "suspend_human_compare",
        attentionType: "NEED_DECISION",
        candidateBranchKeys: [],
        reason: "自动晋升受阻，转人工裁决。",
      });
    }
    releaseWorkflowRunController(ctx, run.id);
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
    deliverWorkflowBoundaryNotice(
      ctx,
      run.id,
      "completed",
      `已自动合流落盘（Checkpoint ${promo.checkpoint.id.slice(0, 8)}）。`,
      { checkpointId: promo.checkpoint.id },
    );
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
  detail?: { winningSnapshotId?: string | null | undefined; reason?: string | undefined },
): void {
  releaseWorkflowRunController(ctx, run.id);
  ctx.store.transaction(() => {
    ctx.store.workflows.saveTransition({ runId: run.id, status });
  });
  // Preserve succeeded node snapshots on runtime "failed" so resumeWorkflowOp can continue from them.
  if (status !== "failed") {
    dropRunSnapshots(
      ctx,
      run,
      new Set(detail?.winningSnapshotId ? [detail.winningSnapshotId] : []),
    );
  }
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  if (status === "completed") {
    deliverWorkflowBoundaryNotice(
      ctx,
      run.id,
      "completed",
      summarizeCompletedWorkflowReport(ctx, run),
    );
  } else if (status === "failed") {
    deliverWorkflowBoundaryNotice(
      ctx,
      run.id,
      "failed",
      detail?.reason ?? "工作流节点失败已熔断。",
      { blocker: "workflow_failed" },
    );
  }
}

function applyAutoPromoteEffect(
  ctx: DeskRuntimeContext,
  run: WorkflowRunRecord,
  snapshotId: string,
): boolean {
  if (!run.blueprint.autoPromoteOnVerify) return true;
  const snap = ctx.store.transaction(() => ctx.store.snapshots.getById(snapshotId), "BEGIN");
  if (!snap || snap.sandboxMode === "readonly_shared") return true;
  const promo = promoteSnapshotOp(ctx, {
    snapshotId,
    intentSummary: `工作流验证通过自动落盘：${run.title}`,
  });
  if (promo.ok) {
    ctx.store.transaction(() => {
      ctx.store.workflows.saveTransition({
        runId: run.id,
        mergedCheckpointId: promo.checkpoint.id,
      });
    });
    dropRunSnapshots(ctx, run, new Set([snapshotId]));
    return true;
  }
  const failSummary = `自动晋升落盘冲突（${promo.code}），工作流已熔断保留快照。`;
  createWorkflowAttention(ctx, run, { type: "STALLED_OR_ERROR", summary: failSummary });
  finalizeRunStatusEffect(ctx, run, "failed", { reason: failSummary });
  return false;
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
    if (!applyAutoPromoteEffect(ctx, run, effect.snapshotId)) queue.length = 0;
  },
  create_attention: (ctx, run, effect) => {
    createWorkflowAttention(ctx, run, {
      type: effect.attentionType,
      summary: effect.summary,
      ...(effect.branchKeys ? { candidateBranchKeys: effect.branchKeys } : {}),
    });
  },
  silent_drop_run: (ctx, run) => {
    finalizeRunStatusEffect(ctx, run, "dropped");
  },
  fail_run: (ctx, run, effect) => {
    finalizeRunStatusEffect(ctx, run, "failed", { reason: effect.reason });
  },
  complete_run: (ctx, run, effect) => {
    finalizeRunStatusEffect(ctx, run, "completed", { winningSnapshotId: effect.winningSnapshotId });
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
