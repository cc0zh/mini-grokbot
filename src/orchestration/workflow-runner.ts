import { randomUUID } from "node:crypto";
import type {
  WorkflowBlueprint,
  WorkflowEffect,
  WorkflowNode,
  WorkflowNodeOutcome,
  WorkflowNodeRuntimeState,
  WorkflowPresetBuildArgs,
  WorkflowPresetId,
  WorkflowRunSummary,
} from "../contracts/index.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import { WORKFLOW_PRESETS } from "../governance/workflow-presets.js";
import { snapshotBaselineBlobs } from "../state/checkpoints.js";
import type { DeskStore } from "../state/desk-store.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { promoteSnapshotOp, refreshSnapshotStateOp } from "./snapshot-operations.js";
import {
  collectRunSnapshotIds,
  collectRunWorkerIds,
  dropRunSnapshots,
  processWorkflowEffects,
  resolveWorkflowAttentionInTx,
  withRunLock,
} from "./workflow-runner-effects.js";

const REVIEW_REJECT_RE = /(?:\bREJECTED\b|\bCHANGES_REQUESTED\b|不通过|打回|驳回)/i;

export interface DispatchWorkflowInput {
  readonly topicId: string;
  readonly presetId?: WorkflowPresetId;
  readonly blueprint?: WorkflowBlueprint;
  readonly title?: string;
  readonly prompt?: string;
  readonly verifyCommand?: string;
  readonly branches?: readonly string[];
  readonly maxBounces?: number;
  readonly args?: Record<string, unknown>;
  readonly originSessionId?: string | null;
  readonly originMessageId?: string | null;
}

function resolveBlueprintFromInput(
  input: DispatchWorkflowInput,
): { ok: true; blueprint: WorkflowBlueprint; presetId: WorkflowPresetId | null } | { ok: false } {
  if (input.blueprint) {
    const title = input.title?.trim() || input.blueprint.title;
    return {
      ok: true,
      blueprint: { ...input.blueprint, title },
      presetId: input.presetId ?? null,
    };
  }
  if (!input.presetId) return { ok: false };
  const rawArgs = (input.args ?? {}) as Record<string, unknown>;
  const presetArgs: WorkflowPresetBuildArgs = {
    ...(typeof rawArgs.title === "string" ? { title: rawArgs.title } : {}),
    ...(typeof rawArgs.prompt === "string" ? { prompt: rawArgs.prompt } : {}),
    ...(typeof rawArgs.verifyCommand === "string" ? { verifyCommand: rawArgs.verifyCommand } : {}),
    ...(Array.isArray(rawArgs.branches) ? { branches: rawArgs.branches.map(String) } : {}),
    ...(typeof rawArgs.maxBounces === "number" ? { maxBounces: rawArgs.maxBounces } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.prompt ? { prompt: input.prompt } : {}),
    ...(input.verifyCommand ? { verifyCommand: input.verifyCommand } : {}),
    ...(input.branches ? { branches: input.branches } : {}),
    ...(input.maxBounces !== undefined ? { maxBounces: input.maxBounces } : {}),
  };
  return {
    ok: true,
    blueprint: WORKFLOW_PRESETS.build(input.presetId, presetArgs),
    presetId: input.presetId,
  };
}

export function dispatchWorkflowOp(
  ctx: DeskRuntimeContext,
  input: DispatchWorkflowInput,
):
  | { status: 200; data: { workflowRun: WorkflowRunSummary; checkpointId: null } }
  | { status: 400; code: "invalid_request"; errors?: readonly unknown[] }
  | { status: 404; code: "topic_not_found" | "workspace_not_bound" } {
  const topic = ctx.store.transaction(() => ctx.store.getTopic(input.topicId), "BEGIN");
  if (!topic) return { status: 404, code: "topic_not_found" };
  if (!topic.workspacePath) return { status: 404, code: "workspace_not_bound" };

  const resolved = resolveBlueprintFromInput(input);
  if (!resolved.ok) return { status: 400, code: "invalid_request" };

  const validation = WorkflowKernel.validateBlueprint(resolved.blueprint, topic.capabilityPackIds);
  if (!validation.ok) return { status: 400, code: "invalid_request", errors: validation.errors };

  const baseManifest = snapshotBaselineBlobs(topic.workspacePath);
  const runId = randomUUID();
  const created = ctx.store.transaction(() => {
    const topicRoot = ctx.store.snapshots.ensureRootSnapshot({ topicId: topic.id, baseManifest });
    const runRoot = ctx.store.snapshots.forkSnapshot({
      topicId: topic.id,
      parentSnapshotId: topicRoot.id,
      workflowRunId: runId,
      branchKey: "root",
      sandboxMode: "readonly_shared",
      baseManifest,
      headManifest: baseManifest,
    });
    ctx.store.workflows.createRun({
      id: runId,
      topicId: topic.id,
      rootSnapshotId: runRoot.id,
      originSessionId: input.originSessionId ?? null,
      originMessageId: input.originMessageId ?? null,
      presetId: resolved.presetId,
      title: resolved.blueprint.title,
      blueprint: resolved.blueprint,
      status: "running",
    });
    return {
      runRootId: runRoot.id,
      summary: ctx.store.workflows.getSummaryById(runId) as WorkflowRunSummary,
    };
  });

  const entryNode = resolved.blueprint.nodes.find(
    (n): n is WorkflowNode => n.nodeId === resolved.blueprint.entryNodeId,
  );
  const initialEffects: WorkflowEffect[] =
    entryNode?.kind === "task"
      ? [
          {
            kind: "dispatch_task_node",
            nodeId: entryNode.nodeId,
            branchKey: "main",
            snapshotId: created.runRootId,
          },
        ]
      : entryNode?.kind === "verify_gate"
        ? [
            {
              kind: "run_host_verify",
              nodeId: entryNode.nodeId,
              branchKey: "main",
              snapshotId: created.runRootId,
            },
          ]
        : [];

  ctx.emitUpdate("workflow_updated", { topicId: topic.id });
  ctx.runGuarded("workflow_start", () =>
    withRunLock(ctx, runId, () => processWorkflowEffects(ctx, runId, initialEffects)),
  );
  return { status: 200, data: { workflowRun: created.summary, checkpointId: null } };
}

export async function handleWorkerTurnSettledOp(
  ctx: DeskRuntimeContext,
  threadId: string,
  settledStatus: string,
): Promise<void> {
  const initialRun = ctx.store.transaction(
    () => ctx.store.workflows.findByWorkerThreadId(threadId),
    "BEGIN",
  );
  if (initialRun?.status !== "running") return;

  await withRunLock(ctx, initialRun.id, async () => {
    const run = ctx.store.transaction(() => ctx.store.workflows.getById(initialRun.id), "BEGIN");
    if (run?.status !== "running") return;

    const runningState = Object.values(run.nodeStates).find(
      (ns) => ns.workerSessionId === threadId && ns.status === "running",
    );
    if (!runningState) return;

    const worker = ctx.store.transaction(() => {
      ctx.store.resolveOpenAttentionForWorker(threadId, "STALLED_OR_ERROR", "dismissed");
      ctx.store.resolveOpenAttentionForWorker(threadId, "READY_FOR_REVIEW", "dismissed");
      return ctx.store.getWorkerSession(threadId);
    });
    if (runningState.snapshotId) refreshSnapshotStateOp(ctx, runningState.snapshotId);

    const receipt = worker?.lastReceipt ?? null;
    const hasReviewLoop = run.blueprint.edges.some(
      (e) =>
        e.kind === "loop" &&
        e.fromNodeId === runningState.nodeId &&
        e.onCondition === "review_rejected",
    );
    const reviewRejected =
      hasReviewLoop &&
      Boolean(receipt?.blocker || (receipt?.summary && REVIEW_REJECT_RE.test(receipt.summary)));
    const failed = settledStatus !== "completed" || receipt?.status === "error";
    const nowIso = new Date().toISOString();

    const outcome: WorkflowNodeOutcome = failed
      ? {
          kind: "task_failed",
          errorMessage: receipt?.blocker || receipt?.summary || `Worker turn ${settledStatus}`,
          snapshotId: runningState.snapshotId,
        }
      : {
          kind: "task_completed",
          workerReceipt: receipt,
          snapshotId: runningState.snapshotId,
          ...(reviewRejected
            ? {
                reviewRejected: true,
                feedback: receipt?.blocker || receipt?.summary || "Review rejected.",
              }
            : {}),
        };

    const adv = WorkflowKernel.advanceAfterNode({
      blueprint: run.blueprint,
      nodeStates: run.nodeStates,
      edgeBounces: run.edgeBounces,
      completedNodeId: runningState.nodeId,
      branchKey: runningState.branchKey,
      outcome,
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
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId, workerSessionId: threadId });
    await processWorkflowEffects(ctx, run.id, adv.effects);
  });
}

export function promoteWorkflowBranchOp(
  ctx: DeskRuntimeContext,
  input: { workflowRunId: string; branchKey: string },
):
  | { status: 200; data: { workflowRun: WorkflowRunSummary; checkpointId: string } }
  | {
      status: 404;
      code: "workflow_not_found" | "branch_not_found" | "workspace_not_bound" | "manifest_missing";
    }
  | { status: 409; code: "workflow_invalid_state" | "workflow_conflict" } {
  const run = ctx.store.transaction(
    () => ctx.store.workflows.getById(input.workflowRunId),
    "BEGIN",
  );
  if (!run) return { status: 404, code: "workflow_not_found" };
  if (run.status !== "waiting_human") return { status: 409, code: "workflow_invalid_state" };

  const branchSnap = ctx.store.transaction(
    () =>
      ctx.store.snapshots
        .listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 })
        .find((s) => s.branchKey === input.branchKey && s.id !== run.rootSnapshotId) ?? null,
    "BEGIN",
  );
  if (!branchSnap) return { status: 404, code: "branch_not_found" };

  const promo = promoteSnapshotOp(ctx, {
    snapshotId: branchSnap.id,
    intentSummary: `采纳工作流分支「${input.branchKey}」：${run.title}`,
  });
  if (!promo.ok) {
    if (promo.code === "snapshot_conflict" || promo.code === "invalid_snapshot_status") {
      return { status: 409, code: "workflow_conflict" };
    }
    return {
      status: 404,
      code: promo.code === "snapshot_not_found" ? "branch_not_found" : promo.code,
    };
  }

  dropRunSnapshots(ctx, run, new Set([branchSnap.id]));
  const nowIso = new Date().toISOString();
  const summary = ctx.store.transaction(() => {
    resolveWorkflowAttentionInTx(ctx.store, run.topicId, run.id, "resolved");
    ctx.store.workflows.saveTransition({
      runId: run.id,
      status: "completed",
      mergedCheckpointId: promo.checkpoint.id,
      updatedAt: nowIso,
    });
    return ctx.store.workflows.getSummaryById(run.id) as WorkflowRunSummary;
  });
  ctx.emitUpdate("attention_updated", { topicId: run.topicId });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  return { status: 200, data: { workflowRun: summary, checkpointId: promo.checkpoint.id } };
}

export function cancelWorkflowOp(
  ctx: DeskRuntimeContext,
  input: { workflowRunId: string },
):
  | { status: 200; data: { workflowRun: WorkflowRunSummary; checkpointId: null } }
  | { status: 404; code: "workflow_not_found" } {
  const run = ctx.store.transaction(
    () => ctx.store.workflows.getById(input.workflowRunId),
    "BEGIN",
  );
  if (!run) return { status: 404, code: "workflow_not_found" };

  const workerIds = collectRunWorkerIds(run);
  for (const wid of workerIds) {
    ctx.liveHandles.abort(wid, new Error("workflow_canceled"));
  }
  const summary = ctx.store.transaction(() => {
    for (const wid of workerIds) {
      if (ctx.store.getWorkerSession(wid)) {
        ctx.store.resetWorkerExecutionInTx(wid, {
          failRunningReason: "interrupted",
          nextWorkerState: "paused",
        });
      }
    }
    resolveWorkflowAttentionInTx(ctx.store, run.topicId, run.id, "dismissed");
    ctx.store.workflows.saveTransition({ runId: run.id, status: "canceled" });
    return ctx.store.workflows.getSummaryById(run.id) as WorkflowRunSummary;
  });
  dropRunSnapshots(ctx, run);
  ctx.emitUpdate("attention_updated", { topicId: run.topicId });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  return { status: 200, data: { workflowRun: summary, checkpointId: null } };
}

export function listWorkflowsOp(
  ctx: DeskRuntimeContext,
  topicId: string,
):
  | { status: 200; data: { workflowRuns: WorkflowRunSummary[] } }
  | { status: 404; code: "topic_not_found" } {
  const res = ctx.store.transaction(() => {
    if (topicId !== "__all__" && !ctx.store.getTopic(topicId)) return null;
    return ctx.store.workflows.listSummariesByTopic(topicId);
  }, "BEGIN");
  if (!res) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: { workflowRuns: res } };
}

export function reconcileRunningWorkflowsOnStartupInTx(store: DeskStore): {
  handledWorkerIds: Set<string>;
  sandboxDirs: string[];
} {
  const running = store.workflows.listRunning();
  const handledWorkerIds = new Set<string>();
  const sandboxDirs: string[] = [];
  const ts = new Date().toISOString();

  for (const run of running) {
    for (const wid of collectRunWorkerIds(run)) {
      handledWorkerIds.add(wid);
      if (store.getWorkerSession(wid)) {
        store.resetWorkerExecutionInTx(wid, {
          failRunningReason: "interrupted",
          nextWorkerState: "paused",
        });
      }
    }
    for (const sid of collectRunSnapshotIds(store, run)) {
      const dropped = store.dropSnapshotSubtreeInTx(sid);
      sandboxDirs.push(...dropped.sandboxDirs);
    }
    const nextNodeStates: Record<string, WorkflowNodeRuntimeState> = {};
    for (const [k, ns] of Object.entries(run.nodeStates)) {
      nextNodeStates[k] =
        ns.status === "running" || ns.status === "pending"
          ? {
              ...ns,
              status: "failed",
              errorMessage: "service_restarted",
              endedAt: ts,
              updatedAt: ts,
            }
          : ns;
    }
    store.workflows.saveTransition({
      runId: run.id,
      nodeStates: nextNodeStates,
      status: "failed",
      updatedAt: ts,
    });
  }
  return { handledWorkerIds, sandboxDirs };
}
