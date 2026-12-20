import { randomUUID } from "node:crypto";
import type { CapabilityPackId } from "../../shared/agent-primitives.js";
import type { RunOwnerKind } from "../../shared/session-protocol.js";
import type {
  WorkflowBlueprint,
  WorkflowJoinNode,
  WorkflowNode,
  WorkflowNodeRuntimeState,
  WorkflowPresetId,
  WorkflowPresetSource,
  WorkflowRunSummary,
  WorkflowTaskNode,
  WorkflowTriggerSource,
  WorkflowVerifyGateNode,
} from "../../shared/workflow-protocol.js";
import type { ForkPromoteStrategy } from "../../shared/workspace-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { ScopedLiveHandles } from "../infra/live-handles.js";
import { escapeXmlAttr } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type { SqliteDatabase } from "../infra/sqlite-executor.js";
import { createKeyedAsyncMutex } from "../infra/timers.js";
import type { WorkspaceManifest } from "../infra/workspace-manifest.js";
import { type SkillAssignmentTracker, SkillPolicy } from "../session/session-skills.js";
import {
  evaluateAndRunVerifyGate,
  forkSnapshotOp,
  mergeSnapshotsOp,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  requireSnapshots,
  resolveSnapshotExecutionDir,
} from "../session/session-snapshots.js";
import { isMessageExcludedByRewind, type SessionStore } from "../session/session-store.js";
import type { SessionEnvironment } from "../session/session-types.js";
import {
  formatInheritedFileReadsBlock,
  INHERITED_READS_MAX_CHARS,
} from "../session/subagent-operations.js";
import { enqueueParentNotice, transitionWorkerLifecycle } from "../session/worker-lifecycle.js";
import { snapshotBaselineBlobs } from "../workspace/checkpoints.js";
import type { SnapshotRecord, SnapshotStore } from "../workspace/snapshots.js";
import {
  materializeCowSandbox,
  scanWorkspaceManifest,
  teardownSandboxDir,
  teardownSandboxDirsSafe,
} from "../workspace/workspace-fs.js";
import {
  type ResolvedWorkflowTaskPredecessor,
  WORKFLOW_PRESETS,
  type WorkflowEffect,
  type WorkflowEvaluateJoinResult,
  type WorkflowJoinBranchResult,
  WorkflowKernel,
  type WorkflowNodeOutcome,
  type WorkflowPredecessorHandoffItem,
  type WorkflowPresetBuildArgs,
  type WorkflowRunRecord,
  type WorkflowValidationError,
} from "./workflow-kernel.js";
import type { WorkflowStore } from "./workflow-store.js";

type DispatchWorkflowInput = {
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
};

type WorkflowRunner = {
  dispatch(input: DispatchWorkflowInput):
    | {
        status: 200;
        data: { workflowRun: WorkflowRunSummary; checkpointId: null };
      }
    | { status: 400; code: "invalid_request"; errors?: readonly unknown[] }
    | {
        status: 404;
        code: "topic_not_found" | "workspace_not_bound" | "snapshot_not_found";
      }
    | { status: 409; code: "workflow_invalid_state" };
  promoteBranch(input: {
    workflowRunId: string;
    branchKey: string;
    strategy?: ForkPromoteStrategy | undefined;
  }):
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
        code:
          | "workflow_not_found"
          | "branch_not_found"
          | "workspace_not_bound"
          | "manifest_missing";
      }
    | { status: 409; code: "workflow_invalid_state" | "workflow_conflict" };
  cancel(input: { workflowRunId: string }):
    | {
        status: 200;
        data: { workflowRun: WorkflowRunSummary; checkpointId: null };
      }
    | { status: 404; code: "workflow_not_found" };
  resume(input: { workflowRunId: string }):
    | {
        status: 200;
        data: { workflowRun: WorkflowRunSummary; checkpointId: null };
      }
    | {
        status: 404;
        code: "workflow_not_found" | "topic_not_found" | "workspace_not_bound";
      }
    | { status: 409; code: "workflow_not_failed" | "no_resumable_nodes" };
  handleWorkerTurnSettled(threadId: string, settledStatus: string): Promise<void>;
  reconcileOrphanWaiting(topicId?: string): {
    reconciledRunIds: string[];
    resolvedAttentionCount: number;
  };
  reconcileOnStartup(): {
    handledWorkerIds: Set<string>;
    sandboxDirs: string[];
  };
  close(): void;
};

/* -------------------------------------------------------------------------- */
/* Private Workflow Concurrency & Abort Queue (Shared per SqliteDatabase)       */
/* -------------------------------------------------------------------------- */

class WorkflowQueue {
  readonly runs = createKeyedAsyncMutex();
  private readonly controllers = new Map<string, AbortController>();
  private readonly pending: Array<{ signal: AbortSignal; start: () => void }> = [];
  private limit = 0;
  private active = 0;

  signal(runId: string): AbortSignal {
    let controller = this.controllers.get(runId);
    if (!controller) {
      controller = new AbortController();
      this.controllers.set(runId, controller);
    }
    return controller.signal;
  }

  end(runId: string): void {
    const controller = this.controllers.get(runId);
    if (!controller) return;
    this.controllers.delete(runId);
    controller.abort(new Error("workflow_cancelled"));
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i]?.signal === controller.signal) this.pending.splice(i, 1);
    }
  }

  close(): void {
    for (const id of [...this.controllers.keys()]) this.end(id);
  }

  enqueue(
    runtime: {
      readonly env: SessionEnvironment;
      isClosed(): boolean;
      runGuarded(label: string, fn: () => Promise<unknown>): void;
      spawnDelegatedTurn(
        workerSessionId: string,
        task: string,
        ownerKind?: RunOwnerKind,
      ): Promise<void>;
    },
    runId: string,
    workerId: string,
    prompt: string,
  ): void {
    this.limit ||= parsePositiveIntEnv(runtime.env.DESK_MAX_CONCURRENT_WORKFLOW_TURNS) ?? 4;
    const signal = this.signal(runId);
    const start = () => {
      this.active++;
      runtime.runGuarded("workflow_worker_turn", async () => {
        try {
          if (!signal.aborted && !runtime.isClosed()) {
            await runtime.spawnDelegatedTurn(workerId, prompt, "system");
          }
        } finally {
          this.active--;
          this.pending.shift()?.start();
        }
      });
    };
    setImmediate(() => {
      if (signal.aborted || runtime.isClosed()) return;
      if (this.active < this.limit) start();
      else this.pending.push({ signal, start });
    });
  }
}

const queuesByDb = new WeakMap<SqliteDatabase, WorkflowQueue>();

function getWorkflowQueueForDb(db: SqliteDatabase): WorkflowQueue {
  let queue = queuesByDb.get(db);
  if (!queue) {
    queue = new WorkflowQueue();
    queuesByDb.set(db, queue);
  }
  return queue;
}

/* -------------------------------------------------------------------------- */
/* Pure / Stateless Helpers for Preset Input & Predecessor Seeding            */
/* -------------------------------------------------------------------------- */

const BOUNDARY_NOTICE_META = {
  waiting_human: {
    kind: "worker_waiting_user",
    label: "待人工裁决",
    defaultBlocker: null,
  },
  completed: { kind: "worker_done", label: "已完成", defaultBlocker: null },
  failed: {
    kind: "worker_error",
    label: "异常熔断",
    defaultBlocker: "workflow_failed",
  },
} as const;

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
  const resolved = WORKFLOW_PRESETS.resolve({
    presetId: input.presetId,
    workspacePath,
    env,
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

function collectRunSnapshotIds(
  snapshots: SnapshotStore | undefined,
  run: WorkflowRunRecord,
): string[] {
  const ids = new Set<string>([run.rootSnapshotId]);
  for (const snap of snapshots?.listByTopic(run.topicId, {
    workflowRunId: run.id,
    limit: 200,
  }) ?? []) {
    ids.add(snap.id);
  }
  for (const ns of Object.values(run.nodeStates)) {
    if (ns.snapshotId) ids.add(ns.snapshotId);
  }
  return [...ids];
}

function collectRunWorkerIds(run: WorkflowRunRecord): string[] {
  const stateWorkers = Object.values(run.nodeStates)
    .map((ns) => ns.workerSessionId)
    .filter((w): w is string => Boolean(w));
  return [...new Set([...Object.values(run.slotThreads), ...stateWorkers])];
}

function resolveWorkflowAttention(
  store: SessionStore,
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
  existingUserMsgs: ReadonlyArray<{
    readonly text: string;
    readonly createdAt: string;
  }>,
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

/* -------------------------------------------------------------------------- */
/* Narrow-Closure WorkflowRunner Factory                                      */
/* -------------------------------------------------------------------------- */

export function createWorkflowRunner(options: {
  readonly store: SessionStore;
  readonly workflows?: WorkflowStore | undefined;
  readonly snapshots?: SnapshotStore | undefined;
  readonly liveHandles: ScopedLiveHandles;
  readonly emitUpdate: DeskEventBus["emitUpdate"];
  readonly env: SessionEnvironment;
  readonly skillSessions?: SkillAssignmentTracker | undefined;
  isClosed(): boolean;
  drainMailbox(targetThreadId?: string): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  spawnDelegatedTurn(
    workerSessionId: string,
    task: string,
    ownerKind?: RunOwnerKind,
  ): Promise<void>;
}): WorkflowRunner {
  const {
    store,
    workflows,
    snapshots,
    liveHandles,
    emitUpdate,
    env,
    skillSessions,
    isClosed,
    drainMailbox,
    runGuarded,
    spawnDelegatedTurn,
  } = options;

  const queue = workflows ? getWorkflowQueueForDb(store.executor.db) : null;
  const snapCtx = { store, snapshots, env };
  const promoCtx = { store, snapshots, drainMailbox, isClosed, emitUpdate };
  const mergeCtx = {
    store,
    snapshots,
    env,
    drainMailbox,
    isClosed,
    emitUpdate,
  };
  const verifyCtx = { store, snapshots, env };

  const saveRunTransition = (
    wfStore: WorkflowStore,
    input: Parameters<WorkflowStore["saveTransition"]>[0],
  ): WorkflowRunRecord | null => {
    const saved = wfStore.saveTransition(input);
    if (saved && saved.status !== "running" && queue) {
      store.afterCommit(() => queue.end(saved.id));
    }
    return saved;
  };

  const dropRunSnapshots = (
    run: WorkflowRunRecord,
    excludeIds: ReadonlySet<string> = new Set(),
  ): void => {
    if (!snapshots) return;
    const ids = collectRunSnapshotIds(snapshots, run).filter((id) => !excludeIds.has(id));
    const sandboxDirs: string[] = [];
    store.transaction(() => {
      for (const sid of ids) {
        const res = snapshots.dropSubtreeInTx(sid, {
          scopeWorkflowRunId: run.id,
        });
        sandboxDirs.push(...res.sandboxDirs);
      }
    });
    store.afterCommit(() => teardownSandboxDirsSafe(sandboxDirs));
  };

  const deliverBoundaryNotice = (
    wfStore: WorkflowStore,
    runId: string,
    boundary: keyof typeof BOUNDARY_NOTICE_META,
    summaryText: string,
    extra?: {
      readonly checkpointId?: string | null;
      readonly blocker?: string | null;
      readonly wakeSecretary?: boolean;
    },
  ): void => {
    const loaded = store.transaction(() => {
      const latest = wfStore.getById(runId);
      if (!latest || latest.stoppedByUser) return null;
      return {
        run: latest,
        topicTitle: store.getTopic(latest.topicId)?.title ?? latest.topicId,
      };
    }, "BEGIN");
    if (!loaded) return;
    const { run, topicTitle } = loaded;
    const meta = BOUNDARY_NOTICE_META[boundary];
    enqueueParentNotice(promoCtx, `workflow:${run.id}:${boundary}`, {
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
  };

  const summarizeCompletedReport = (wfStore: WorkflowStore, run: WorkflowRunRecord): string =>
    store.transaction(() => {
      const latest = wfStore.getById(run.id) ?? run;
      const passed = Object.values(latest.nodeStates).filter((ns) => ns.status === "passed");
      const summaries = passed
        .map((ns) => {
          const workerSummary = ns.workerSessionId
            ? store.getWorkerSession(ns.workerSessionId)?.lastReceipt?.summary
            : undefined;
          const text = workerSummary || ns.verifySummary;
          return text ? `${ns.nodeId}: ${text}` : "";
        })
        .filter(Boolean);
      return summaries.slice(-3).join(" | ") || "全部工序节点已完成。";
    }, "BEGIN");

  const createWorkflowAttention = (
    run: WorkflowRunRecord,
    input: {
      type: "READY_FOR_REVIEW" | "NEED_DECISION" | "STALLED_OR_ERROR";
      summary: string;
      joinNodeId?: string;
      candidateBranchKeys?: readonly string[];
    },
  ): void => {
    const created = store.transaction(() => {
      const alreadyOpen = store
        .listAttentionItems({ status: "open", topicId: run.topicId })
        .some((item) => (item.payload as { workflowRunId?: string }).workflowRunId === run.id);
      if (alreadyOpen) return null;
      if (input.type === "STALLED_OR_ERROR") {
        return store.createAttentionItem({
          type: "STALLED_OR_ERROR",
          topicId: run.topicId,
          workerSessionId: null,
          payload: {
            status: "stalled",
            summary: input.summary,
            blocker: "workflow_failed",
          },
        });
      }
      return store.createAttentionItem({
        type: input.type,
        topicId: run.topicId,
        workerSessionId: null,
        payload: {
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
        },
      });
    });
    if (created) {
      emitUpdate("attention_updated", {
        topicId: run.topicId,
        attentionItemId: created.id,
      });
    }
  };

  const retainWinningSnapshotForHumanReview = (
    wfStore: WorkflowStore,
    run: WorkflowRunRecord,
    snap: SnapshotRecord,
    attentionType: "READY_FOR_REVIEW" | "NEED_DECISION",
    summary: string,
  ): void => {
    const nowIso = new Date().toISOString();
    store.transaction(() => {
      saveRunTransition(wfStore, {
        runId: run.id,
        status: "waiting_human",
        updatedAt: nowIso,
      });
    });
    createWorkflowAttention(run, {
      type: attentionType,
      summary,
      candidateBranchKeys: [snap.branchKey],
    });
    emitUpdate("workflow_updated", { topicId: run.topicId });
    deliverBoundaryNotice(wfStore, run.id, "waiting_human", summary);
  };

  const resolveUnpromotedDirtySnapshot = (
    run: WorkflowRunRecord,
    winningSnapshotId: string | null | undefined,
  ): SnapshotRecord | null => {
    if (!winningSnapshotId || run.mergedCheckpointId) return null;
    const ref = refreshSnapshotStateOp(snapCtx, winningSnapshotId);
    const snap = ref.ok
      ? ref.snapshot
      : store.transaction(() => snapshots?.getById(winningSnapshotId) ?? null, "BEGIN");
    if (snap?.status !== "active" || snap.sandboxMode !== "cow_isolated") return null;
    return snap.writeSet.length > 0 ? snap : null;
  };

  const finalizeRunStatusEffect = (
    wfStore: WorkflowStore,
    run: WorkflowRunRecord,
    status: "dropped" | "failed" | "completed",
    detail?: {
      winningSnapshotId?: string | null | undefined;
      reason?: string | undefined;
    },
  ): void => {
    if (status === "completed") {
      const unpromotedSnap = resolveUnpromotedDirtySnapshot(run, detail?.winningSnapshotId);
      if (unpromotedSnap) {
        retainWinningSnapshotForHumanReview(
          wfStore,
          run,
          unpromotedSnap,
          "READY_FOR_REVIEW",
          "工作流已在隔离沙箱完成变更，保留快照待确认合入。",
        );
        return;
      }
    }
    store.transaction(() => {
      saveRunTransition(wfStore, { runId: run.id, status });
    });
    if (status !== "failed") {
      dropRunSnapshots(run, new Set(detail?.winningSnapshotId ? [detail.winningSnapshotId] : []));
    }
    emitUpdate("workflow_updated", { topicId: run.topicId });
    if (status === "completed") {
      deliverBoundaryNotice(wfStore, run.id, "completed", summarizeCompletedReport(wfStore, run));
    } else if (status === "failed") {
      deliverBoundaryNotice(wfStore, run.id, "failed", detail?.reason ?? "工作流节点失败已熔断。", {
        blocker: "workflow_failed",
      });
    }
  };

  const applyAutoPromoteEffect = (
    wfStore: WorkflowStore,
    run: WorkflowRunRecord,
    snapshotId: string,
  ): boolean => {
    const ref = refreshSnapshotStateOp(snapCtx, snapshotId);
    const snap = ref.ok
      ? ref.snapshot
      : store.transaction(() => snapshots?.getById(snapshotId) ?? null, "BEGIN");
    if (!snap || snap.sandboxMode === "readonly_shared" || snap.writeSet.length === 0) {
      return true;
    }
    const promo = promoteSnapshotOp(promoCtx, {
      snapshotId,
      intentSummary: `工作流验证通过自动落盘：${run.title}`,
    });
    if (promo.ok) {
      store.transaction(() => {
        saveRunTransition(wfStore, {
          runId: run.id,
          mergedCheckpointId: promo.checkpoint.id,
        });
      });
      dropRunSnapshots(run, new Set([snapshotId]));
      return true;
    }
    retainWinningSnapshotForHumanReview(
      wfStore,
      run,
      snap,
      "NEED_DECISION",
      `自动晋升落盘冲突（${promo.code}），已保留胜出快照待人工合入。`,
    );
    return false;
  };

  const applyJoinDecision = (
    wfStore: WorkflowStore,
    run: WorkflowRunRecord,
    joinNode: WorkflowJoinNode,
    decision: WorkflowEvaluateJoinResult,
  ): readonly WorkflowEffect[] => {
    const nowIso = new Date().toISOString();
    if (decision.decision === "silent_drop") {
      store.transaction(() => {
        saveRunTransition(wfStore, {
          runId: run.id,
          nodeStates: makePatchedJoinStates(run, joinNode, "dropped", nowIso),
          status: "dropped",
          updatedAt: nowIso,
        });
      });
      dropRunSnapshots(run);
      emitUpdate("workflow_updated", { topicId: run.topicId });
      return [];
    }
    if (decision.decision === "suspend_human_compare") {
      store.transaction(() => {
        saveRunTransition(wfStore, {
          runId: run.id,
          nodeStates: makePatchedJoinStates(run, joinNode, "waiting_human", nowIso),
          status: "waiting_human",
          updatedAt: nowIso,
        });
      });
      createWorkflowAttention(run, {
        type: decision.attentionType,
        summary: decision.reason,
        joinNodeId: joinNode.nodeId,
        candidateBranchKeys: decision.candidateBranchKeys,
      });
      emitUpdate("workflow_updated", { topicId: run.topicId });
      deliverBoundaryNotice(wfStore, run.id, "waiting_human", decision.reason);
      return [];
    }
    if (decision.decision === "promote_directly") {
      const promo = mergeSnapshotsOp(mergeCtx, {
        snapshotIds: decision.winningSnapshotIds,
        promoteToWorkspace: true,
        intentSummary: `工作流自动合流：${run.title}`,
      });
      if (!(promo.ok && promo.promoted)) {
        return applyJoinDecision(wfStore, run, joinNode, {
          decision: "suspend_human_compare",
          attentionType: "NEED_DECISION",
          candidateBranchKeys: [],
          reason: "自动晋升受阻，转人工裁决。",
        });
      }
      store.transaction(() => {
        saveRunTransition(wfStore, {
          runId: run.id,
          nodeStates: makePatchedJoinStates(run, joinNode, "passed", nowIso),
          status: "completed",
          mergedCheckpointId: promo.checkpoint.id,
          updatedAt: nowIso,
        });
      });
      dropRunSnapshots(run, new Set(decision.winningSnapshotIds));
      emitUpdate("workflow_updated", { topicId: run.topicId });
      deliverBoundaryNotice(
        wfStore,
        run.id,
        "completed",
        `已自动合流落盘（Checkpoint ${promo.checkpoint.id.slice(0, 8)}）。`,
        { checkpointId: promo.checkpoint.id },
      );
      return [];
    }
    const mat = mergeSnapshotsOp(mergeCtx, {
      snapshotIds: decision.sourceSnapshotIds,
      promoteToWorkspace: false,
      mergedBranchKey: "merged",
    });
    if (!mat.ok || mat.promoted) {
      return applyJoinDecision(wfStore, run, joinNode, {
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
    store.transaction(() => {
      saveRunTransition(wfStore, {
        runId: run.id,
        nodeStates: adv.nodeStates,
        edgeBounces: adv.edgeBounces,
        status: adv.nextRunStatus,
        updatedAt: nowIso,
      });
    });
    emitUpdate("workflow_updated", { topicId: run.topicId });
    return adv.effects;
  };

  const buildSeededWorkflowTaskPrompt = (params: {
    run: WorkflowRunRecord;
    node: WorkflowTaskNode;
    branchKey: string;
    snapshotId: string;
    workerId: string;
    basePrompt: string;
  }): string => {
    const { run, node, branchKey, snapshotId, workerId, basePrompt } = params;
    const resolved = WorkflowKernel.resolveCompletedTaskPredecessors({
      blueprint: run.blueprint,
      nodeStates: run.nodeStates,
      slotThreads: run.slotThreads,
      targetNodeId: node.nodeId,
      targetBranchKey: branchKey,
      targetThreadId: workerId,
    });
    if (resolved.length === 0) return basePrompt;

    const { handoffBlock, inheritedBlock } = store.transaction(() => {
      const existingUserMsgs = store.listMessages(workerId).filter((m) => m.author === "user");
      const activePreds = resolved.filter(
        (p) => !isPredecessorAlreadyDelivered(existingUserMsgs, p),
      );
      if (activePreds.length === 0) return { handoffBlock: "", inheritedBlock: "" };

      const snapById = new Map<string, SnapshotRecord | null>();
      const getSnap = (sid: string | null) => {
        if (!sid) return null;
        if (!snapById.has(sid)) snapById.set(sid, snapshots?.getById(sid) ?? null);
        return snapById.get(sid) ?? null;
      };

      const handoffItems = activePreds.map((pred) =>
        buildPredecessorHandoffItem(store, run, pred, getSnap(pred.snapshotId)),
      );
      const formattedHandoff = WorkflowKernel.formatUpstreamWorkflowHandoffBlock(handoffItems);

      const topic = store.getTopic(run.topicId);
      const effectivePacks = node.capabilityPacks ?? topic?.capabilityPackIds ?? [];
      if (!topic?.workspacePath || !effectivePacks.includes("project_fs")) {
        return { handoffBlock: formattedHandoff, inheritedBlock: "" };
      }

      const targetSnap = getSnap(snapshotId);
      const targetExec = resolveSnapshotExecutionDir(snapshots, targetSnap, topic.workspacePath);
      const validRunIds = new Set<string>();
      const sourceManifestByThread = new Map<string, Readonly<WorkspaceManifest>>();
      const closestFirst = [...activePreds].sort((a, b) => a.distance - b.distance);
      const prioritizedThreadIds: string[] = [];

      for (const pred of closestFirst) {
        if (!pred.workerSessionId) continue;
        prioritizedThreadIds.push(pred.workerSessionId);
        for (const rid of collectActiveRunIdsForThread(store, pred.workerSessionId)) {
          validRunIds.add(rid);
        }
        const pSnap = getSnap(pred.snapshotId);
        if (pSnap && !sourceManifestByThread.has(pred.workerSessionId)) {
          sourceManifestByThread.set(pred.workerSessionId, pSnap.headManifest);
        }
      }

      const slices = store.receipts.collectInheritedReadSlices({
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
  };

  const ensureTaskSnapshot = (
    run: WorkflowRunRecord,
    node: WorkflowTaskNode,
    branchKey: string,
    incomingSnapshotId: string | null,
  ): string | null => {
    const baseSnapId = incomingSnapshotId ?? run.rootSnapshotId;
    const existing = store.transaction(() => snapshots?.getById(baseSnapId) ?? null, "BEGIN");
    const needsCowFork =
      node.sandboxMode !== "readonly_shared" && existing?.sandboxMode !== "cow_isolated";
    if (!needsCowFork) return baseSnapId;
    const forked = forkSnapshotOp(snapCtx, {
      topicId: run.topicId,
      parentSnapshotId: baseSnapId,
      branchKey,
      sandboxMode: "cow_isolated",
      workflowRunId: run.id,
    });
    return forked.ok ? forked.snapshot.id : null;
  };

  const dispatchTaskNodeEffect = (
    wfStore: WorkflowStore,
    wfQueue: WorkflowQueue,
    run: WorkflowRunRecord,
    effect: Extract<WorkflowEffect, { kind: "dispatch_task_node" }>,
  ): void => {
    const node = run.blueprint.nodes.find(
      (n): n is WorkflowTaskNode => n.kind === "task" && n.nodeId === effect.nodeId,
    );
    if (!node) return;
    const snapshotId = ensureTaskSnapshot(run, node, effect.branchKey, effect.snapshotId);
    if (!snapshotId) return;

    const key = WorkflowKernel.makeNodeStateKey(node.nodeId, effect.branchKey);
    const prevNodeState = run.nodeStates[key];
    const slotThread = node.sessionSlot ? run.slotThreads[node.sessionSlot] : undefined;
    const reuseThreadId = slotThread || prevNodeState?.workerSessionId || null;
    const allowedPacks: readonly CapabilityPackId[] | null = node.capabilityPacks ?? null;
    const ts = new Date().toISOString();
    const activeSnapshots = requireSnapshots(snapCtx);

    const workerId = store.transaction(() => {
      let targetId = reuseThreadId;
      if (targetId && store.getWorkerSession(targetId)) {
        store.updateWorkerState(targetId, "running");
        store.updateWorkerSnapshotBinding(targetId, {
          activeSnapshotId: snapshotId,
          allowedPacks,
          agentType: node.agentType,
          workflowNodeId: node.nodeId,
        });
      } else {
        const worker = store.createWorkerSession({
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
        store.tasks.ensure({
          taskId: worker.id,
          stage: null,
          originSessionId: run.originSessionId ?? "secretary",
          originMessageId: run.originMessageId ?? null,
          originText: node.title,
        });
        targetId = worker.id;
      }
      const snap = activeSnapshots.getById(snapshotId);
      if (snap && !snap.ownerThreadId) {
        activeSnapshots.updateHeadAndSets(snapshotId, {
          ownerThreadId: targetId,
        });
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
      saveRunTransition(wfStore, {
        runId: run.id,
        nodeStates: nextNodeStates,
        slotThreads: nextSlots,
        status: "running",
        updatedAt: ts,
      });
      return targetId;
    });

    if (node.skills && node.skills.length > 0) {
      skillSessions?.assignSkills(workerId, node.skills);
    }

    const basePrompt = effect.promptOverride ?? node.promptTemplate;
    const promptWithFeedback = effect.promptFeedback
      ? `${basePrompt}\n\n[门禁/复核打回反馈，请修复以下实证问题后重试]\n${effect.promptFeedback.slice(0, 1200)}`
      : basePrompt;
    const fullPrompt = buildSeededWorkflowTaskPrompt({
      run,
      node,
      branchKey: effect.branchKey,
      snapshotId,
      workerId,
      basePrompt: promptWithFeedback,
    });
    store.afterCommit(() => {
      wfQueue.enqueue(
        { env, isClosed, runGuarded, spawnDelegatedTurn },
        run.id,
        workerId,
        fullPrompt,
      );
      emitUpdate("workflow_updated", {
        topicId: run.topicId,
        workerSessionId: workerId,
      });
    });
  };

  const resolveBranchWorkerForVerify = (
    run: WorkflowRunRecord,
    branchKey: string,
    snap: SnapshotRecord,
  ): { threadId: string; runId: string | null; startedAt?: string } => {
    const withWorker = Object.values(run.nodeStates)
      .filter((ns) => Boolean(ns.workerSessionId))
      .sort((a, b) => {
        const branchDiff = Number(b.branchKey === branchKey) - Number(a.branchKey === branchKey);
        return branchDiff !== 0 ? branchDiff : b.updatedAt.localeCompare(a.updatedAt);
      });
    return store.transaction(() => {
      store.ensureSecretarySession();
      for (const ns of withWorker) {
        const tid = ns.workerSessionId as string;
        const latestRun = store.getLatestRun(tid);
        if (latestRun) {
          return {
            threadId: tid,
            runId: latestRun.id,
            ...(ns.branchKey === branchKey && ns.startedAt ? { startedAt: ns.startedAt } : {}),
          };
        }
      }
      const fallback = snap.ownerThreadId || run.originSessionId || "secretary";
      return {
        threadId: fallback,
        runId: store.getLatestRun(fallback)?.id ?? null,
      };
    }, "BEGIN");
  };

  const runHostVerifyGateEffect = async (
    wfStore: WorkflowStore,
    run: WorkflowRunRecord,
    effect: Extract<WorkflowEffect, { kind: "run_host_verify" }>,
    signal: AbortSignal,
  ): Promise<readonly WorkflowEffect[]> => {
    const gateNode = run.blueprint.nodes.find(
      (n): n is WorkflowVerifyGateNode => n.kind === "verify_gate" && n.nodeId === effect.nodeId,
    );
    if (!gateNode || signal.aborted) return [];

    const snapId = effect.snapshotId ?? run.rootSnapshotId;
    const refreshed = refreshSnapshotStateOp(snapCtx, snapId);
    if (!refreshed.ok) return [];

    const workerInfo = resolveBranchWorkerForVerify(run, effect.branchKey, refreshed.snapshot);
    const workerReceipt = store.transaction(
      () => store.getWorkerSession(workerInfo.threadId)?.lastReceipt ?? null,
      "BEGIN",
    );

    const evalRes = await evaluateAndRunVerifyGate({
      ctx: verifyCtx,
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
    if (signal.aborted || isClosed()) return [];

    const latestRun = store.transaction(() => wfStore.getById(run.id), "BEGIN");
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
    const activeSnapshots = requireSnapshots(snapCtx);
    store.transaction(() => {
      if (outcome.kind === "verify_passed") {
        activeSnapshots.markStatus(evalRes.snapshot.id, "verified", {
          verifyReceiptId: outcome.receiptId,
          verifySummary: outcome.summary,
        });
      }
      saveRunTransition(wfStore, {
        runId: latestRun.id,
        nodeStates: adv.nodeStates,
        edgeBounces: adv.edgeBounces,
        status: adv.nextRunStatus,
        updatedAt: nowIso,
      });
    });
    emitUpdate("workflow_updated", { topicId: latestRun.topicId });
    return adv.effects;
  };

  const collectJoinBranchResults = (
    run: WorkflowRunRecord,
  ): {
    branches: WorkflowJoinBranchResult[];
    workspacePath: string | null;
    baseManifest: SnapshotRecord["baseManifest"];
  } => {
    const { rootSnap, topic, snaps } = store.transaction(
      () => ({
        rootSnap: snapshots?.getById(run.rootSnapshotId) ?? null,
        topic: store.getTopic(run.topicId),
        snaps:
          snapshots?.listByTopic(run.topicId, {
            workflowRunId: run.id,
            limit: 200,
          }) ?? [],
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
      const ref = refreshSnapshotStateOp(snapCtx, snap.id);
      const activeSnap = ref.ok ? ref.snapshot : snap;
      const bStates = allStates.filter((ns) => ns.branchKey === branchKey);
      const gateStates = bStates.filter((ns) => verifyIds.has(ns.nodeId));
      const targetStates = gateStates.length > 0 ? gateStates : bStates;
      const verified =
        targetStates.length > 0 && targetStates.every((ns) => ns.status === "passed");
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
  };

  const forkSnapshotsEffect = (
    run: WorkflowRunRecord,
    effect: Extract<WorkflowEffect, { kind: "fork_snapshots" }>,
  ): WorkflowEffect[] => {
    const dispatched: WorkflowEffect[] = [];
    for (const br of effect.branches) {
      const targetNode = run.blueprint.nodes.find((n) => n.nodeId === br.targetNodeId);
      const mode =
        targetNode?.kind === "task" && targetNode.sandboxMode === "readonly_shared"
          ? "readonly_shared"
          : "cow_isolated";
      const forked = forkSnapshotOp(snapCtx, {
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
  };

  const evaluateJoinEffect = (
    wfStore: WorkflowStore,
    run: WorkflowRunRecord,
    effect: Extract<WorkflowEffect, { kind: "evaluate_join" }>,
  ): readonly WorkflowEffect[] => {
    const joinNode = run.blueprint.nodes.find(
      (n): n is WorkflowJoinNode => n.kind === "join" && n.nodeId === effect.nodeId,
    );
    if (!joinNode) return [];
    const { branches, workspacePath, baseManifest } = collectJoinBranchResults(run);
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
    return applyJoinDecision(wfStore, run, joinNode, decision);
  };

  const processWorkflowEffects = async (
    wfStore: WorkflowStore,
    wfQueue: WorkflowQueue,
    runId: string,
    initialEffects: readonly WorkflowEffect[],
  ): Promise<void> => {
    const pending = [...initialEffects];
    while (!isClosed()) {
      const effect = pending.shift();
      if (!effect) return;
      const run = store.transaction(() => wfStore.getById(runId), "BEGIN");
      if (!run || run.stoppedByUser || run.status === "cancelled") return;
      switch (effect.kind) {
        case "fork_snapshots":
          pending.push(...forkSnapshotsEffect(run, effect));
          break;
        case "dispatch_task_node":
          dispatchTaskNodeEffect(wfStore, wfQueue, run, effect);
          break;
        case "run_host_verify":
          pending.push(
            ...(await runHostVerifyGateEffect(wfStore, run, effect, wfQueue.signal(runId))),
          );
          break;
        case "evaluate_join":
          pending.push(...evaluateJoinEffect(wfStore, run, effect));
          break;
        case "promote_snapshot":
          if (!applyAutoPromoteEffect(wfStore, run, effect.snapshotId)) return;
          break;
        case "create_attention":
          createWorkflowAttention(run, {
            type: effect.attentionType,
            summary: effect.summary,
            ...(effect.branchKeys ? { candidateBranchKeys: effect.branchKeys } : {}),
          });
          break;
        case "silent_drop_run":
          finalizeRunStatusEffect(wfStore, run, "dropped");
          break;
        case "fail_run":
          finalizeRunStatusEffect(wfStore, run, "failed", {
            reason: effect.reason,
          });
          break;
        case "complete_run":
          finalizeRunStatusEffect(wfStore, run, "completed", {
            winningSnapshotId: effect.winningSnapshotId,
          });
          break;
        default:
          effect satisfies never;
      }
    }
  };

  const reconcileOrphanWaiting = (
    topicId?: string,
  ): {
    reconciledRunIds: string[];
    resolvedAttentionCount: number;
  } => {
    if (!workflows || !snapshots) {
      return { reconciledRunIds: [], resolvedAttentionCount: 0 };
    }
    const wfStore = workflows;
    const activeSnapshots = snapshots;
    return store.transaction(() => {
      const waiting = wfStore.listWaitingHuman(topicId);
      const ts = new Date().toISOString();
      const reconciledRunIds: string[] = [];
      let resolvedAttentionCount = 0;

      for (const run of waiting) {
        const branchSnaps = activeSnapshots
          .listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 })
          .filter((s) => s.id !== run.rootSnapshotId);
        if (branchSnaps.length === 0) continue;
        if (branchSnaps.some((s) => s.status !== "dropped")) continue;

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
        resolvedAttentionCount += resolveWorkflowAttention(store, run.topicId, run.id, "dismissed");
        saveRunTransition(wfStore, {
          runId: run.id,
          nodeStates: nextNodeStates,
          status: "cancelled",
          updatedAt: ts,
        });
        reconciledRunIds.push(run.id);
      }
      return { reconciledRunIds, resolvedAttentionCount };
    });
  };

  const runner: WorkflowRunner = {
    dispatch(input) {
      if (!workflows || !queue) return { status: 404, code: "topic_not_found" };
      const wfStore = workflows;
      const wfQueue = queue;
      const targetTopicId = input.topicId?.trim();
      if (!targetTopicId) return { status: 404, code: "topic_not_found" };
      const topic = store.transaction(() => store.getTopic(targetTopicId), "BEGIN");
      if (!topic) return { status: 404, code: "topic_not_found" };
      if (!topic.workspacePath) return { status: 404, code: "workspace_not_bound" };

      const resolved = resolveBlueprintFromInput(
        input,
        topic.workspacePath,
        topic.capabilityPackIds,
        env,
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
      if (!validation.ok) {
        return {
          status: 400,
          code: "invalid_request",
          errors: validation.errors,
        };
      }

      const trimmedBaseSnapId = input.baseSnapshotId?.trim();
      let baseManifest: WorkspaceManifest;
      let parentSnapshotId: string | null = null;
      let rootSandboxDir: string | null = null;
      const runId = randomUUID();
      const rootSnapId = randomUUID();
      const activeSnapshots = requireSnapshots(snapCtx);

      if (trimmedBaseSnapId) {
        const rawBase = store.transaction(
          () => activeSnapshots.getById(trimmedBaseSnapId),
          "BEGIN",
        );
        if (!rawBase || rawBase.topicId !== topic.id) {
          return { status: 404, code: "snapshot_not_found" };
        }
        if (rawBase.status === "dropped") {
          return { status: 409, code: "workflow_invalid_state" };
        }
        const refreshedBase = refreshSnapshotStateOp(snapCtx, rawBase.id);
        const effectiveBase = refreshedBase.ok ? refreshedBase.snapshot : rawBase;
        baseManifest = effectiveBase.headManifest;
        parentSnapshotId = effectiveBase.id;
        rootSandboxDir = materializeCowSandbox({
          workspacePath: topic.workspacePath,
          snapshotId: rootSnapId,
          baseManifest,
          sandboxRoot: env.DESK_SANDBOX_ROOT ?? null,
        }).sandboxDir;
      } else {
        baseManifest = snapshotBaselineBlobs(topic.workspacePath);
      }

      let created: { runRootId: string; summary: WorkflowRunSummary };
      try {
        created = store.transaction(() => {
          const effectiveParentId =
            parentSnapshotId ??
            activeSnapshots.ensureRootSnapshot({
              topicId: topic.id,
              baseManifest,
            }).id;
          const runRoot = activeSnapshots.forkSnapshot({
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
          wfStore.createRun({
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
            summary: wfStore.getSummaryById(runId) as WorkflowRunSummary,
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

      store.afterCommit(() => {
        emitUpdate("workflow_updated", { topicId: topic.id });
        runGuarded("workflow_start", () =>
          wfQueue.runs.withLock(runId, () =>
            processWorkflowEffects(wfStore, wfQueue, runId, initialEffects),
          ),
        );
      });
      return {
        status: 200,
        data: { workflowRun: created.summary, checkpointId: null },
      };
    },

    promoteBranch(input) {
      if (!workflows) return { status: 404, code: "workflow_not_found" };
      const wfStore = workflows;
      const activeSnapshots = requireSnapshots(snapCtx);
      const run = store.transaction(() => wfStore.getById(input.workflowRunId), "BEGIN");
      if (!run) return { status: 404, code: "workflow_not_found" };
      if (run.status !== "waiting_human") return { status: 409, code: "workflow_invalid_state" };

      const branchSnap = store.transaction(
        () =>
          activeSnapshots
            .listByTopic(run.topicId, { workflowRunId: run.id, limit: 200 })
            .find((s) => s.branchKey === input.branchKey && s.id !== run.rootSnapshotId) ?? null,
        "BEGIN",
      );
      if (!branchSnap) return { status: 404, code: "branch_not_found" };

      const { ancestorWaitingRunIds, ancestorLineageSnapshotIds } = store.transaction(() => {
        const chain = activeSnapshots.listAncestorChain(branchSnap.id);
        const runIds = new Set<string>();
        const snapIds = new Set<string>();
        for (const node of chain) {
          if (node.workflowRunId && node.workflowRunId !== run.id) {
            const ancRun = wfStore.getById(node.workflowRunId);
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

      const promo = promoteSnapshotOp(promoCtx, {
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
        store.transaction(() => {
          for (const ancSnapId of ancestorLineageSnapshotIds) {
            const existing = activeSnapshots.getById(ancSnapId);
            if (existing?.sandboxRelDir) ancestorSandboxDirs.push(existing.sandboxRelDir);
            activeSnapshots.markStatus(ancSnapId, "promoted", {
              clearSandboxRelDir: true,
            });
          }
          activeSnapshots.clearSnapshotBindings([...ancestorLineageSnapshotIds]);
        });
        teardownSandboxDirsSafe(ancestorSandboxDirs);
      }
      dropRunSnapshots(run, preserveIds);
      for (const ancRunId of ancestorWaitingRunIds) {
        const ancRun = store.transaction(() => wfStore.getById(ancRunId), "BEGIN");
        if (ancRun) dropRunSnapshots(ancRun, preserveIds);
      }
      const nowIso = new Date().toISOString();
      const summary = store.transaction(() => {
        resolveWorkflowAttention(store, run.topicId, run.id, "resolved");
        saveRunTransition(wfStore, {
          runId: run.id,
          status: "completed",
          mergedCheckpointId: promo.checkpoint.id,
          updatedAt: nowIso,
        });
        for (const ancRunId of ancestorWaitingRunIds) {
          resolveWorkflowAttention(store, run.topicId, ancRunId, "resolved");
          saveRunTransition(wfStore, {
            runId: ancRunId,
            status: "completed",
            mergedCheckpointId: promo.checkpoint.id,
            updatedAt: nowIso,
          });
        }
        return wfStore.getSummaryById(run.id) as WorkflowRunSummary;
      });
      emitUpdate("attention_updated", { topicId: run.topicId });
      emitUpdate("workflow_updated", { topicId: run.topicId });
      deliverBoundaryNotice(
        wfStore,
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
    },

    cancel(input) {
      if (!workflows) return { status: 404, code: "workflow_not_found" };
      const wfStore = workflows;
      const run = store.transaction(() => wfStore.getById(input.workflowRunId), "BEGIN");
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

      const lifecycleCtx = { store, snapshots, skillSessions, liveHandles };
      const summary = store.transaction(() => {
        for (const wid of workerIds) {
          transitionWorkerLifecycle(lifecycleCtx, wid, "workflow_cancel");
        }
        const targetThread = run.originSessionId ?? "secretary";
        for (const b of ["waiting_human", "completed", "failed"]) {
          store.mailbox.deleteParentNotice(targetThread, `workflow:${run.id}:${b}`);
          store.mailbox.deleteParentNotice("secretary", `workflow:${run.id}:${b}`);
        }
        resolveWorkflowAttention(store, run.topicId, run.id, "dismissed");
        saveRunTransition(wfStore, {
          runId: run.id,
          nodeStates: nextNodeStates,
          status: "cancelled",
          stoppedByUser: true,
          updatedAt: nowIso,
        });
        dropRunSnapshots(run);
        return wfStore.getSummaryById(run.id) as WorkflowRunSummary;
      });
      store.afterCommit(() => {
        emitUpdate("attention_updated", { topicId: run.topicId });
        emitUpdate("workflow_updated", { topicId: run.topicId });
      });
      return {
        status: 200,
        data: { workflowRun: summary, checkpointId: null },
      };
    },

    resume(input) {
      if (!workflows || !queue) return { status: 404, code: "workflow_not_found" };
      const wfStore = workflows;
      const wfQueue = queue;
      const activeSnapshots = requireSnapshots(snapCtx);
      const run = store.transaction(() => wfStore.getById(input.workflowRunId), "BEGIN");
      if (!run) return { status: 404, code: "workflow_not_found" };
      if (run.status !== "failed") return { status: 409, code: "workflow_not_failed" };
      const topic = store.transaction(() => store.getTopic(run.topicId), "BEGIN");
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
        const snap = ns.snapshotId ? activeSnapshots.getById(ns.snapshotId) : null;
        const effectiveSnapshotId =
          snap && snap.status !== "dropped" ? snap.id : run.rootSnapshotId;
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

      const summary = store.transaction(() => {
        saveRunTransition(wfStore, {
          runId: run.id,
          status: "running",
          stoppedByUser: false,
          nodeStates: nextStates,
          updatedAt: ts,
        });
        return wfStore.getSummaryById(run.id) as WorkflowRunSummary;
      });

      store.afterCommit(() => {
        emitUpdate("workflow_updated", { topicId: run.topicId });
        setImmediate(() =>
          runGuarded("workflow_resume", () =>
            wfQueue.runs.withLock(run.id, () =>
              processWorkflowEffects(wfStore, wfQueue, run.id, effectsToRun),
            ),
          ),
        );
      });
      return {
        status: 200,
        data: { workflowRun: summary, checkpointId: null },
      };
    },

    async handleWorkerTurnSettled(threadId, settledStatus) {
      if (!workflows || !queue) return;
      const wfStore = workflows;
      const wfQueue = queue;
      const initialRun = store.transaction(() => wfStore.findByWorkerThreadId(threadId), "BEGIN");
      if (initialRun?.status !== "running") return;

      await wfQueue.runs.withLock(initialRun.id, async () => {
        if (isClosed()) return;
        const run = store.transaction(() => wfStore.getById(initialRun.id), "BEGIN");
        if (run?.status !== "running") return;

        const runningState = Object.values(run.nodeStates).find(
          (ns) => ns.workerSessionId === threadId && ns.status === "running",
        );
        if (!runningState) return;

        const { receipt, reviewText } = store.transaction(() => {
          for (const attType of ["STALLED_OR_ERROR", "READY_FOR_REVIEW"] as const) {
            store.resolveOpenAttentionForWorker(threadId, attType, "dismissed");
          }
          const worker = store.getWorkerSession(threadId);
          const lastAssistant = store
            .listMessages(threadId)
            .filter((m) => m.author === "assistant")
            .at(-1)?.text;
          return {
            receipt: worker?.lastReceipt ?? null,
            reviewText: lastAssistant ?? worker?.lastReceipt?.summary ?? "",
          };
        });
        if (runningState.snapshotId) refreshSnapshotStateOp(snapCtx, runningState.snapshotId);

        const hasReviewLoop = run.blueprint.edges.some(
          (e) =>
            e.kind === "loop" &&
            e.fromNodeId === runningState.nodeId &&
            e.onCondition === "review_rejected",
        );
        const verdictParsed = hasReviewLoop
          ? WORKFLOW_PRESETS.parseCriticVerdict(reviewText)
          : null;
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
        store.transaction(() => {
          saveRunTransition(wfStore, {
            runId: run.id,
            nodeStates: adv.nodeStates,
            edgeBounces: adv.edgeBounces,
            status: adv.nextRunStatus,
            updatedAt: nowIso,
          });
        });
        emitUpdate("workflow_updated", {
          topicId: run.topicId,
          workerSessionId: threadId,
        });
        await processWorkflowEffects(wfStore, wfQueue, run.id, adv.effects);
      });
    },

    reconcileOrphanWaiting,

    reconcileOnStartup() {
      if (!workflows) return { handledWorkerIds: new Set(), sandboxDirs: [] };
      const wfStore = workflows;
      return store.transaction(() => {
        reconcileOrphanWaiting();
        const running = wfStore.listRunning();
        const handledWorkerIds = new Set<string>();
        const sandboxDirs: string[] = [];
        const ts = new Date().toISOString();

        for (const run of running) {
          for (const wid of collectRunWorkerIds(run)) {
            handledWorkerIds.add(wid);
            if (store.getWorkerSession(wid)) {
              transitionWorkerLifecycle({ store, snapshots }, wid, "workflow_startup_abort");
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
          saveRunTransition(wfStore, {
            runId: run.id,
            nodeStates: nextNodeStates,
            status: "failed",
            updatedAt: ts,
          });
        }
        return { handledWorkerIds, sandboxDirs };
      });
    },

    close() {
      if (queue) queue.close();
    },
  };
  return Object.freeze(runner);
}
