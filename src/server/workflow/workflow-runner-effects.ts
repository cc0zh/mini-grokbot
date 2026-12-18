import type { CapabilityPackId } from "../../shared/agent-primitives.js";
import type { RunOwnerKind } from "../../shared/session-protocol.js";
import type {
  WorkflowJoinNode,
  WorkflowNodeRuntimeState,
  WorkflowTaskNode,
  WorkflowVerifyGateNode,
} from "../../shared/workflow-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { escapeXmlAttr } from "../infra/prompt-xml.js";
import type { WorkspaceManifest } from "../infra/workspace-manifest.js";
import type { SkillAssignmentTracker } from "../session/session-skills.js";
import { isMessageExcludedByRewind, type SessionStore } from "../session/session-store.js";
import type { SessionEnvironment } from "../session/session-types.js";
import {
  formatInheritedFileReadsBlock,
  INHERITED_READS_MAX_CHARS,
} from "../session/subagent-operations.js";
import {
  forkSnapshotOp,
  refreshSnapshotStateOp,
  requireSnapshots,
  resolveSnapshotExecutionDir,
} from "../workspace/snapshot-operations.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import type { SnapshotRecord } from "../workspace/snapshot-types.js";
import type { VerifyGateWorkspaceHooks } from "../workspace/verify-gate-runner.js";
import { evaluateAndRunVerifyGate } from "../workspace/verify-gate-runner.js";
import { scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { WorkflowKernel } from "./workflow-kernel.js";
import type {
  ResolvedWorkflowTaskPredecessor,
  WorkflowPredecessorHandoffItem,
} from "./workflow-predecessors.js";
import {
  applyAutoPromoteEffect,
  applyJoinDecision,
  createWorkflowAttention,
  finalizeRunStatusEffect,
  requireWorkflows,
} from "./workflow-settlement-effects.js";
import type { WorkflowStore } from "./workflow-store.js";
import type {
  WorkflowEffect,
  WorkflowJoinBranchResult,
  WorkflowRunRecord,
} from "./workflow-types.js";

export interface WorkflowExecution {
  readonly store: SessionStore;
  readonly workflows?: WorkflowStore | undefined;
  readonly snapshots?: SnapshotStore | undefined;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  drainMailbox(targetThreadId?: string): void;
  readonly env: SessionEnvironment;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ): Promise<void>;
  isClosed(): boolean;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  readonly workspaceHooks?: VerifyGateWorkspaceHooks | undefined;
}

function ensureTaskSnapshot(
  ctx: {
    readonly store: SessionStore;
    readonly snapshots?: SnapshotStore | undefined;
    readonly env: SessionEnvironment;
  },
  run: WorkflowRunRecord,
  node: WorkflowTaskNode,
  branchKey: string,
  incomingSnapshotId: string | null,
): string | null {
  const baseSnapId = incomingSnapshotId ?? run.rootSnapshotId;
  const existing = ctx.store.transaction(() => ctx.snapshots?.getById(baseSnapId) ?? null, "BEGIN");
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
  ctx: WorkflowExecution,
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
    const snapshots = requireSnapshots(ctx);
    const snap = snapshots.getById(snapshotId);
    if (snap && !snap.ownerThreadId) {
      snapshots.updateHeadAndSets(snapshotId, { ownerThreadId: targetId });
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
    requireWorkflows(ctx).saveTransition({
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
  ctx.store.afterCommit(() => {
    requireWorkflows(ctx).queue.enqueue(ctx, run.id, workerId, fullPrompt);
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId, workerSessionId: workerId });
  });
}

function collectActiveRunIdsForThread(store: SessionStore, threadId: string): string[] {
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
  store: SessionStore,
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
  store: SessionStore,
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
  ctx: { readonly store: SessionStore; readonly snapshots?: SnapshotStore | undefined };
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
      if (!snapById.has(sid)) snapById.set(sid, ctx.snapshots?.getById(sid) ?? null);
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
    const targetExec = resolveSnapshotExecutionDir(ctx.snapshots, targetSnap, topic.workspacePath);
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
  ctx: { readonly store: SessionStore },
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
  ctx: WorkflowExecution,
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
  if (signal.aborted || ctx.isClosed()) return [];

  const latestRun = ctx.store.transaction(() => requireWorkflows(ctx).getById(run.id), "BEGIN");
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
      requireSnapshots(ctx).markStatus(evalRes.snapshot.id, "verified", {
        verifyReceiptId: outcome.receiptId,
        verifySummary: outcome.summary,
      });
    }
    requireWorkflows(ctx).saveTransition({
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
  ctx: { readonly store: SessionStore; readonly snapshots?: SnapshotStore | undefined },
  run: WorkflowRunRecord,
): {
  branches: WorkflowJoinBranchResult[];
  workspacePath: string | null;
  baseManifest: SnapshotRecord["baseManifest"];
} {
  const { rootSnap, topic, snaps } = ctx.store.transaction(
    () => ({
      rootSnap: ctx.snapshots?.getById(run.rootSnapshotId) ?? null,
      topic: ctx.store.getTopic(run.topicId),
      snaps: ctx.snapshots?.listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 }) ?? [],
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
  ctx: {
    readonly store: SessionStore;
    readonly snapshots?: SnapshotStore | undefined;
    readonly env: SessionEnvironment;
  },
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
  ctx: WorkflowExecution,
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

export async function processWorkflowEffects(
  ctx: WorkflowExecution,
  runId: string,
  initialEffects: readonly WorkflowEffect[],
): Promise<void> {
  const workflows = requireWorkflows(ctx);
  const queue = [...initialEffects];
  while (!ctx.isClosed()) {
    const effect = queue.shift();
    if (!effect) return;
    const run = ctx.store.transaction(() => workflows.getById(runId), "BEGIN");
    if (!run || run.stoppedByUser || run.status === "cancelled") return;
    switch (effect.kind) {
      case "fork_snapshots":
        queue.push(...forkSnapshotsEffect(ctx, run, effect));
        break;
      case "dispatch_task_node":
        dispatchTaskNodeEffect(ctx, run, effect);
        break;
      case "run_host_verify":
        queue.push(
          ...(await runHostVerifyGateEffect(ctx, run, effect, workflows.queue.signal(runId))),
        );
        break;
      case "evaluate_join":
        queue.push(...evaluateJoinEffect(ctx, run, effect));
        break;
      case "promote_snapshot":
        if (!applyAutoPromoteEffect(ctx, run, effect.snapshotId)) return;
        break;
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
        finalizeRunStatusEffect(ctx, run, "failed", { reason: effect.reason });
        break;
      case "complete_run":
        finalizeRunStatusEffect(ctx, run, "completed", {
          winningSnapshotId: effect.winningSnapshotId,
        });
        break;
      default:
        effect satisfies never;
    }
  }
}
