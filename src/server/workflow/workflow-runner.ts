import { randomUUID } from "node:crypto";
import type { CapabilityPackId } from "../../shared/agent-primitives.js";
import type {
  WorkflowBlueprint,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowPresetId,
  WorkflowPresetSource,
  WorkflowRunSummary,
  WorkflowTriggerSource,
} from "../../shared/workflow-protocol.js";
import type { ForkPromoteStrategy } from "../../shared/workspace-protocol.js";
import type { WorkspaceManifest } from "../infra/workspace-manifest.js";
import type { DeskRuntimeContext } from "../session/desk-types.js";
import { SkillPolicy } from "../session/session-skills.js";
import type { SessionStore } from "../session/session-store.js";
import {
  applyWorkerLifecycleInTx,
  dismissWorkerAttentionTypesInTx,
  flushWorkerLifecyclePostCommit,
} from "../session/worker-lifecycle.js";
import { snapshotBaselineBlobs } from "../workspace/checkpoints.js";
import {
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  requireSnapshots,
  teardownSandboxDirsSafe,
} from "../workspace/snapshot-operations.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import { materializeCowSandbox, teardownSandboxDir } from "../workspace/workspace-stage.js";
import { WorkflowKernel } from "./workflow-kernel.js";
import { readExternalWorkflowPresetFile } from "./workflow-preset-fs.js";
import { parseCriticVerdict, WORKFLOW_PRESETS } from "./workflow-presets.js";
import { processWorkflowEffects, type WorkflowExecution } from "./workflow-runner-effects.js";
import {
  collectRunSnapshotIds,
  collectRunWorkerIds,
  deliverWorkflowBoundaryNotice,
  dropRunSnapshots,
  requireWorkflows,
  resolveWorkflowAttentionInTx,
} from "./workflow-settlement-effects.js";
import type { WorkflowStore } from "./workflow-store.js";
import type {
  WorkflowEffect,
  WorkflowNodeOutcome,
  WorkflowPresetBuildArgs,
  WorkflowValidationError,
} from "./workflow-types.js";

export interface DispatchWorkflowInput {
  readonly topicId?: string | undefined;
  readonly baseSnapshotId?: string | undefined;
  readonly presetId?: WorkflowPresetId | undefined;
  readonly blueprint?: WorkflowBlueprint | undefined;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly verifyCommand?: string | undefined;
  readonly branches?: readonly string[] | undefined;
  readonly maxBounces?: number | undefined;
  readonly args?: Record<string, unknown> | undefined;
  readonly originSessionId?: string | null | undefined;
  readonly originMessageId?: string | null | undefined;
  readonly triggerSource?: WorkflowTriggerSource | undefined;
  readonly scheduleId?: string | null | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly inheritedSkills?: readonly string[] | undefined;
}

function buildPresetArgsFromInput(
  input: DispatchWorkflowInput,
  topicCapabilityPacks: readonly CapabilityPackId[],
): WorkflowPresetBuildArgs {
  const rawArgs = (input.args ?? {}) as Record<string, unknown>;
  return {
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
    capabilityPacks: topicCapabilityPacks,
  };
}

function resolveBlueprintFromInput(
  input: DispatchWorkflowInput,
  workspacePath: string,
  topicCapabilityPacks: readonly CapabilityPackId[],
  env: NodeJS.ProcessEnv,
):
  | {
      ok: true;
      blueprint: WorkflowBlueprint;
      presetId: WorkflowPresetId | null;
      presetSource: WorkflowPresetSource;
    }
  | { ok: false; errors?: readonly WorkflowValidationError[] } {
  if (input.blueprint) {
    const title = input.title?.trim() || input.blueprint.title;
    return {
      ok: true,
      blueprint: { ...input.blueprint, title },
      presetId: input.presetId ?? null,
      presetSource: "builtin",
    };
  }
  if (!input.presetId) return { ok: false };
  const externalPreset = readExternalWorkflowPresetFile({
    presetId: input.presetId,
    workspacePath,
    env,
  });
  const resolved = WORKFLOW_PRESETS.resolve({
    presetId: input.presetId,
    externalPreset,
    ...(input.args ? { args: input.args } : {}),
    presetArgs: buildPresetArgsFromInput(input, topicCapabilityPacks),
    topicCapabilityPacks,
  });
  if (!resolved.ok) return { ok: false, errors: resolved.errors };
  return {
    ok: true,
    blueprint: resolved.blueprint,
    presetId: resolved.presetId,
    presetSource: resolved.presetSource,
  };
}

export function dispatchWorkflowOp(
  ctx: WorkflowExecution,
  input: DispatchWorkflowInput,
):
  | {
      status: 200;
      data: { workflowRun: WorkflowRunSummary; checkpointId: null };
    }
  | { status: 400; code: "invalid_request"; errors?: readonly unknown[] }
  | { status: 404; code: "topic_not_found" | "workspace_not_bound" | "snapshot_not_found" }
  | { status: 409; code: "workflow_invalid_state" } {
  const targetTopicId = input.topicId?.trim();
  if (!targetTopicId) return { status: 404, code: "topic_not_found" };
  const topic = ctx.store.transaction(() => ctx.store.getTopic(targetTopicId), "BEGIN");
  if (!topic) return { status: 404, code: "topic_not_found" };
  if (!topic.workspacePath) return { status: 404, code: "workspace_not_bound" };

  const resolved = resolveBlueprintFromInput(
    input,
    topic.workspacePath,
    topic.capabilityPackIds,
    ctx.env,
  );
  if (!resolved.ok) {
    return {
      status: 400,
      code: "invalid_request",
      ...(resolved.errors ? { errors: resolved.errors } : {}),
    };
  }

  const inheritedSkills = SkillPolicy.mergeSkillNames(input.inheritedSkills, input.skills);
  const blueprint: WorkflowBlueprint =
    inheritedSkills.length > 0
      ? {
          ...resolved.blueprint,
          nodes: resolved.blueprint.nodes.map((node) =>
            node.kind === "task"
              ? {
                  ...node,
                  skills: SkillPolicy.mergeSkillNames(inheritedSkills, node.skills),
                }
              : node,
          ),
        }
      : resolved.blueprint;

  const validation = WorkflowKernel.validateBlueprint(blueprint, topic.capabilityPackIds);
  if (!validation.ok) return { status: 400, code: "invalid_request", errors: validation.errors };

  const trimmedBaseSnapId = input.baseSnapshotId?.trim();
  let baseManifest: WorkspaceManifest;
  let parentSnapshotId: string | null = null;
  let rootSandboxDir: string | null = null;
  const runId = randomUUID();
  const rootSnapId = randomUUID();

  const snapshots = requireSnapshots(ctx);
  const workflows = requireWorkflows(ctx);
  if (trimmedBaseSnapId) {
    const rawBase = ctx.store.transaction(() => snapshots.getById(trimmedBaseSnapId), "BEGIN");
    if (!rawBase || rawBase.topicId !== topic.id) {
      return { status: 404, code: "snapshot_not_found" };
    }
    if (rawBase.status === "dropped") {
      return { status: 409, code: "workflow_invalid_state" };
    }
    const refreshedBase = refreshSnapshotStateOp(ctx, rawBase.id);
    const effectiveBase = refreshedBase.ok ? refreshedBase.snapshot : rawBase;
    baseManifest = effectiveBase.headManifest;
    parentSnapshotId = effectiveBase.id;
    rootSandboxDir = materializeCowSandbox({
      workspacePath: topic.workspacePath,
      snapshotId: rootSnapId,
      baseManifest,
      env: ctx.env,
    }).sandboxDir;
  } else {
    baseManifest = snapshotBaselineBlobs(topic.workspacePath);
  }

  let created: { runRootId: string; summary: WorkflowRunSummary };
  try {
    created = ctx.store.transaction(() => {
      const effectiveParentId =
        parentSnapshotId ??
        snapshots.ensureRootSnapshot({
          topicId: topic.id,
          baseManifest,
        }).id;
      const runRoot = snapshots.forkSnapshot({
        id: rootSnapId,
        topicId: topic.id,
        parentSnapshotId: effectiveParentId,
        workflowRunId: runId,
        branchKey: "root",
        sandboxMode: "readonly_shared",
        sandboxRelDir: rootSandboxDir,
        baseManifest,
        headManifest: baseManifest,
      });
      workflows.createRun({
        id: runId,
        topicId: topic.id,
        rootSnapshotId: runRoot.id,
        originSessionId: input.originSessionId ?? null,
        originMessageId: input.originMessageId ?? null,
        presetId: resolved.presetId,
        presetSource: resolved.presetSource,
        triggerSource: input.triggerSource ?? "manual",
        scheduleId: input.scheduleId ?? null,
        title: blueprint.title,
        blueprint,
        status: "running",
      });
      return {
        runRootId: runRoot.id,
        summary: workflows.getSummaryById(runId) as WorkflowRunSummary,
      };
    });
  } catch (err) {
    if (rootSandboxDir) teardownSandboxDir(rootSandboxDir);
    throw err;
  }

  const entryNode = blueprint.nodes.find(
    (n): n is WorkflowNode => n.nodeId === blueprint.entryNodeId,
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

  ctx.store.afterCommit(() => {
    ctx.emitUpdate("workflow_updated", { topicId: topic.id });
    ctx.runGuarded("workflow_start", () =>
      workflows.queue.runs.withLock(runId, () =>
        processWorkflowEffects(ctx, runId, initialEffects),
      ),
    );
  });
  return {
    status: 200,
    data: { workflowRun: created.summary, checkpointId: null },
  };
}

export async function handleWorkerTurnSettledOp(
  ctx: WorkflowExecution,
  threadId: string,
  settledStatus: string,
): Promise<void> {
  if (!ctx.workflows) return;
  const workflows = ctx.workflows;
  const initialRun = ctx.store.transaction(() => workflows.findByWorkerThreadId(threadId), "BEGIN");
  if (initialRun?.status !== "running") return;

  await workflows.queue.runs.withLock(initialRun.id, async () => {
    if (ctx.isClosed()) return;
    const run = ctx.store.transaction(() => workflows.getById(initialRun.id), "BEGIN");
    if (run?.status !== "running") return;

    const runningState = Object.values(run.nodeStates).find(
      (ns) => ns.workerSessionId === threadId && ns.status === "running",
    );
    if (!runningState) return;

    const { receipt, reviewText } = ctx.store.transaction(() => {
      dismissWorkerAttentionTypesInTx(
        ctx.store,
        threadId,
        ["STALLED_OR_ERROR", "READY_FOR_REVIEW"],
        "dismissed",
      );
      const worker = ctx.store.getWorkerSession(threadId);
      const lastAssistant = ctx.store
        .listMessages(threadId)
        .filter((m) => m.author === "assistant")
        .at(-1)?.text;
      return {
        receipt: worker?.lastReceipt ?? null,
        reviewText: lastAssistant ?? worker?.lastReceipt?.summary ?? "",
      };
    });
    if (runningState.snapshotId) refreshSnapshotStateOp(ctx, runningState.snapshotId);

    const hasReviewLoop = run.blueprint.edges.some(
      (e) =>
        e.kind === "loop" &&
        e.fromNodeId === runningState.nodeId &&
        e.onCondition === "review_rejected",
    );
    const verdictParsed = hasReviewLoop ? parseCriticVerdict(reviewText) : null;
    const reviewRejected =
      hasReviewLoop && (Boolean(receipt?.blocker) || verdictParsed?.verdict !== "PASS");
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
                feedback:
                  receipt?.blocker ||
                  (verdictParsed?.reason === "explicit_reject"
                    ? receipt?.summary || "Review rejected (<verdict>REJECT</verdict>)."
                    : `Review fail-closed REJECT (${verdictParsed?.reason ?? "missing_tag"}): ${receipt?.summary || "missing <verdict>PASS</verdict>"}`),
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
      workflows.saveTransition({
        runId: run.id,
        nodeStates: adv.nodeStates,
        edgeBounces: adv.edgeBounces,
        status: adv.nextRunStatus,
        updatedAt: nowIso,
      });
    });
    ctx.emitUpdate("workflow_updated", {
      topicId: run.topicId,
      workerSessionId: threadId,
    });
    await processWorkflowEffects(ctx, run.id, adv.effects);
  });
}

export function promoteWorkflowBranchOp(
  ctx: Pick<
    DeskRuntimeContext,
    "store" | "workflows" | "snapshots" | "drainMailbox" | "isClosed" | "emitUpdate"
  >,
  input: {
    workflowRunId: string;
    branchKey: string;
    strategy?: ForkPromoteStrategy | undefined;
  },
):
  | {
      status: 200;
      data: {
        workflowRun: WorkflowRunSummary;
        checkpointId: string;
        backupCheckpointId?: string | null;
      };
    }
  | {
      status: 404;
      code: "workflow_not_found" | "branch_not_found" | "workspace_not_bound" | "manifest_missing";
    }
  | { status: 409; code: "workflow_invalid_state" | "workflow_conflict" } {
  const snapshots = requireSnapshots(ctx);
  const workflows = requireWorkflows(ctx);
  const run = ctx.store.transaction(() => workflows.getById(input.workflowRunId), "BEGIN");
  if (!run) return { status: 404, code: "workflow_not_found" };
  if (run.status !== "waiting_human") return { status: 409, code: "workflow_invalid_state" };

  const branchSnap = ctx.store.transaction(
    () =>
      snapshots
        .listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 })
        .find((s) => s.branchKey === input.branchKey && s.id !== run.rootSnapshotId) ?? null,
    "BEGIN",
  );
  if (!branchSnap) return { status: 404, code: "branch_not_found" };

  const { ancestorWaitingRunIds, ancestorLineageSnapshotIds } = ctx.store.transaction(() => {
    const chain = snapshots.listAncestorChain(branchSnap.id);
    const runIds = new Set<string>();
    const snapIds = new Set<string>();
    for (const node of chain) {
      if (node.workflowRunId && node.workflowRunId !== run.id) {
        const ancRun = workflows.getById(node.workflowRunId);
        if (ancRun && ancRun.topicId === run.topicId && ancRun.status === "waiting_human") {
          runIds.add(ancRun.id);
          if (node.id !== ancRun.rootSnapshotId) {
            snapIds.add(node.id);
          }
        }
      }
    }
    return {
      ancestorWaitingRunIds: [...runIds],
      ancestorLineageSnapshotIds: snapIds,
    };
  }, "BEGIN");

  const promo = promoteSnapshotOp(ctx, {
    snapshotId: branchSnap.id,
    intentSummary: `采纳工作流分支「${input.branchKey}」：${run.title}`,
    strategy: input.strategy ?? "adopt_branch_tree",
  });
  if (!promo.ok) {
    if (
      promo.code === "snapshot_conflict" ||
      promo.code === "invalid_snapshot_status" ||
      promo.code === "readonly_sandbox_violation"
    ) {
      return { status: 409, code: "workflow_conflict" };
    }
    return {
      status: 404,
      code: promo.code === "snapshot_not_found" ? "branch_not_found" : promo.code,
    };
  }

  const preserveIds = new Set<string>([branchSnap.id, ...ancestorLineageSnapshotIds]);
  if (ancestorLineageSnapshotIds.size > 0) {
    const ancestorSandboxDirs: string[] = [];
    ctx.store.transaction(() => {
      for (const ancSnapId of ancestorLineageSnapshotIds) {
        const existing = snapshots.getById(ancSnapId);
        if (existing?.sandboxRelDir) ancestorSandboxDirs.push(existing.sandboxRelDir);
        snapshots.markStatus(ancSnapId, "promoted", { clearSandboxRelDir: true });
      }
      snapshots.clearSnapshotBindings([...ancestorLineageSnapshotIds]);
    });
    teardownSandboxDirsSafe(ancestorSandboxDirs);
  }
  dropRunSnapshots(ctx, run, preserveIds);
  for (const ancRunId of ancestorWaitingRunIds) {
    const ancRun = ctx.store.transaction(() => workflows.getById(ancRunId), "BEGIN");
    if (ancRun) dropRunSnapshots(ctx, ancRun, preserveIds);
  }
  const nowIso = new Date().toISOString();
  const summary = ctx.store.transaction(() => {
    resolveWorkflowAttentionInTx(ctx.store, run.topicId, run.id, "resolved");
    workflows.saveTransition({
      runId: run.id,
      status: "completed",
      mergedCheckpointId: promo.checkpoint.id,
      updatedAt: nowIso,
    });
    for (const ancRunId of ancestorWaitingRunIds) {
      resolveWorkflowAttentionInTx(ctx.store, run.topicId, ancRunId, "resolved");
      workflows.saveTransition({
        runId: ancRunId,
        status: "completed",
        mergedCheckpointId: promo.checkpoint.id,
        updatedAt: nowIso,
      });
    }
    return workflows.getSummaryById(run.id) as WorkflowRunSummary;
  });
  ctx.emitUpdate("attention_updated", { topicId: run.topicId });
  ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  deliverWorkflowBoundaryNotice(
    ctx,
    run.id,
    "completed",
    `人工裁决已采纳分支「${input.branchKey}」（Checkpoint ${promo.checkpoint.id.slice(0, 8)}）。`,
    { checkpointId: promo.checkpoint.id, wakeSecretary: false },
  );
  return {
    status: 200,
    data: {
      workflowRun: summary,
      checkpointId: promo.checkpoint.id,
      ...(promo.backupCheckpoint ? { backupCheckpointId: promo.backupCheckpoint.id } : {}),
    },
  };
}

export function cancelWorkflowOp(
  ctx: Pick<
    DeskRuntimeContext,
    | "store"
    | "workflows"
    | "snapshots"
    | "workspace"
    | "skillSessions"
    | "liveHandles"
    | "emitUpdate"
  >,
  input: { workflowRunId: string },
):
  | {
      status: 200;
      data: { workflowRun: WorkflowRunSummary; checkpointId: null };
    }
  | { status: 404; code: "workflow_not_found" } {
  const workflows = requireWorkflows(ctx);
  const run = ctx.store.transaction(() => workflows.getById(input.workflowRunId), "BEGIN");
  if (!run) return { status: 404, code: "workflow_not_found" };

  const workerIds = collectRunWorkerIds(run);
  const nowIso = new Date().toISOString();
  const nextNodeStates: Record<string, WorkflowNodeRuntimeState> = {};
  for (const [k, ns] of Object.entries(run.nodeStates)) {
    nextNodeStates[k] =
      ns.status === "running" || ns.status === "pending" || ns.status === "waiting_human"
        ? {
            ...ns,
            status: "cancelled",
            errorMessage: "stopped_by_user",
            endedAt: nowIso,
            updatedAt: nowIso,
          }
        : ns;
  }

  const summary = ctx.store.transaction(() => {
    for (const wid of workerIds) {
      if (ctx.store.getWorkerSession(wid)) {
        flushWorkerLifecyclePostCommit(
          ctx,
          applyWorkerLifecycleInTx(ctx.store, wid, "workflow_cancel", {
            snapshots: ctx.snapshots,
          }),
        );
      } else {
        flushWorkerLifecyclePostCommit(ctx, {
          abortTargets: [{ threadId: wid, reason: "workflow_cancelled" }],
          sandboxDirsToCleanup: [],
          skillThreadsToRelease: [],
        });
      }
    }
    const targetThread = run.originSessionId ?? "secretary";
    for (const b of ["waiting_human", "completed", "failed"]) {
      ctx.store.mailbox.deleteParentNotice(targetThread, `workflow:${run.id}:${b}`);
      ctx.store.mailbox.deleteParentNotice("secretary", `workflow:${run.id}:${b}`);
    }
    resolveWorkflowAttentionInTx(ctx.store, run.topicId, run.id, "dismissed");
    workflows.saveTransition({
      runId: run.id,
      nodeStates: nextNodeStates,
      status: "cancelled",
      stoppedByUser: true,
      updatedAt: nowIso,
    });
    dropRunSnapshots(ctx, run);
    return workflows.getSummaryById(run.id) as WorkflowRunSummary;
  });
  ctx.store.afterCommit(() => {
    ctx.emitUpdate("attention_updated", { topicId: run.topicId });
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
  });
  return { status: 200, data: { workflowRun: summary, checkpointId: null } };
}

export function resumeWorkflowOp(
  ctx: WorkflowExecution,
  input: { workflowRunId: string },
):
  | {
      status: 200;
      data: { workflowRun: WorkflowRunSummary; checkpointId: null };
    }
  | {
      status: 404;
      code: "workflow_not_found" | "topic_not_found" | "workspace_not_bound";
    }
  | { status: 409; code: "workflow_not_failed" | "no_resumable_nodes" } {
  const snapshots = requireSnapshots(ctx);
  const workflows = requireWorkflows(ctx);
  const run = ctx.store.transaction(() => workflows.getById(input.workflowRunId), "BEGIN");
  if (!run) return { status: 404, code: "workflow_not_found" };
  if (run.status !== "failed") return { status: 409, code: "workflow_not_failed" };
  const topic = ctx.store.transaction(() => ctx.store.getTopic(run.topicId), "BEGIN");
  if (!topic) return { status: 404, code: "topic_not_found" };
  if (!topic.workspacePath) return { status: 404, code: "workspace_not_bound" };

  const effectsToRun: WorkflowEffect[] = [];
  const nextStates: Record<string, WorkflowNodeRuntimeState> = {
    ...run.nodeStates,
  };
  const ts = new Date().toISOString();

  for (const [key, ns] of Object.entries(run.nodeStates)) {
    if (ns.status !== "failed") continue;
    const node = run.blueprint.nodes.find((n) => n.nodeId === ns.nodeId);
    if (!node || (node.kind !== "task" && node.kind !== "verify_gate")) continue;
    const snap = ns.snapshotId ? snapshots.getById(ns.snapshotId) : null;
    const effectiveSnapshotId = snap && snap.status !== "dropped" ? snap.id : run.rootSnapshotId;
    nextStates[key] = {
      ...ns,
      status: "pending",
      errorMessage: null,
      endedAt: null,
      updatedAt: ts,
    };
    effectsToRun.push(
      node.kind === "task"
        ? {
            kind: "dispatch_task_node",
            nodeId: node.nodeId,
            branchKey: ns.branchKey,
            snapshotId: effectiveSnapshotId,
          }
        : {
            kind: "run_host_verify",
            nodeId: node.nodeId,
            branchKey: ns.branchKey,
            snapshotId: effectiveSnapshotId,
          },
    );
  }

  if (effectsToRun.length === 0) {
    return { status: 409, code: "no_resumable_nodes" };
  }

  const summary = ctx.store.transaction(() => {
    workflows.saveTransition({
      runId: run.id,
      status: "running",
      stoppedByUser: false,
      nodeStates: nextStates,
      updatedAt: ts,
    });
    return workflows.getSummaryById(run.id) as WorkflowRunSummary;
  });

  ctx.store.afterCommit(() => {
    ctx.emitUpdate("workflow_updated", { topicId: run.topicId });
    setImmediate(() =>
      ctx.runGuarded("workflow_resume", () =>
        workflows.queue.runs.withLock(run.id, () =>
          processWorkflowEffects(ctx, run.id, effectsToRun),
        ),
      ),
    );
  });
  return { status: 200, data: { workflowRun: summary, checkpointId: null } };
}

export function listWorkflowsOp(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows">,
  topicId: string,
):
  | { status: 200; data: { workflowRuns: WorkflowRunSummary[] } }
  | { status: 404; code: "topic_not_found" } {
  const res = ctx.store.transaction(() => {
    if (topicId !== "__all__" && !ctx.store.getTopic(topicId)) return null;
    return ctx.workflows?.listSummariesByTopic(topicId) ?? [];
  }, "BEGIN");
  if (!res) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: { workflowRuns: res } };
}

export function reconcileOrphanWaitingWorkflowsInTx(
  store: SessionStore,
  workflows: WorkflowStore | undefined,
  snapshots: SnapshotStore | undefined,
  topicId?: string,
): {
  reconciledRunIds: string[];
  resolvedAttentionCount: number;
} {
  if (!workflows || !snapshots) return { reconciledRunIds: [], resolvedAttentionCount: 0 };
  const waiting = workflows.listWaitingHuman(topicId);
  const ts = new Date().toISOString();
  const reconciledRunIds: string[] = [];
  let resolvedAttentionCount = 0;

  for (const run of waiting) {
    const branchSnaps = snapshots
      .listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 })
      .filter((s) => s.id !== run.rootSnapshotId);
    if (branchSnaps.length === 0) continue;
    const hasUsableBranch = branchSnaps.some((s) => s.status !== "dropped");
    if (hasUsableBranch) continue;

    const nextNodeStates: Record<string, WorkflowNodeRuntimeState> = {};
    for (const [k, ns] of Object.entries(run.nodeStates)) {
      nextNodeStates[k] =
        ns.status === "waiting_human" || ns.status === "running" || ns.status === "pending"
          ? {
              ...ns,
              status: "cancelled",
              errorMessage: "snapshots_dropped",
              endedAt: ts,
              updatedAt: ts,
            }
          : ns;
    }
    resolvedAttentionCount += resolveWorkflowAttentionInTx(store, run.topicId, run.id, "dismissed");
    workflows.saveTransition({
      runId: run.id,
      nodeStates: nextNodeStates,
      status: "cancelled",
      updatedAt: ts,
    });
    reconciledRunIds.push(run.id);
  }
  return { reconciledRunIds, resolvedAttentionCount };
}

export function reconcileRunningWorkflowsOnStartupInTx(
  store: SessionStore,
  workflows: WorkflowStore | undefined,
  snapshots: SnapshotStore | undefined,
): {
  handledWorkerIds: Set<string>;
  sandboxDirs: string[];
} {
  if (!workflows) return { handledWorkerIds: new Set(), sandboxDirs: [] };
  reconcileOrphanWaitingWorkflowsInTx(store, workflows, snapshots);
  const running = workflows.listRunning();
  const handledWorkerIds = new Set<string>();
  const sandboxDirs: string[] = [];
  const ts = new Date().toISOString();

  for (const run of running) {
    for (const wid of collectRunWorkerIds(run)) {
      handledWorkerIds.add(wid);
      if (store.getWorkerSession(wid)) {
        applyWorkerLifecycleInTx(store, wid, "workflow_startup_abort", { snapshots });
      }
    }
    if (snapshots) {
      for (const sid of collectRunSnapshotIds(snapshots, run)) {
        const dropped = snapshots.dropSubtreeInTx(sid);
        sandboxDirs.push(...dropped.sandboxDirs);
      }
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
    workflows.saveTransition({
      runId: run.id,
      nodeStates: nextNodeStates,
      status: "failed",
      updatedAt: ts,
    });
  }
  return { handledWorkerIds, sandboxDirs };
}
