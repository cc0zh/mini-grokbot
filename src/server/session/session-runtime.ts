import type { AgentType, SnapshotSandboxMode } from "../../shared/agent-primitives.js";
import type { DeskResolveAttentionDecision } from "../../shared/attention-protocol.js";
import type {
  CreateTopicBody,
  DeskCreateSessionBody,
  DeskDiscardForkResponse,
  DeskForkCheckpointResponse,
  DeskPromoteForkResponse,
  DeskResolveAttentionResponse,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  SecretaryRewindResult,
  SessionHandoffResult,
  SessionResetResult,
  StageLoopView,
  UpdateTopicBody,
} from "../../shared/http.js";
import {
  deskCreateScheduleBodySchema,
  type ScheduleChange,
} from "../../shared/schedule-protocol.js";
import {
  type Message,
  type SessionKind,
  type TaskMeta,
  TodoPolicy,
  type Topic,
  type VerificationStatus,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import type {
  Checkpoint,
  CheckpointKind,
  DeskSnapshotFileDiffResponse,
  deskRewindCheckpointPreviewSchema,
  FileExplainEntry,
  ForkPromoteStrategy,
  RewindCheckpointMode,
} from "../../shared/workspace-protocol.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import { isScriptExecTool } from "../infra/exec-argv.js";
import { ImagePolicy } from "../infra/image-policy.js";
import {
  abortLiveHandleFromLifecycle,
  LiveHandleRegistry,
  type ScopedLiveHandles,
} from "../infra/live-handles.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { type Clock, systemClock, type UnrefTimer } from "../infra/timers.js";
import type { TraceStore } from "../infra/trace-store.js";
import {
  type CowReadonlyMount,
  diffManifests,
  type WorkspaceManifestEntry,
} from "../infra/workspace-manifest.js";
import type { MemoryStore } from "../memory/memory.js";
import type {
  NormalizedDispatchWorkerInput,
  ToolHandlerInputMap,
  TypedToolHandlerMap,
} from "../tools/tool-core.js";
import {
  insertCheckpoint,
  listRecentCheckpointSummariesForRelay,
  prepareCheckpointDiffAssets,
  snapshotBaselineBlobs,
} from "../workspace/checkpoints.js";
import type { SnapshotStore } from "../workspace/snapshots.js";
import { isBoundWorkspaceDir, scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { createDeskOperations, dispatchWorker } from "./desk-operations.js";
import {
  createSessionCheckpointOperations,
  settleForkedCoworkerTurnOp,
} from "./session-checkpoints.js";
import { DispatchPolicy, FailurePolicy, sessionEnvironment } from "./session-policies.js";
import { formatDeskDispatchEnvelope } from "./session-prompts.js";
import {
  extractAskRelayFromEvidence,
  extractHumanAskEscalationFromEvidence,
  handleReplyWorkerAskOp,
  handleWorkerAskOp,
  inspectReceiptForActor,
  prepareFailureEmpiricalEvidence,
  prepareTurnEmpiricalEvidence,
  ReceiptSynthesisPolicy,
  resolveEmpiricalSettlementOutcome,
  resolveTurnParentNotice,
  sessionActivityOp,
  sessionReadOp,
  sessionStatsOp,
} from "./session-settlement.js";
import {
  type FrozenSkillCatalog,
  SkillPolicy,
  type SkillSessionManager,
} from "./session-skills.js";
import { getSnapshotFileDiffOp } from "./session-snapshots.js";
import { isMessageExcludedByRewind, type SessionStore } from "./session-store.js";
import {
  bindRoleSpec,
  createSessionTurnEngine,
  type EngineTurnDescriptor,
  type PreparedRoleTurn,
  type RoleSpec,
  type RoleSpecCore,
  type SessionTurnEngine,
  type SessionTurnEngineHooks,
  type TranslatedRoleTurn,
} from "./session-turn-engine.js";
import type {
  AgentTurnDriver,
  CollectedSessionContextData,
  DataTurnRuntimeHooks,
  DeskUpdateTaskMetaBody,
  DispatchedWorkerRecord,
  EmpiricalTurnEvidence,
  SessionEnvironment,
  TurnToolBindingSpec,
  TurnToolBindingTurnMeta,
} from "./session-types.js";
import {
  createSubagentOperations,
  ScoutHandoff,
  type ScoutHandoffTopicAllowance,
} from "./subagent-operations.js";
import {
  admitHumanMessage,
  dismissCoworkerOp,
  enqueueParentNotice,
  getWorkerReceipt,
  reconcileOrphansOnStartupOp,
  recordWorkerReceipt,
  steerWorkerOp,
  stopWorkerOp,
  touchTopicFocusLease,
  transitionWorkerLifecycle,
} from "./worker-lifecycle.js";

const DEFAULT_POLL_MS = 15_000;
const DEFAULT_STALL_MS = 120_000;

class TaskWatchdog {
  private timer: UnrefTimer | null = null;
  private closed = false;
  private running = false;

  constructor(
    private readonly deps: {
      readonly store: SessionStore;
      readonly liveHandles: ScopedLiveHandles;
      readonly emitUpdate: DeskEventBus["emitUpdate"];
      isClosed?(): boolean;
      drainMailbox(targetThreadId?: string): void;
    },
    private readonly options?: { pollIntervalMs?: number; stallThresholdMs?: number },
    private readonly clock: Clock = systemClock,
  ) {}

  start(): void {
    if (this.closed || this.timer) return;
    const pollMs = Math.max(500, this.options?.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.timer = this.clock.interval(this.tick.bind(this), pollMs);
  }

  private tick(nowMs = this.clock.nowMs()): void {
    if (this.closed || this.running) return;
    this.running = true;
    try {
      const { store, liveHandles, emitUpdate } = this.deps;
      const staleBeforeIso = new Date(
        nowMs - Math.max(1_000, this.options?.stallThresholdMs ?? DEFAULT_STALL_MS),
      ).toISOString();

      for (const item of store.transaction(
        store.tasks.listUndeliveredCompleted.bind(store.tasks),
        "BEGIN",
      )) {
        if (liveHandles.has(item.taskId)) continue;
        const targetParentId = item.originSessionId ?? "secretary";
        const alreadyQueued = store.transaction(
          () => store.mailbox.getParentNoticeMeta(targetParentId, `worker:${item.taskId}`) !== null,
          "BEGIN",
        );
        if (alreadyQueued) continue;
        const topic = store.transaction(() => store.getTopic(item.topicId), "BEGIN");
        if (!topic) continue;
        enqueueParentNotice(this.deps, `worker:${item.taskId}`, {
          kind: "worker_done",
          wakeSecretary: true,
          targetSessionId: targetParentId,
          topicId: topic.id,
          topicTitle: topic.title,
          workerSessionId: item.taskId,
          workerName: item.taskName,
          summary: item.summary,
          blocker: null,
          timestamp: new Date(nowMs).toISOString(),
        });
        store.transaction(() => store.tasks.setUndeliveredCompletion(item.taskId, false));
      }

      for (const candidate of store.transaction(
        () => store.tasks.listStalledCandidates(staleBeforeIso),
        "BEGIN",
      )) {
        const activeRun = store.transaction(
          () => store.getActiveRunInfo(candidate.taskId),
          "BEGIN",
        );
        if (
          liveHandles.has(candidate.taskId) ||
          (activeRun?.activeExecCount ?? 0) > 0 ||
          activeRun?.ownerKind === "human"
        ) {
          continue;
        }
        const topic = store.transaction(() => store.getTopic(candidate.topicId), "BEGIN");
        if (!topic) continue;
        const summary = `巡检发现任务「${candidate.taskName}」长时间无心跳响应，已标记为停滞等待处理。`;
        const receipt = workerReceiptSchema.parse({
          status: "stalled",
          summary,
          blocker: "heartbeat_stalled",
        });
        let attentionItemId: string | null = null;
        store.transaction(() => {
          transitionWorkerLifecycle({ store }, candidate.taskId, "watchdog_stall");
          const recorded = recordWorkerReceipt(store, candidate.taskId, receipt, {
            emitAttention: true,
            extraPayload: { blocker: "heartbeat_stalled" },
          });
          attentionItemId = recorded?.attentionItem?.id ?? null;
        });
        store.afterCommit(() => {
          enqueueParentNotice(this.deps, `worker:${candidate.taskId}`, {
            kind: "worker_stalled",
            wakeSecretary: true,
            targetSessionId: candidate.originSessionId ?? "secretary",
            topicId: topic.id,
            topicTitle: topic.title,
            workerSessionId: candidate.taskId,
            workerName: candidate.taskName,
            summary,
            blocker: "heartbeat_stalled",
            retryBudget: 0,
            timestamp: new Date(nowMs).toISOString(),
          });
          emitUpdate("attention_updated", {
            topicId: topic.id,
            threadId: candidate.taskId,
            workerSessionId: candidate.taskId,
            attentionItemId,
          });
        });
      }
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.closed = true;
    this.timer?.clear();
    this.timer = null;
  }
}

function formatTodosSignature(
  todos:
    | ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly text: string;
      }>
    | undefined,
): string {
  if (!todos || todos.length === 0) return "";
  return todos.map((t) => `${t.id}:${t.status}:${t.text}`).join("\n");
}

function resolveInitialUnfinishedTodosSig(
  sessionKind: string,
  clearedCompletedTodos: boolean,
  todos:
    | ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly text: string;
      }>
    | undefined,
): string {
  if (sessionKind !== "coworker" || clearedCompletedTodos) return "";
  return formatTodosSignature(todos);
}

function clearUntouchedStaleTodosOnSettle(params: {
  readonly store: SessionStore;
  readonly workerId: string;
  readonly sessionKind: string;
  readonly initialUnfinishedSignature: string;
  readonly askRequest: unknown;
  readonly receiptStatus: string | undefined;
  readonly inSessionFollowUp: unknown;
}): void {
  if (params.sessionKind !== "coworker" || !params.initialUnfinishedSignature) return;
  if (params.askRequest || params.receiptStatus === "waiting_user" || params.inSessionFollowUp) {
    return;
  }
  const currentTodos = params.store.tasks.get(params.workerId)?.todos;
  if (
    currentTodos &&
    currentTodos.length > 0 &&
    formatTodosSignature(currentTodos) === params.initialUnfinishedSignature
  ) {
    params.store.tasks.update([], params.workerId, { todos: [] });
  }
}

function inferReceiptVerificationStatus(receipt: WorkerReceipt): VerificationStatus {
  if (receipt.verificationStatus) return receipt.verificationStatus;
  if (receipt.unverified) return "unverified";
  if (receipt.verification) {
    return /(?:未通过|: failed\b|: timeout\b|: blocked\b)/i.test(receipt.verification)
      ? "failed"
      : "passed";
  }
  return "unverified";
}

function resolveMergedUnverifiedReason(
  receipt: WorkerReceipt,
  verificationStatus: VerificationStatus,
  mergedFiles: readonly string[],
): string | undefined {
  if (verificationStatus === "passed") return undefined;
  if (verificationStatus === "failed") {
    return receipt.unverified ?? receipt.verification ?? "最近验证未通过";
  }
  return receipt.unverified ?? (mergedFiles.length > 0 ? "未运行项目脚本验证" : undefined);
}

function mergeEnrichedReceipt(receipt: WorkerReceipt, diffPaths: readonly string[]): WorkerReceipt {
  const mergedFiles = [...new Set([...(receipt.changedFiles ?? []), ...diffPaths])]
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p.length <= 260 && !p.includes("\0"))
    .slice(0, 32);
  const verificationStatus = inferReceiptVerificationStatus(receipt);
  const unverified = resolveMergedUnverifiedReason(receipt, verificationStatus, mergedFiles);
  const treeVerified =
    verificationStatus === "passed"
      ? receipt.treeVerified
      : receipt.treeVerified !== undefined || unverified
        ? false
        : undefined;
  return workerReceiptSchema.parse({
    status: receipt.status,
    summary: receipt.summary,
    ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
    ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
    ...(mergedFiles.length > 0 ? { changedFiles: mergedFiles } : {}),
    ...(receipt.verification ? { verification: receipt.verification } : {}),
    verificationStatus,
    ...(treeVerified !== undefined ? { treeVerified } : {}),
    ...(treeVerified === true && receipt.verifiedTreeSha256
      ? { verifiedTreeSha256: receipt.verifiedTreeSha256 }
      : {}),
    ...(unverified ? { unverified } : {}),
  });
}

type PreparedTaskCompletion = {
  readonly guardedRunning: boolean;
  readonly staleEpoch?: boolean;
  readonly preparedCheckpoint: Checkpoint | null;
  readonly enrichedReceipt: WorkerReceipt;
  readonly markDone: boolean;
};

function scopeManifestForSiblingWorkers(params: {
  baselineManifest: Record<string, WorkspaceManifestEntry>;
  currentManifest: Record<string, WorkspaceManifestEntry>;
  trackedFiles: readonly string[];
  siblingActiveCount: number;
  ranProjectScript: boolean;
}): { effectiveCurrentManifest: Record<string, WorkspaceManifestEntry>; concurrencyNote: string } {
  if (params.siblingActiveCount <= 0) {
    return { effectiveCurrentManifest: params.currentManifest, concurrencyNote: "" };
  }
  const trackedPaths = new Set(params.trackedFiles);
  if (trackedPaths.size > 0 && !params.ranProjectScript) {
    const scoped: Record<string, WorkspaceManifestEntry> = { ...params.baselineManifest };
    for (const relPath of trackedPaths) {
      const nextEntry = params.currentManifest[relPath];
      if (nextEntry) scoped[relPath] = nextEntry;
      else delete scoped[relPath];
    }
    return { effectiveCurrentManifest: scoped, concurrencyNote: "" };
  }
  const hasDiff = diffManifests(params.baselineManifest, params.currentManifest).length > 0;
  return {
    effectiveCurrentManifest: params.currentManifest,
    concurrencyNote: hasDiff
      ? `\n[并发写入提示：同主题有 ${params.siblingActiveCount} 个并行 Worker 正在运行，工作区差异可能包含并发修改]`
      : "",
  };
}

function prepareTaskCompletionCheckpoint(
  ctx: {
    readonly store: SessionStore;
  },
  input: {
    worker: WorkerSession;
    topic: Topic;
    baselineManifest: Record<string, WorkspaceManifestEntry>;
    currentManifest?: Record<string, WorkspaceManifestEntry> | null;
    receipt: WorkerReceipt;
    task: string;
    replyText: string;
    kind?: CheckpointKind;
    expectedEpoch?: number;
    markDone?: boolean;
    ranProjectScript?: boolean;
  },
): PreparedTaskCompletion {
  if (input.worker.depth >= 2) {
    return {
      guardedRunning: false,
      preparedCheckpoint: null,
      enrichedReceipt: input.receipt,
      markDone: false,
    };
  }
  if (input.expectedEpoch !== undefined) {
    const epochValid = ctx.store.transaction(
      () => ctx.store.mailbox.isThreadEpochCurrent(input.worker.id, input.expectedEpoch as number),
      "BEGIN",
    );
    if (!epochValid) {
      return {
        guardedRunning: false,
        staleEpoch: true,
        preparedCheckpoint: null,
        enrichedReceipt: input.receipt,
        markDone: false,
      };
    }
  }

  const meta = ctx.store.transaction(() => ctx.store.tasks.get(input.worker.id), "BEGIN");
  const activeRun = ctx.store.transaction(
    () => ctx.store.getActiveRunInfo(input.worker.id),
    "BEGIN",
  );
  if ((activeRun?.activeExecCount ?? 0) > 0) {
    return {
      guardedRunning: true,
      preparedCheckpoint: null,
      enrichedReceipt: input.receipt,
      markDone: false,
    };
  }

  const effectiveKind = input.kind ?? "task_complete";
  const currentManifest =
    input.currentManifest ??
    (isBoundWorkspaceDir(input.topic.workspacePath)
      ? scanWorkspaceManifest(input.topic.workspacePath)
      : {});
  const siblingActiveCount = ctx.store.transaction(
    () =>
      ctx.store
        .listWorkerSessions(input.topic.id)
        .filter(
          (w) =>
            w.id !== input.worker.id &&
            (w.workerState === "running" || Boolean(ctx.store.getActiveRunId(w.id))),
        ).length,
    "BEGIN",
  );
  const { effectiveCurrentManifest, concurrencyNote } = scopeManifestForSiblingWorkers({
    baselineManifest: input.baselineManifest,
    currentManifest,
    trackedFiles: input.receipt.changedFiles ?? [],
    siblingActiveCount,
    ranProjectScript: Boolean(input.ranProjectScript),
  });
  const changedFiles = diffManifests(input.baselineManifest, effectiveCurrentManifest);
  const enrichedReceipt = mergeEnrichedReceipt(
    input.receipt,
    changedFiles.map((f) => f.path),
  );
  const markDone = input.markDone ?? input.receipt.status === "done";

  if (
    !isBoundWorkspaceDir(input.topic.workspacePath) ||
    (effectiveKind === "task_complete" && changedFiles.length === 0)
  ) {
    return {
      guardedRunning: false,
      preparedCheckpoint: null,
      enrichedReceipt,
      markDone,
    };
  }

  const messages = ctx.store.transaction(
    () =>
      ctx.store
        .listMessages(input.worker.id)
        .filter((m) => !isMessageExcludedByRewind(m.id, meta?.rewoundMessageGroups)),
    "BEGIN",
  );

  const preparedCheckpoint = prepareCheckpointDiffAssets({
    topicId: input.topic.id,
    workspacePath: input.topic.workspacePath,
    baselineManifest: input.baselineManifest,
    currentManifest: effectiveCurrentManifest,
    taskId: input.worker.id,
    parentSessionId: meta?.originSessionId ?? input.worker.parentThreadId,
    originMessageId: meta?.originMessageId ?? null,
    stage: meta?.stage ?? null,
    kind: effectiveKind,
    intentSummary: enrichedReceipt.summary,
    decisionNotes: `${input.replyText.slice(0, 600)}${concurrencyNote}`,
    transcript: {
      task: input.task,
      replyText: input.replyText,
      messages,
    },
  });

  return {
    guardedRunning: false,
    preparedCheckpoint,
    enrichedReceipt,
    markDone,
  };
}

function commitPreparedTaskCompletion(
  ctx: {
    readonly store: SessionStore;
  },
  input: {
    workerId: string;
    topic: Topic;
    prepared: PreparedTaskCompletion;
  },
): { checkpoint: Checkpoint | null; needsMirrorSync: boolean } {
  const { prepared } = input;
  const worker = ctx.store.getWorkerSession(input.workerId);
  if (worker && worker.depth >= 2) {
    return { checkpoint: null, needsMirrorSync: false };
  }
  if (!prepared.preparedCheckpoint) {
    if (prepared.markDone) {
      ctx.store.tasks.update([], input.workerId, {
        markDone: true,
        note: prepared.enrichedReceipt.summary,
      });
    }
    return { checkpoint: null, needsMirrorSync: false };
  }

  const cp = insertCheckpoint(ctx.store.executor.db, prepared.preparedCheckpoint);
  ctx.store.tasks.update([], input.workerId, {
    checkpointId: cp.id,
    ...(prepared.markDone ? { markDone: true } : {}),
    note: prepared.enrichedReceipt.summary,
  });
  return { checkpoint: cp, needsMirrorSync: false };
}

function withFencedTurn<T, R>(
  store: SessionStore,
  fence: EpochFenceToken,
  onCommit: () => T,
  onStale: R,
): T | R {
  const fenced = store.fencedTransaction(fence, onCommit);
  return fenced.committed ? fenced.value : onStale;
}

type SessionWorkflowLookupRun = {
  readonly id: string;
  readonly nodeStates: Readonly<
    Record<
      string,
      {
        readonly nodeId: string;
        readonly workerSessionId: string | null;
        readonly status: string;
      }
    >
  >;
  readonly blueprint: {
    readonly nodes: ReadonlyArray<{
      readonly nodeId: string;
      readonly kind: string;
      readonly sandboxMode?: SnapshotSandboxMode | undefined;
      readonly writeScope?: readonly string[] | undefined;
      readonly skills?: readonly string[] | undefined;
    }>;
  };
};

type SessionWorkflowStoreView = {
  listSummariesByTopic(topicId: string, limit?: number): readonly WorkflowRunSummary[];
  getById(runId: string): SessionWorkflowLookupRun | null;
  findByWorkerThreadId(threadId: string): SessionWorkflowLookupRun | null;
  isUpstreamThread(params: {
    readonly runId: string;
    readonly topicId: string;
    readonly actorThreadId: string;
    readonly ownerThreadId: string;
    readonly actorNodeId: string | null;
  }): boolean;
};

type SessionScheduleStoreView = {
  list(topicId?: string): DeskSnapshot["schedules"];
  change(
    deps: { readonly store: SessionStore; readonly emitUpdate: DeskEventBus["emitUpdate"] },
    command: ScheduleChange,
  ):
    | { status: 201; data: DeskSnapshot["schedules"][number] }
    | {
        status: 200;
        data: DeskSnapshot["schedules"][number] | { deleted: true; scheduleId: string };
      }
    | { status: 404 | 409; code: string };
};

type SessionWorkflowController = {
  dispatch(
    input: ToolHandlerInputMap["dispatch_workflow"] & {
      readonly originSessionId?: string | null | undefined;
      readonly originMessageId?: string | null | undefined;
      readonly triggerSource?: "manual" | "secretary" | "schedule" | undefined;
      readonly inheritedSkills?: readonly string[] | undefined;
    },
  ):
    | { status: 200; data: { workflowRun: WorkflowRunSummary; checkpointId: null } }
    | { status: 400; code: "invalid_request"; errors?: readonly unknown[] }
    | {
        status: 404;
        code: "topic_not_found" | "workspace_not_bound" | "snapshot_not_found";
      }
    | { status: 409; code: "workflow_invalid_state" };
  cancel(input: {
    workflowRunId: string;
  }):
    | { status: 200; data: { workflowRun: WorkflowRunSummary; checkpointId: null } }
    | { status: 404; code: "workflow_not_found" };
  resume(input: {
    workflowRunId: string;
  }):
    | { status: 200; data: { workflowRun: WorkflowRunSummary; checkpointId: null } }
    | { status: 404; code: "workflow_not_found" | "topic_not_found" | "workspace_not_bound" }
    | { status: 409; code: "workflow_not_failed" | "no_resumable_nodes" };
  handleWorkerTurnSettled(threadId: string, settledStatus: string): Promise<void>;
  reconcileOrphanWaiting(topicId?: string): {
    readonly reconciledRunIds: readonly string[];
    readonly resolvedAttentionCount: number;
  };
  reconcileOnStartup(): {
    readonly handledWorkerIds: ReadonlySet<string>;
    readonly sandboxDirs: readonly string[];
  };
  close(): void;
};

const NOOP_WORKFLOW_CONTROLLER: SessionWorkflowController = Object.freeze({
  dispatch: () => ({ status: 409 as const, code: "workflow_invalid_state" as const }),
  cancel: () => ({ status: 404 as const, code: "workflow_not_found" as const }),
  resume: () => ({ status: 404 as const, code: "workflow_not_found" as const }),
  handleWorkerTurnSettled: async () => {},
  reconcileOrphanWaiting: () => ({ reconciledRunIds: [], resolvedAttentionCount: 0 }),
  reconcileOnStartup: () => ({ handledWorkerIds: new Set<string>(), sandboxDirs: [] }),
  close: () => {},
});

function bindScheduleTool(
  store: SessionStore,
  schedules: SessionScheduleStoreView | undefined,
  emitUpdate: DeskEventBus["emitUpdate"],
) {
  return (turnFence: EpochFenceToken, args: ToolHandlerInputMap["manage_schedule"]) => {
    if (!schedules) return { ok: false, code: "unavailable" };
    if (args.action === "list") return { ok: true, schedules: schedules.list(args.topicId) };
    let command: ScheduleChange;
    if (args.action === "create") {
      const { action, scheduleId: _, ...body } = args;
      const parsed = deskCreateScheduleBodySchema.safeParse(body);
      if (!parsed.success) return { ok: false, code: "invalid_request" };
      command = { action, ...parsed.data };
    } else {
      if (!args.scheduleId) return { ok: false, code: "invalid_request" };
      command = { action: args.action, scheduleId: args.scheduleId };
    }
    return withFencedTurn(
      store,
      turnFence,
      () => {
        const res = schedules.change({ store, emitUpdate }, command);
        if ("code" in res) return { ok: false, code: res.code };
        return "deleted" in res.data
          ? { ok: true, deleted: true }
          : { ok: true, schedule: res.data };
      },
      { ok: false, code: "stale_epoch" },
    );
  };
}

function buildControlDispatchInput(
  hasAttachment: ((sha256: string) => boolean) | undefined,
  turn: TurnToolBindingTurnMeta,
  turnExplicitSkills: readonly string[],
  args: NormalizedDispatchWorkerInput,
  handoff: ScoutHandoffTopicAllowance | null,
) {
  const mergedSkills = SkillPolicy.mergeSkillNames(turnExplicitSkills, args.skills);
  const validAttachments = ImagePolicy.filterValidCasAttachments(args.attachments, (sha) =>
    Boolean(hasAttachment?.(sha)),
  );
  const effectivePrompt = ImagePolicy.composeTextWithAttachments(
    args.prompt ?? args.task,
    validAttachments,
  );
  const effectiveTask = ImagePolicy.composeTextWithAttachments(args.task, validAttachments);
  const extraPayload =
    mergedSkills.length > 0
      ? { ...args.extraPayload, skills: [...mergedSkills] }
      : args.extraPayload;
  const resolvedOriginMsgId =
    args.originMessageId ?? handoff?.originMessageId ?? turn.inputMessageId;
  const input: Parameters<typeof dispatchWorker>[1] = {
    topicId: args.topicId,
    ...(args.brief ? { brief: args.brief } : {}),
    prompt: effectivePrompt,
    task: effectiveTask,
    ...(args.requiresApproval !== undefined ? { requiresApproval: args.requiresApproval } : {}),
    ...(args.workerSessionId ? { workerSessionId: args.workerSessionId } : {}),
    ...(args.agentType ? { agentType: args.agentType } : {}),
    ...(args.lifecycleMode ? { lifecycleMode: args.lifecycleMode } : {}),
    ...(args.stage ? { stage: args.stage } : {}),
    originSessionId: args.originSessionId ?? turn.threadId,
    ...(resolvedOriginMsgId ? { originMessageId: resolvedOriginMsgId } : {}),
    originText: args.originText ?? handoff?.originText ?? turn.inputText,
    ...(extraPayload ? { extraPayload } : {}),
    requestedBy: "secretary",
  };
  return { input, mergedSkills, effectivePrompt };
}

interface ControlPlaneTurnGate {
  readonly allowDispatch: boolean;
  readonly actorTopicId?: string | null | undefined;
  readonly dispatchedWorkers: DispatchedWorkerRecord[];
  readonly allowedCallbackWorkerIds?: ReadonlySet<string> | null | undefined;
  readonly allowedHandoffTopics?:
    | ReadonlyMap<string, ScoutHandoffTopicAllowance>
    | null
    | undefined;
  onHandoffCardCleared?(): void;
  onDispatchAcceptedInTx?(workerSessionId: string): void;
}

function collectActiveControlWorkspaceRoots(
  topics: readonly Topic[],
  preferredTopicId: string | null,
): string[] {
  const active = topics.filter((t) => !t.archivedAt && Boolean(t.workspacePath));
  const preferred = preferredTopicId ? active.find((t) => t.id === preferredTopicId) : undefined;
  const rest = active
    .filter((t) => t.id !== preferred?.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const topic of preferred ? [preferred, ...rest] : rest) {
    if (topic.workspacePath && !seen.has(topic.workspacePath)) {
      seen.add(topic.workspacePath);
      roots.push(topic.workspacePath);
    }
  }
  return roots;
}

function excludeCurrentTurnInputMessage(
  rawMsgs: readonly Message[],
  turn: Pick<EngineTurnDescriptor, "inputMessageId" | "inputText">,
): readonly Message[] {
  if (turn.inputMessageId) return rawMsgs.filter((m) => m.id !== turn.inputMessageId);
  const last = rawMsgs.at(-1);
  return last && last.author === "user" && last.text === turn.inputText
    ? rawMsgs.slice(0, -1)
    : rawMsgs;
}

function resolveTopLevelHumanAskFields(
  worker: WorkerSession,
  workflowRunId: string | null,
  effectiveAsk: EmpiricalTurnEvidence["askRequest"],
): Pick<TranslatedRoleTurn, "humanAskEscalation"> {
  if (worker.depth >= 2 || workflowRunId) return {};
  const humanAskEscalation = extractHumanAskEscalationFromEvidence(effectiveAsk);
  return humanAskEscalation ? { humanAskEscalation } : {};
}

function buildDataTurnToolSpec(
  topic: Topic,
  worker: WorkerSession,
  executionRootDir: string | null,
  readonlyMounts: readonly CowReadonlyMount[] | undefined,
  sandboxMode: SnapshotSandboxMode | undefined,
  workflowRunId: string | null,
  workflowNodeId: string | null,
  writeScope: readonly string[] | null,
  dataTools: { toolHandlers: TypedToolHandlerMap; hooks: DataTurnRuntimeHooks },
  activatedGlobalSkillDirs?: Set<string>,
): TurnToolBindingSpec {
  return {
    plane: "data",
    sessionKind: worker.sessionKind,
    agentType: worker.agentType,
    workflowRunId,
    workflowNodeId,
    ...(writeScope ? { writeScope } : {}),
    topic,
    toolHandlers: dataTools.toolHandlers,
    executionRootDir,
    ...(readonlyMounts ? { readonlyMounts } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    callerDepth: worker.depth,
    ...(worker.allowedPacks !== null ? { allowedPacks: worker.allowedPacks } : {}),
    ...(activatedGlobalSkillDirs ? { activatedGlobalSkillDirs } : {}),
    ...dataTools.hooks,
  };
}

type SessionRoleFactoryOptions = {
  readonly clock?: Clock | undefined;
  readonly defer?: ((task: () => void) => void) | undefined;
  readonly store: SessionStore;
  readonly events: DeskEventBus;
  readonly env?: SessionEnvironment | NodeJS.ProcessEnv | undefined;
  readonly liveHandles: LiveHandleRegistry;
  readonly globalMemoryDir?: string | null | undefined;
  readonly defaultWorkspacesDir?: string | null | undefined;
  readonly snapshots?: SnapshotStore | undefined;
  readonly workflows?: SessionWorkflowStoreView | undefined;
  readonly createWorkflowController?:
    | ((
        hooks: Pick<
          SessionTurnEngineHooks,
          "isClosed" | "drainMailbox" | "runGuarded" | "spawnDelegatedTurn"
        >,
      ) => SessionWorkflowController)
    | undefined;
  readonly memory?: MemoryStore | undefined;
  readonly schedules?: SessionScheduleStoreView | undefined;
  readonly skillSessions: SkillSessionManager;
  readonly hasAttachment?: ((sha256: string) => boolean) | undefined;
};

function createSessionRoleFactory(options: SessionRoleFactoryOptions) {
  const {
    store,
    memory,
    workflows,
    schedules,
    hasAttachment,
    createWorkflowController,
    defer = setImmediate,
    clock = systemClock,
  } = options;
  const cleanEnv = sessionEnvironment((options.env ?? {}) as NodeJS.ProcessEnv);
  const { events, liveHandles, skillSessions } = options;
  const snapshots = options.snapshots;
  const globalMemoryDir = options.globalMemoryDir ?? null;
  const defaultWorkspacesDir = options.defaultWorkspacesDir ?? null;

  let boundDeskOps: ReturnType<typeof createDeskOperations> | null = null;
  let boundCheckpointOps: ReturnType<typeof createSessionCheckpointOperations> | null = null;
  let boundWorkflowRunner: SessionWorkflowController | null = null;
  let boundSettleTurn: ((threadId: string, status: string) => Promise<void>) | null = null;

  function createRoles(hooks: SessionTurnEngineHooks): Readonly<Record<SessionKind, RoleSpec>> {
    const { emitUpdate } = hooks;
    const memDeps = { store, globalMemoryDir, emitUpdate };
    const lifecycleDeps = { store, liveHandles, skillSessions, snapshots, emitUpdate };
    const manageSchedule = bindScheduleTool(store, schedules, emitUpdate);
    const isUpstreamThread = (q: Parameters<SessionWorkflowStoreView["isUpstreamThread"]>[0]) =>
      workflows?.isUpstreamThread(q) ?? false;
    const workflowRunner = createWorkflowController
      ? createWorkflowController({
          isClosed: hooks.isClosed,
          drainMailbox: hooks.drainMailbox,
          runGuarded: hooks.runGuarded,
          spawnDelegatedTurn: hooks.spawnDelegatedTurn,
        })
      : NOOP_WORKFLOW_CONTROLLER;
    const subagents = createSubagentOperations({
      defer,
      store,
      env: cleanEnv,
      liveHandles,
      emitUpdate,
      snapshots,
      skillSessions,
      workflows,
      isClosed: hooks.isClosed,
      drainMailbox: hooks.drainMailbox,
      runGuarded: hooks.runGuarded,
      spawnDelegatedTurn: hooks.spawnDelegatedTurn,
    });
    const deskOps = createDeskOperations({
      store,
      events,
      emitUpdate,
      env: cleanEnv,
      defaultWorkspacesDir,
      memory,
      workflows,
      schedules,
      snapshots,
      skillSessions,
      isClosed: hooks.isClosed,
      drainMailbox: hooks.drainMailbox,
      runGuarded: hooks.runGuarded,
      spawnDelegatedTurn: hooks.spawnDelegatedTurn,
    });
    const checkpointOps = createSessionCheckpointOperations({
      store,
      emitUpdate,
      env: cleanEnv,
      globalMemoryDir,
      liveHandles,
      memory,
      getWorkflowController: () => boundWorkflowRunner,
      snapshots,
      skillSessions,
      isClosed: hooks.isClosed,
      drainMailbox: hooks.drainMailbox,
      runGuarded: hooks.runGuarded,
      spawnDelegatedTurn: hooks.spawnDelegatedTurn,
    });
    boundDeskOps = deskOps;
    boundCheckpointOps = checkpointOps;
    boundWorkflowRunner = workflowRunner;
    boundSettleTurn = async (threadId, status) => {
      const handledBySubagent = await subagents.settleSubagentTurn(threadId, status);
      if (handledBySubagent) return;
      if (snapshots) settleForkedCoworkerTurnOp({ store, snapshots }, threadId);
      await workflowRunner.handleWorkerTurnSettled(threadId, status);
    };

    const transcriptHandlers = (threadId: string) => {
      const transcript = store.sessions.transcript(threadId);
      return {
        conversation_search: transcript.search,
        conversation_read: transcript.read,
      } satisfies TypedToolHandlerMap;
    };

    const createControlTools = (
      turn: TurnToolBindingTurnMeta,
      gate: ControlPlaneTurnGate,
    ): TypedToolHandlerMap => {
      const { turnFence } = turn;
      const actorTopicId = gate.actorTopicId ?? null;
      const allowedCallbackWorkerIds = gate.allowedCallbackWorkerIds ?? null;
      const allowedHandoffTopics = gate.allowedHandoffTopics ?? null;
      const turnExplicitSkills = SkillPolicy.parseLeadingSkillInvocations(
        turn.inputText,
      ).skillNames;
      const consumedHandoffTopics = new Set<string>();
      const message =
        "Worker 已异步启动。请立即结束当前回合，等待异步回传，不要在本回合轮询该会话。";
      const pollingNotice = (workerSessionId: string) =>
        gate.dispatchedWorkers.some((record) => record.workerSessionId === workerSessionId)
          ? { ok: true, code: "await_worker_callback", workerSessionId, message }
          : null;
      const fence = <T, R>(onCommit: () => T, onStale: R) =>
        withFencedTurn(store, turnFence, onCommit, onStale);
      const disallowedInCallbackTurn =
        allowedCallbackWorkerIds !== null || allowedHandoffTopics !== null;
      const mutateWf = (method: "cancel" | "resume") => (args: { workflowRunId: string }) =>
        fence(
          () => {
            const res = workflowRunner[method](args);
            return res.status === 200
              ? {
                  ok: true,
                  accepted: true,
                  workflowRunId: res.data.workflowRun.id,
                  workflowRun: res.data.workflowRun,
                }
              : { ok: false, accepted: false, code: res.code };
          },
          { ok: false, accepted: false, code: "stale_epoch" },
        );

      return Object.freeze({
        ...transcriptHandlers(turn.threadId),
        working_state: store.workingState.forRun(turn.threadId, turn.runId, turn.epoch).execute,
        create_topic: (args) => {
          if (!hooks.isTurnLive(turnFence)) return { ok: false, code: "stale_epoch" };
          return fence(
            () => ({
              ok: true,
              topic: deskOps.createTopic({
                title: args.title,
                ...(args.workspacePath ? { workspacePath: args.workspacePath } : {}),
                autoDispatch: args.autoDispatch ?? true,
              }),
            }),
            { ok: false, code: "stale_epoch" },
          );
        },
        dispatch_worker: (args) => {
          if (!gate.allowDispatch)
            return { accepted: false as const, code: "worker_running" as const };
          return fence(
            () => {
              const cbGate = ScoutHandoff.evaluateCallbackDispatch({
                store,
                topicId: args.topicId,
                workerSessionId: args.workerSessionId,
                agentType: args.agentType,
                allowedCallbackWorkerIds,
                allowedHandoffTopics,
                consumedHandoffTopics,
              });
              if (!cbGate.ok) {
                return {
                  accepted: false as const,
                  code: "callback_target_locked" as const,
                  reason: cbGate.reason,
                };
              }
              const handoff = cbGate.mode === "scout_handoff" ? cbGate.handoffAllowance : null;
              const built = buildControlDispatchInput(
                hasAttachment,
                turn,
                turnExplicitSkills,
                args,
                handoff,
              );
              const leaseExp = store.getTopicFocusLease(args.topicId);
              const res = dispatchWorker(store, built.input, {
                activeRunThreadIds: store.listActiveRunThreadIds(),
                activeHumanTurnWorkerIds: store.listActiveHumanWorkerIds(),
                focusLeaseActive: leaseExp !== null && clock.nowMs() < leaseExp,
                snapshots,
                ...(cbGate.mode === "retry" && allowedCallbackWorkerIds !== null
                  ? { allowedCallbackWorkerIds }
                  : {}),
              });
              if (handoff && (res.accepted || res.code === "approval_required")) {
                consumedHandoffTopics.add(args.topicId);
                if (ScoutHandoff.consumeCallbackHandoff(store, handoff))
                  gate.onHandoffCardCleared?.();
              }
              store.afterCommit(() => {
                gate.dispatchedWorkers.push({
                  topicId: args.topicId,
                  ...(args.brief ? { brief: args.brief } : {}),
                  prompt: built.effectivePrompt,
                  ...(res.accepted
                    ? {
                        workerSessionId: res.workerSessionId,
                        ...(res.dispatchedPrompt ? { dispatchedPrompt: res.dispatchedPrompt } : {}),
                      }
                    : res.code === "approval_required"
                      ? { attentionItemId: res.attentionItemId }
                      : {}),
                });
              });
              if (!res.accepted) return res;
              const { workerSessionId } = res;
              gate.onDispatchAcceptedInTx?.(workerSessionId);
              store.afterCommit(() => {
                if (built.mergedSkills.length > 0)
                  skillSessions.assignSkills(workerSessionId, built.mergedSkills);
                const dispatchedPrompt = res.dispatchedPrompt ?? built.effectivePrompt;
                defer(() =>
                  hooks.runGuarded("spawn_delegated_turn", () =>
                    hooks.spawnDelegatedTurn(workerSessionId, dispatchedPrompt, "secretary"),
                  ),
                );
              });
              return { ...res, message };
            },
            { accepted: false as const, code: "stale_epoch" as const },
          );
        },
        steer_worker: (args) => {
          const res = fence(() => {
            const validAttachments = ImagePolicy.filterValidCasAttachments(
              args.attachments,
              (sha) => Boolean(hasAttachment?.(sha)),
            );
            return steerWorkerOp(
              { store, liveHandles, emitUpdate },
              args.workerSessionId,
              ImagePolicy.composeTextWithAttachments(args.instruction, validAttachments),
            );
          }, null);
          return res ?? { ok: false, accepted: false, code: "stale_epoch" };
        },
        stop_worker: (args) => {
          const r = fence(() => stopWorkerOp(lifecycleDeps, args.workerSessionId), null);
          if (!r) return { accepted: false, code: "stale_epoch" };
          return r.status === 200
            ? {
                accepted: true,
                workerSessionId: r.workerSession.id,
                workerState: "paused" as const,
              }
            : { accepted: false, code: r.code };
        },
        dismiss_coworker: (args) => {
          const r = fence(() => dismissCoworkerOp(lifecycleDeps, args.workerSessionId), null);
          if (!r) return { ok: false, accepted: false, code: "stale_epoch" };
          return r.status === 200
            ? {
                ok: true,
                accepted: true,
                workerSessionId: r.workerSession.id,
                dismissedAt: r.workerSession.dismissedAt,
              }
            : { ok: false, accepted: false, code: r.code };
        },
        get_worker_receipt: (args) =>
          pollingNotice(args.workerSessionId) ?? getWorkerReceipt(store, args.workerSessionId),
        session_stats: (args) =>
          pollingNotice(args.threadId) ?? sessionStatsOp(store, args.threadId),
        session_activity: (args) =>
          pollingNotice(args.threadId) ?? sessionActivityOp(store, args.threadId, args.limit),
        session_read: (args) => pollingNotice(args.threadId) ?? sessionReadOp(store, args),
        inspect_receipt: (args) =>
          inspectReceiptForActor(store, isUpstreamThread, {
            actorRole: "secretary",
            actorThreadId: turn.threadId,
            actorTopicId,
            input: args,
          }),
        reply_worker_ask: (args) =>
          handleReplyWorkerAskOp(store, hooks, { fence: turnFence, input: args }),
        list_topics: () => deskOps.listTopicsSummary(),
        dispatch_workflow: (args) => {
          if (!gate.allowDispatch) {
            return {
              ok: false as const,
              accepted: false as const,
              code: "worker_running" as const,
            };
          }
          if (disallowedInCallbackTurn) {
            return {
              ok: false as const,
              accepted: false as const,
              code: "callback_target_locked" as const,
              reason:
                "回调轮次禁止启动额外工作流，仅允许向本次携带 retryBudget 的原 workerSessionId 追发收尾指令。",
            };
          }
          return fence(
            () => {
              const inherited = SkillPolicy.mergeSkillNames(turnExplicitSkills, args.skills);
              const res = workflowRunner.dispatch({
                ...args,
                ...(inherited.length > 0 ? { inheritedSkills: inherited } : {}),
                originSessionId: turn.threadId,
                originMessageId: turn.inputMessageId,
                triggerSource: "secretary",
              });
              return res.status === 200
                ? {
                    ok: true,
                    accepted: true,
                    workflowRunId: res.data.workflowRun.id,
                    workflowRun: res.data.workflowRun,
                  }
                : {
                    ok: false,
                    accepted: false,
                    code: res.code,
                    ...("errors" in res && res.errors ? { errors: res.errors } : {}),
                  };
            },
            { ok: false, accepted: false, code: "stale_epoch" },
          );
        },
        cancel_workflow: mutateWf("cancel"),
        resume_workflow: mutateWf("resume"),
        manage_schedule: (args) => manageSchedule(turnFence, args),
        memory_search: (args) =>
          memory
            ? memory.searchForAgent(store, {
                ...args,
                actorRole: "secretary",
                ...(actorTopicId ? { actorTopicId } : {}),
              })
            : { ok: false, code: "unavailable" },
      } satisfies TypedToolHandlerMap);
    };

    const createDataTools = (
      turn: Pick<TurnToolBindingTurnMeta, "runId" | "epoch" | "inputMessageId">,
      target: {
        readonly worker: WorkerSession;
        readonly topic: Topic;
        readonly parentThreadId: string | null;
        readonly executionRootDir: string | null;
        readonly sandboxMode?: SnapshotSandboxMode | undefined;
      },
      skillCatalog: FrozenSkillCatalog | undefined,
      activatedGlobalSkillDirs: Set<string> | undefined,
      onAskAccepted: (ask: NonNullable<EmpiricalTurnEvidence["askRequest"]>) => void,
    ): { toolHandlers: TypedToolHandlerMap; hooks: DataTurnRuntimeHooks } => {
      const { worker, topic, parentThreadId, executionRootDir, sandboxMode } = target;
      const workerFence = mintEpochFenceToken(worker.id, turn.epoch);
      const effectiveRootDir = executionRootDir ?? topic.workspacePath;
      let activeFencedExecs = 0;

      const onExecStart = () => {
        if (
          store.fencedTransaction(workerFence, () =>
            store.adjustRunActiveExecCount(worker.id, turn.runId, 1),
          ).committed
        ) {
          activeFencedExecs += 1;
        }
      };
      const onExecEnd = () => {
        if (activeFencedExecs <= 0) return;
        activeFencedExecs -= 1;
        store.transaction(() => store.adjustRunActiveExecCount(worker.id, turn.runId, -1));
      };

      const rawHooks: DataTurnRuntimeHooks = {
        ptcStore: store.ptc.forRun(worker.id, turn.runId, turn.epoch),
        onExecStart,
        onExecEnd,
        listSnapshotFiles: (snapshotId) =>
          snapshots
            ? store.transaction(
                () =>
                  snapshots.listFiles({
                    topicId: topic.id,
                    workspacePath: topic.workspacePath,
                    snapshotId,
                  }),
                "BEGIN",
              )
            : { ok: false, code: "snapshot_not_found" },
        readSnapshotFile: (inp) =>
          snapshots
            ? store.transaction(
                () =>
                  snapshots.readFileRange({
                    topicId: topic.id,
                    workspacePath: topic.workspacePath,
                    snapshotId: inp.snapshotId,
                    relPath: inp.path,
                    ...(inp.offset !== undefined ? { offset: inp.offset } : {}),
                    ...(inp.limit !== undefined ? { limit: inp.limit } : {}),
                  }),
                "BEGIN",
              )
            : { ok: false, code: "snapshot_not_found" },
        resolveTargetTopicId: (toolName, args) => {
          if (!args || typeof args !== "object") return undefined;
          const record = args as Record<string, unknown>;
          if (toolName === "memory_read" && typeof record.id === "string" && record.id.length > 0) {
            const id = record.id;
            const item = memory
              ? store.transaction(() => memory.getById(id) ?? null, "BEGIN")
              : null;
            return item?.scope === "topic" ? (item.topicId ?? undefined) : undefined;
          }
          if (typeof record.topicId === "string" && record.topicId.length > 0)
            return record.topicId;
          return typeof record.topic_id === "string" && record.topic_id.length > 0
            ? record.topic_id
            : undefined;
        },
        checkFileWriteFreshness: (rawRelPath: string) => {
          const res = store.transaction(
            () =>
              store.receipts.checkFileWriteFreshness({
                threadId: worker.id,
                workspacePath: topic.workspacePath,
                executionRootDir: effectiveRootDir,
                rawRelPath,
              }),
            "BEGIN",
          );
          if (res.ok) return { ok: true as const };
          return {
            ok: false as const,
            code: res.code,
            path: res.path,
            reason: res.reason,
            receiptId: res.receiptId,
            message: `文件 ${res.path} 自上次读取或写入（#${res.receiptId}）后已在磁盘发生${res.reason === "deleted" ? "删除" : "变更或回滚"}。请先调用 read_project_file(path="${res.path}") 重新确认最新内容后再修改。`,
          };
        },
        capturePreScriptReadState: () =>
          store.transaction(
            () =>
              store.receipts.snapshotVerifiedReadBaselines({
                threadId: worker.id,
                workspacePath: topic.workspacePath,
                executionRootDir: effectiveRootDir,
              }),
            "BEGIN",
          ),
        reconcilePostScriptReadState: (preState) => {
          if (!preState || typeof preState !== "object") return [];
          const fenced = store.fencedTransaction(workerFence, () =>
            store.receipts.advanceScriptMutatedReadBaselines({
              threadId: worker.id,
              workspacePath: topic.workspacePath,
              executionRootDir: effectiveRootDir,
              preExecSnapshot: preState as Parameters<
                typeof store.receipts.advanceScriptMutatedReadBaselines
              >[0]["preExecSnapshot"],
            }),
          );
          return fenced.committed ? fenced.value : [];
        },
      };

      const toolHandlers = Object.freeze({
        ...transcriptHandlers(worker.id),
        memory_search: (args) =>
          memory
            ? memory.searchForAgent(store, {
                ...args,
                actorRole: worker.sessionKind,
                actorTopicId: worker.topicId,
                executionRootDir: effectiveRootDir,
              })
            : { ok: false, code: "unavailable" },
        memory_read: (args) =>
          memory
            ? memory.readForAgent(store, {
                id: args.id,
                actorTopicId: worker.topicId,
                executionRootDir: effectiveRootDir,
              })
            : { ok: false, code: "unavailable" },
        memory_rule_write: (args) =>
          memory
            ? memory.writeTopicRuleForWorker(memDeps, {
                fence: workerFence,
                topicId: topic.id,
                sandboxMode,
                originMessageId: turn.inputMessageId,
                summary: args.summary,
                ...(args.detail !== undefined ? { detail: args.detail } : {}),
              })
            : { ok: false, code: "unavailable" },
        inspect_receipt: (args) =>
          inspectReceiptForActor(store, isUpstreamThread, {
            actorRole: worker.sessionKind,
            actorThreadId: worker.id,
            actorTopicId: topic.id,
            input: args,
          }),
        activate_skill: (args) =>
          skillSessions.activateSkill({
            ...(skillCatalog ? { catalog: skillCatalog } : {}),
            name: args.name,
            ...(args.resourcePath !== undefined ? { resourcePath: args.resourcePath } : {}),
            ...(activatedGlobalSkillDirs ? { activatedGlobalSkillDirs } : {}),
          }),
        ask: (args) => {
          const res = handleWorkerAskOp(store, {
            worker,
            topic,
            parentThreadId,
            fence: workerFence,
            input: args,
          });
          if (res.accepted) {
            onAskAccepted({
              question: args.question,
              options: [...(args.options ?? [])],
              receiptIds: [...(args.receiptIds ?? [])],
              mustAskHuman: Boolean(args.mustAskHuman),
              ...(args.recommendedIndex !== undefined
                ? { recommendedIndex: args.recommendedIndex }
                : {}),
              ...(res.askId ? { askId: res.askId } : {}),
              ...(res.route ? { route: res.route } : {}),
            });
          }
          return res;
        },
        spawn_subagent: (args) =>
          Promise.resolve(
            subagents.spawnSubagent({
              parentThreadId: worker.id,
              input: args,
              fence: workerFence,
              onExecStart,
              onExecEnd,
            }),
          ),
        todo_write: (args) => {
          const todos = TodoPolicy.normalizeTodoWriteInput(args);
          const updated = store.fencedTransaction(workerFence, () => {
            store.tasks.ensure({
              taskId: worker.id,
              originSessionId: parentThreadId,
              originText: worker.name,
            });
            return store.tasks.update([], worker.id, { todos });
          });
          if (!updated.committed) {
            return {
              ok: false,
              todos: [],
              summary: "Skipped todo update due to stale epoch",
              code: "stale_epoch",
            };
          }
          emitUpdate("worker_updated", {
            topicId: topic.id,
            threadId: worker.id,
            workerSessionId: worker.id,
          });
          return { ok: true, todos, summary: TodoPolicy.formatTodoWriteSummary(todos) };
        },
      } satisfies TypedToolHandlerMap);

      return { toolHandlers, hooks: Object.freeze(rawHooks) };
    };

    const createControlPlaneRoleSpec = (): RoleSpecCore => {
      const sessionKind = "secretary" as const;
      const capabilities = DispatchPolicy.resolveCapabilities(sessionKind);
      return {
        capabilities,
        prepareTurnInput(turn) {
          const isUpdatesTurn = Boolean(turn.isUpdatesTurn);
          const loaded = store.transaction(() => {
            const history = store.sessions
              .listMessagesSinceHandoffBoundary(turn.threadId)
              .filter((msg) => msg.id !== turn.inputMessageId);
            const handoff = store.sessions.getHandoffContext(turn.threadId);
            const focusTopicId = turn.preferredTopicId ?? null;
            const rules = memory?.listActiveRulesForPrompt(focusTopicId);
            return {
              history,
              handoffSummary: handoff.handoffSummary,
              hardRules: { global: rules?.globalRules ?? [], topic: rules?.topicRules ?? [] },
              actorTopicId: null as string | null,
              topicTitle: null as string | null,
              callbackAllowances: ScoutHandoff.resolveCallbackAllowances(
                store,
                isUpdatesTurn,
                turn.claimedNotices,
              ),
              workspaceRoots: collectActiveControlWorkspaceRoots(store.listTopics(), focusTopicId),
            };
          }, "BEGIN");

          const silentUpdates: DeskQueuedUpdate[] = !isUpdatesTurn
            ? store.transaction(() => store.mailbox.claimSilentParentNotices(turn.threadId))
            : [];
          const situation = deskOps.buildSituationSnapshot();
          const controlSkillFields = skillSessions.prepareControlTurn({
            threadId: turn.threadId,
            workspaceRoots: loaded.workspaceRoots,
          });
          const allowDispatch =
            !isUpdatesTurn ||
            Boolean(turn.allowNoticeRetryDispatch) ||
            loaded.callbackAllowances.canDispatch;
          const dispatchedWorkers: DispatchedWorkerRecord[] = [];
          let clearedSupersededCards = false;
          const recordRetryInTx = (workerSessionId: string) => {
            if (!isUpdatesTurn || !turn.allowNoticeRetryDispatch) return;
            const allowed = loaded.callbackAllowances.allowedWorkerIds;
            if (allowed && !allowed.has(workerSessionId)) return;
            if (store.getLatestRun(workerSessionId)?.status !== "failed") {
              store.mailbox.setAutoRetryCount(
                workerSessionId,
                store.mailbox.getAutoRetryCount(workerSessionId) + 1,
              );
            }
            const clearedErr = store.resolveOpenAttentionForWorker(
              workerSessionId,
              "STALLED_OR_ERROR",
              "resolved",
            );
            const clearedRev = store.resolveOpenAttentionForWorker(
              workerSessionId,
              "READY_FOR_REVIEW",
              "dismissed",
            );
            if (clearedErr || clearedRev) clearedSupersededCards = true;
          };
          const turnFence = turn.fence ?? mintEpochFenceToken(turn.threadId, turn.epoch);
          const controlTools = createControlTools(
            { ...turn, turnFence },
            {
              allowDispatch,
              actorTopicId: loaded.actorTopicId,
              dispatchedWorkers,
              allowedCallbackWorkerIds: loaded.callbackAllowances.allowedWorkerIds,
              allowedHandoffTopics: loaded.callbackAllowances.allowedHandoffTopics,
              onHandoffCardCleared: () => {
                clearedSupersededCards = true;
              },
              onDispatchAcceptedInTx: recordRetryInTx,
            },
          );

          return {
            topicId: turn.preferredTopicId ?? null,
            topicTitle: loaded.topicTitle,
            workerName: null,
            parentThreadId: null,
            history: loaded.history,
            replayReceipts: [],
            handoffSummary: loaded.handoffSummary,
            hardRules: loaded.hardRules,
            promptSpec: {
              plane: "control",
              sessionKind,
              actorTopicId: loaded.actorTopicId,
              situation,
              silentUpdates,
              isUpdatesTurn,
              inputText: turn.inputText,
              ...controlSkillFields,
            },
            toolSpec: {
              plane: "control",
              sessionKind,
              actorTopicId: loaded.actorTopicId,
              toolHandlers: controlTools,
            },
            prepareFailureEvidence: ({ evidence }) => evidence,
            onBeforeSettleInTx: () => false,
            resolveParentNoticeInTx: ({ defaultNotice }) => defaultNotice,
            commitArtifactsInTx: (translated) => {
              for (const item of turn.claimedNotices ?? []) {
                store.mailbox.deleteParentNoticeIfFingerprint(item.id, item.fingerprint);
                if (item.update.workerSessionId)
                  store.tasks.setUndeliveredCompletion(item.update.workerSessionId, false);
              }
              for (const child of translated.childDispatches)
                recordRetryInTx(child.workerSessionId);
              return { checkpointId: null, needsMirrorSync: false, clearedSupersededCards };
            },
            internalState: {
              topic: null,
              worker: null,
              baselineManifest: null,
              observedScripts: [],
              dispatchedWorkers,
              workflowRunId: null,
              askRequest: null,
            },
          };
        },

        translateTurnResult(turn, prepared, execResult) {
          const bound = prepared.internalState.dispatchedWorkers;
          const dispatched = bound.length > 0 ? bound : execResult.evidence.dispatchedWorkers;
          const baseReply = ReceiptSynthesisPolicy.finalizeControlReply({
            status: execResult.status,
            finalTurnText: execResult.finalTurnText,
            lastAnyTurnText: execResult.lastAnyTurnText,
            errorMessage: execResult.errorMessage,
            dispatchedWorkers: dispatched,
          });

          const dispatchBlocks: string[] = [];
          const childDispatches: Array<{ workerSessionId: string; prompt: string }> = [];
          const seenWorkers = new Set<string>();
          let createdAttentionId: string | null = null;
          let effectiveTopicId: string | null = prepared.topicId;

          for (const d of dispatched) {
            if (d.attentionItemId) {
              createdAttentionId = d.attentionItemId;
              effectiveTopicId = d.topicId;
            }
            if (!d.workerSessionId || d.attentionItemId) continue;
            const targetId = d.workerSessionId;
            const ws = store.transaction(() => store.getWorkerSession(targetId), "BEGIN");
            if (!ws || (bound.length === 0 && ws.workerState !== "running")) continue;
            effectiveTopicId = ws.topicId;
            const topicTitle =
              store.transaction(() => store.getTopic(ws.topicId)?.title, "BEGIN") ?? ws.topicId;
            dispatchBlocks.push(
              formatDeskDispatchEnvelope({
                topicId: ws.topicId,
                topicTitle,
                workerSessionId: ws.id,
                brief: d.brief ?? d.prompt.slice(0, 30),
                prompt: d.prompt,
              }),
            );
            if (bound.length === 0 && !seenWorkers.has(ws.id)) {
              seenWorkers.add(ws.id);
              childDispatches.push({
                workerSessionId: ws.id,
                prompt: d.dispatchedPrompt ?? (d.prompt || turn.inputText),
              });
            }
          }

          return {
            replyText: dispatchBlocks.length > 0 ? dispatchBlocks.join("\n\n") : baseReply,
            receipt: null,
            escalated: false,
            childDispatches,
            createdAttentionId,
            retryBudget: 0,
            effectiveTopicId,
          };
        },
      };
    };

    const createDataPlaneRoleSpec = (sessionKind: "coworker" | "subagent"): RoleSpecCore => {
      const capabilities = DispatchPolicy.resolveCapabilities(sessionKind);
      const turnCompletions = new WeakMap<PreparedRoleTurn, PreparedTaskCompletion | null>();
      return {
        capabilities,
        prepareTurnInput(turn) {
          const loaded = store.transaction(() => {
            const worker = store.getWorkerSession(turn.threadId);
            if (!worker) throw new Error("worker_not_found");
            const topic = store.getTopic(worker.topicId);
            if (!topic) throw new Error("topic_not_found");
            const activeSnapshot = worker.activeSnapshotId
              ? (snapshots?.getById(worker.activeSnapshotId) ?? null)
              : null;
            const snapshotExec = snapshots
              ? snapshots.resolveExecutionDir(activeSnapshot, topic.workspacePath)
              : { executionRootDir: topic.workspacePath };
            const workflowContext = ScoutHandoff.resolveWorkflowNodeSandboxMode(
              { workflows },
              worker.id,
              worker.workflowRunId ?? activeSnapshot?.workflowRunId ?? null,
              snapshotExec.sandboxMode,
            );
            const execCfg = store.sessions.getExecutionConfig(worker.id);
            const taskMeta = store.tasks.get(worker.id);
            let clearedCompletedTodos = false;
            if (sessionKind === "coworker" && TodoPolicy.isTodoListAllDone(taskMeta?.todos)) {
              store.tasks.update([], worker.id, { todos: [] });
              clearedCompletedTodos = true;
            }
            const initialUnfinishedTodosSig = resolveInitialUnfinishedTodosSig(
              sessionKind,
              clearedCompletedTodos,
              taskMeta?.todos,
            );
            const rawMsgs = store.sessions
              .listMessagesSinceHandoffBoundary(worker.id)
              .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
            const history = excludeCurrentTurnInputMessage(rawMsgs, turn);
            const handoff = store.sessions.getHandoffContext(worker.id);
            const recentCheckpoints = isBoundWorkspaceDir(topic.workspacePath)
              ? listRecentCheckpointSummariesForRelay(store.executor.db, topic.id, 5)
              : [];
            const recalled = memory
              ? memory.resolveWorkerL1(store, {
                  threadId: worker.id,
                  topicId: topic.id,
                  workspacePath: snapshotExec.executionRootDir ?? topic.workspacePath,
                  taskText: turn.inputText,
                  freeze: true,
                })
              : { hardRules: { global: [], topic: [] }, memoryIndex: [], l2RemainingCount: 0 };
            const replayReceipts = store.receipts.listReplayReceipts(worker.id);
            const staleReads = store.receipts.detectStaleReads(
              worker.id,
              topic.workspacePath,
              snapshotExec.executionRootDir,
            );
            store.tasks.touchHeartbeat(worker.id);
            store.touchRunHeartbeat(worker.id, turn.runId);
            return {
              worker,
              topic,
              activeSnapshot,
              workflowRunId: workflowContext.workflowRunId,
              workflowNodeId: worker.workflowNodeId ?? workflowContext.workflowNodeId,
              writeScope: workflowContext.writeScope ?? execCfg.writeScope ?? null,
              workflowSkills: workflowContext.skills,
              executionRootDir: snapshotExec.executionRootDir,
              readonlyMounts: snapshotExec.readonlyMounts,
              sandboxMode: workflowContext.sandboxMode,
              parentThreadId: taskMeta?.originSessionId ?? worker.parentThreadId ?? "secretary",
              history,
              replayReceipts,
              staleReads,
              handoffSummary: handoff.handoffSummary,
              hardRules: recalled.hardRules,
              memoryIndex: recalled.memoryIndex,
              l2RemainingCount: recalled.l2RemainingCount,
              recentCheckpoints,
              clearedCompletedTodos,
              initialUnfinishedTodosSig,
            };
          });

          if (loaded.clearedCompletedTodos) {
            emitUpdate("worker_updated", {
              topicId: loaded.topic.id,
              threadId: loaded.worker.id,
              workerSessionId: loaded.worker.id,
            });
          }

          const baselineManifest =
            capabilities.captureWorkspaceCheckpoint &&
            !loaded.activeSnapshot &&
            loaded.worker.depth < 2 &&
            isBoundWorkspaceDir(loaded.topic.workspacePath)
              ? snapshotBaselineBlobs(loaded.topic.workspacePath)
              : null;
          const observedScripts: string[] = [];
          const internalState: PreparedRoleTurn["internalState"] = {
            topic: loaded.topic,
            worker: loaded.worker,
            baselineManifest,
            observedScripts,
            dispatchedWorkers: [],
            workflowRunId: loaded.workflowRunId,
            askRequest: null,
          };
          if (turn.ownerKind === "human") {
            const turnLeadingSkills = SkillPolicy.parseLeadingSkillInvocations(
              turn.inputText,
            ).skillNames;
            if (turnLeadingSkills.length > 0)
              skillSessions.assignSkills(loaded.worker.id, turnLeadingSkills);
          }
          const dataSkills = skillSessions.prepareDataTurn({
            threadId: loaded.worker.id,
            executionRootDir: loaded.executionRootDir,
            topicWorkspacePath: loaded.topic.workspacePath,
            explicitSkills: loaded.workflowSkills,
          });
          const dataTools = createDataTools(
            turn,
            {
              worker: loaded.worker,
              topic: loaded.topic,
              parentThreadId: loaded.parentThreadId,
              executionRootDir: loaded.executionRootDir,
              sandboxMode: loaded.sandboxMode,
            },
            dataSkills.skillCatalog,
            dataSkills.activatedGlobalSkillDirs,
            (ask) => {
              internalState.askRequest = ask;
            },
          );

          const preparedTurn: PreparedRoleTurn = {
            topicId: loaded.topic.id,
            topicTitle: loaded.topic.title,
            workerName: loaded.worker.name,
            parentThreadId: loaded.parentThreadId,
            history: loaded.history,
            replayReceipts: loaded.replayReceipts,
            handoffSummary: loaded.handoffSummary,
            hardRules: loaded.hardRules,
            promptSpec: {
              plane: "data",
              sessionKind: loaded.worker.sessionKind,
              agentType: loaded.worker.agentType,
              topic: loaded.topic,
              workerName: loaded.worker.name,
              isHumanTurn: turn.ownerKind === "human",
              memoryIndex: loaded.memoryIndex,
              l2RemainingCount: loaded.l2RemainingCount,
              recentCheckpoints: loaded.recentCheckpoints,
              staleReads: loaded.staleReads,
              inputText: turn.inputText,
              ...dataSkills.promptFields,
            },
            toolSpec: buildDataTurnToolSpec(
              loaded.topic,
              loaded.worker,
              loaded.executionRootDir,
              loaded.readonlyMounts,
              loaded.sandboxMode,
              loaded.workflowRunId,
              loaded.workflowNodeId,
              loaded.writeScope,
              dataTools,
              dataSkills.activatedGlobalSkillDirs,
            ),
            prepareFailureEvidence: ({ toolExecutions, evidence }) =>
              prepareFailureEmpiricalEvidence({
                store,
                turn,
                topic: loaded.topic,
                worker: loaded.worker,
                executionRootDir: loaded.executionRootDir,
                baselineManifest,
                observedScripts,
                askRequest: internalState.askRequest,
                toolExecutions,
                evidence,
              }),
            onBeforeSettleInTx: ({ outcome, toolExecutions, evidence }) => {
              if (toolExecutions?.length) {
                store.receipts.recordTurnExecutions({
                  threadId: loaded.worker.id,
                  runId: turn.runId,
                  workspacePath: loaded.topic.workspacePath,
                  executionRootDir: loaded.executionRootDir,
                  executions: toolExecutions,
                });
              }
              if (outcome !== "failed") return true;
              store.mailbox.cancelPendingWorkerAskRelays(loaded.worker.id, turn.epoch);
              const stats = store.receipts.computeSessionStats(loaded.worker.id);
              const persistedOk = Math.max(
                0,
                (stats?.totalToolCalls ?? 0) - (stats?.failureCount ?? 0),
              );
              const turnOk = (toolExecutions ?? []).filter((e) => e.ok).length;
              return FailurePolicy.hasProgressForBudgetRetry({
                changedFilesCount: evidence?.changedFiles.length ?? 0,
                okToolCount: Math.max(turnOk, persistedOk),
                anomalies: stats?.anomalies ?? [],
              });
            },
            resolveParentNoticeInTx: ({
              settledEpoch,
              attentionItemId,
              translated,
              defaultNotice,
              nowIso,
            }) => {
              if (translated.inSessionFollowUp || loaded.worker.depth >= 2 || loaded.workflowRunId)
                return null;
              const resolved = resolveTurnParentNotice({
                store,
                threadId: loaded.worker.id,
                settledEpoch,
                attentionItemId,
                prepared: {
                  topicId: loaded.topic.id,
                  topicTitle: loaded.topic.title,
                  workerName: loaded.worker.name,
                  parentThreadId: loaded.parentThreadId,
                },
                translated,
                fallback: defaultNotice,
                nowIso,
              });
              if (
                resolved &&
                resolved.update.kind === "worker_done" &&
                ScoutHandoff.isReadOnlyAgentType(loaded.worker.agentType)
              ) {
                const report = ScoutHandoff.clampResearchReport(
                  translated.replyText,
                  ScoutHandoff.DESK_UPDATE_REPORT_MAX_CHARS,
                );
                if (report.length > 0)
                  return { ...resolved, update: { ...resolved.update, report } };
              }
              return resolved;
            },
            onToolActivityHook: (evt) => {
              if (evt.phase === "finished" && isScriptExecTool(evt.toolName)) {
                observedScripts.push(`${evt.detail || "script"}: ${evt.isError ? "failed" : "ok"}`);
              }
            },
            onToolExecutionHook: (capture) => {
              const turnFence = turn.fence ?? mintEpochFenceToken(turn.threadId, turn.epoch);
              store.fencedTransaction(turnFence, () => {
                store.receipts.recordTurnExecutions({
                  threadId: loaded.worker.id,
                  runId: turn.runId,
                  workspacePath: loaded.topic.workspacePath,
                  executionRootDir: loaded.executionRootDir,
                  executions: [capture],
                });
              });
            },
            commitArtifactsInTx: (translated) => {
              for (const item of turn.claimedNotices ?? []) {
                store.mailbox.deleteParentNoticeIfFingerprint(item.id, item.fingerprint);
                if (item.update.workerSessionId)
                  store.tasks.setUndeliveredCompletion(item.update.workerSessionId, false);
              }
              clearUntouchedStaleTodosOnSettle({
                store,
                workerId: loaded.worker.id,
                sessionKind,
                initialUnfinishedSignature: loaded.initialUnfinishedTodosSig,
                askRequest: internalState.askRequest,
                receiptStatus: translated.receipt?.status,
                inSessionFollowUp: translated.inSessionFollowUp,
              });
              const carriedCpId = turn.carriedCheckpointId ?? null;
              const preparedCompletion = turnCompletions.get(preparedTurn) ?? null;
              if (!preparedCompletion) {
                return {
                  checkpointId: carriedCpId,
                  needsMirrorSync: false,
                  clearedSupersededCards: false,
                };
              }
              const committed = commitPreparedTaskCompletion(
                { store },
                {
                  workerId: loaded.worker.id,
                  topic: loaded.topic,
                  prepared: preparedCompletion,
                },
              );
              return {
                checkpointId: committed.checkpoint?.id ?? carriedCpId,
                needsMirrorSync: committed.needsMirrorSync,
                clearedSupersededCards: false,
              };
            },
            internalState,
          };
          return preparedTurn;
        },

        translateTurnResult(turn, prepared, execResult) {
          const topic = prepared.internalState.topic;
          const worker = prepared.internalState.worker;
          if (!topic || !worker) throw new Error("worker_context_missing");
          const effectiveAsk = prepared.internalState.askRequest ?? execResult.evidence.askRequest;
          const { mergedEvidence, workspaceCurrentManifest } = prepareTurnEmpiricalEvidence({
            turn,
            prepared,
            topic,
            worker,
            execResult,
            effectiveAsk,
          });
          const synthesized = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
            topicTitle: topic.title,
            status: execResult.status,
            finalTurnText: execResult.finalTurnText,
            lastAnyTurnText: execResult.lastAnyTurnText,
            errorMessage: execResult.errorMessage,
            evidence: mergedEvidence,
            extraVerificationNotes:
              mergedEvidence.verificationNotes.length === 0
                ? prepared.internalState.observedScripts
                : [],
          });

          let preparedCompletion: PreparedTaskCompletion | null = null;
          let finalReceipt = synthesized.receipt;
          if (
            capabilities.captureWorkspaceCheckpoint &&
            prepared.internalState.baselineManifest &&
            worker.depth < 2
          ) {
            preparedCompletion = prepareTaskCompletionCheckpoint(
              { store },
              {
                worker,
                topic,
                baselineManifest: prepared.internalState.baselineManifest,
                currentManifest: workspaceCurrentManifest,
                receipt: synthesized.receipt,
                task: turn.inputText,
                replyText: synthesized.replyText,
                expectedEpoch: turn.epoch,
                markDone: synthesized.receipt.status === "done",
                ...(execResult.evidence.verificationNotes.length > 0 ||
                prepared.internalState.observedScripts.length > 0
                  ? { ranProjectScript: true }
                  : {}),
              },
            );
            if (preparedCompletion.staleEpoch || preparedCompletion.guardedRunning) {
              turnCompletions.delete(prepared);
              return {
                replyText: synthesized.replyText,
                receipt: finalReceipt,
                escalated: synthesized.escalated,
                childDispatches: [],
                createdAttentionId: null,
                retryBudget: 0,
                effectiveTopicId: topic.id,
                staleOrGuardedAbort: preparedCompletion.staleEpoch
                  ? "stale_epoch"
                  : "guarded_running",
              };
            }
            finalReceipt = preparedCompletion.enrichedReceipt;
          }

          const settled = resolveEmpiricalSettlementOutcome({
            store,
            env: cleanEnv,
            turn,
            prepared,
            capabilities,
            topic,
            worker,
            preparedCompletion,
            finalReceipt,
            hasAskRequest: Boolean(effectiveAsk),
            toolExecutions: execResult.toolExecutions,
          });
          turnCompletions.set(prepared, settled.preparedCompletion);
          const askRelay = extractAskRelayFromEvidence(effectiveAsk);
          return {
            replyText: synthesized.replyText,
            receipt: settled.finalReceipt,
            ...(synthesized.decisionOptions
              ? { decisionOptions: synthesized.decisionOptions }
              : {}),
            ...(askRelay ? { askRelay } : {}),
            ...resolveTopLevelHumanAskFields(
              worker,
              prepared.internalState.workflowRunId,
              effectiveAsk,
            ),
            escalated:
              worker.depth >= 2 ||
              Boolean(prepared.internalState.workflowRunId) ||
              synthesized.escalated,
            childDispatches: [],
            createdAttentionId: null,
            retryBudget: settled.retryBudget,
            effectiveTopicId: topic.id,
            ...(settled.followUp.shouldFollowUp
              ? {
                  inSessionFollowUp: {
                    prompt: settled.followUp.followUpPrompt,
                    nextAttempt: settled.followUp.nextAttempt,
                    carriedChangedFiles: settled.followUp.carryChangedFiles,
                  },
                }
              : {}),
          };
        },
      };
    };

    return Object.freeze({
      secretary: bindRoleSpec("secretary", hooks.emitStreamEvent, createControlPlaneRoleSpec()),
      coworker: bindRoleSpec(
        "coworker",
        hooks.emitStreamEvent,
        createDataPlaneRoleSpec("coworker"),
      ),
      subagent: bindRoleSpec(
        "subagent",
        hooks.emitStreamEvent,
        createDataPlaneRoleSpec("subagent"),
      ),
    });
  }

  return {
    createRoles,
    getDeskOps: () => {
      if (!boundDeskOps) throw new Error("Session roles have not been bound to engine");
      return boundDeskOps;
    },
    getCheckpointOps: () => {
      if (!boundCheckpointOps) throw new Error("Session roles have not been bound to engine");
      return boundCheckpointOps;
    },
    getWorkflowRunner: () => {
      if (!boundWorkflowRunner) throw new Error("Session roles have not been bound to engine");
      return boundWorkflowRunner;
    },
    settleTurn: (threadId: string, status: string) => boundSettleTurn?.(threadId, status),
  };
}

type CreateSessionRuntimeOptions = Omit<SessionRoleFactoryOptions, "events" | "liveHandles"> & {
  readonly events?: DeskEventBus;
  readonly liveHandles?: LiveHandleRegistry;
  readonly driver: AgentTurnDriver;
  readonly traces?: TraceStore | undefined;
  readonly isClosed?: (() => boolean) | undefined;
};

export interface SessionRuntime {
  readonly store: SessionStore;
  readonly events: DeskEventBus;
  isClosed(): boolean;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  readonly drainMailbox: SessionTurnEngine["drainMailbox"];
  readonly spawnDelegatedTurn: SessionTurnEngine["spawnDelegatedTurn"];
  readonly executeTurn: SessionTurnEngine["executeTurn"];
  readonly sendMessage: SessionTurnEngine["sendMessage"];
  getDeskSnapshot(): DeskSnapshot;
  getSessionSnapshot(threadId: string): DeskSessionSnapshot | null;
  getStageLoopView(
    topicId: string,
  ): { status: 200; data: StageLoopView } | { status: 404; code: "topic_not_found" };
  listCheckpoints(
    topicId: string,
  ):
    | { status: 200; data: { checkpoints: Checkpoint[] } }
    | { status: 404; code: "topic_not_found" };
  explainFile(
    topicId: string,
    relPath: string,
  ):
    | { status: 200; data: { path: string; history: FileExplainEntry[] } }
    | { status: 400; code: "invalid_path" }
    | { status: 403; code: "desk_meta_forbidden" }
    | { status: 404; code: "topic_not_found" };
  getSnapshotFileDiff(input: {
    topicId: string;
    snapshotId: string;
    path: string;
    against?: "base" | "live" | undefined;
  }):
    | { readonly ok: true; readonly diff: DeskSnapshotFileDiffResponse }
    | {
        readonly ok: false;
        readonly status: 400 | 403 | 404;
        readonly code:
          | "topic_not_found"
          | "invalid_path"
          | "desk_meta_forbidden"
          | "cross_topic_denied"
          | "snapshot_not_found"
          | "workspace_not_bound";
      };
  rewindCheckpoint(
    checkpointId: string,
    options?: {
      readonly note?: string | undefined;
      readonly mode?: RewindCheckpointMode | undefined;
      readonly dryRun?: boolean | undefined;
      readonly revertMemoryIds?: readonly string[] | undefined;
    },
  ):
    | {
        status: 200;
        data:
          | ReturnType<typeof deskRewindCheckpointPreviewSchema.parse>
          | {
              rewoundTo: Checkpoint;
              backupCheckpoint: Checkpoint;
              rewindCheckpoint: Checkpoint;
              restoredFiles: string[];
              mode: RewindCheckpointMode;
              excludedMessageCount: number;
              revertedMemoryIds: string[];
            };
      }
    | { status: 404; code: "checkpoint_not_found" | "workspace_not_bound" | "manifest_missing" }
    | { status: 409; code: "worker_running" };
  forkCheckpoint(input: {
    readonly checkpointId: string;
    readonly name?: string | undefined;
    readonly prompt?: string | undefined;
    readonly agentType?: AgentType | undefined;
  }):
    | { status: 200; data: DeskForkCheckpointResponse }
    | {
        status: 404;
        code:
          | "checkpoint_not_found"
          | "topic_not_found"
          | "workspace_not_bound"
          | "manifest_missing";
      }
    | { status: 409; code: "coworker_cap_exceeded" };
  promoteFork(input: {
    readonly workerId: string;
    readonly note?: string | undefined;
    readonly strategy?: ForkPromoteStrategy | undefined;
  }):
    | { status: 200; data: DeskPromoteForkResponse }
    | { status: 403; code: "readonly_sandbox_violation" }
    | {
        status: 404;
        code:
          | "worker_not_found"
          | "snapshot_not_found"
          | "workspace_not_bound"
          | "manifest_missing";
      }
    | { status: 409; code: "worker_running" | "fork_not_active" | "live_workspace_drift" };
  discardFork(input: {
    readonly workerId: string;
  }):
    | { status: 200; data: DeskDiscardForkResponse }
    | { status: 404; code: "worker_not_found" }
    | { status: 409; code: "fork_not_active" };
  collectSessionContext(input: {
    readonly threadId: string;
    readonly preferredTopicId?: string | undefined;
    readonly includePeers?: boolean | undefined;
  }): CollectedSessionContextData | null;
  createTopic(input: CreateTopicBody): DeskTopicView;
  updateTopic(input: {
    readonly topicId: string;
    readonly patch: UpdateTopicBody;
  }): { status: 200; data: DeskTopicView } | { status: 404; code: "topic_not_found" };
  updateTaskMeta(input: {
    readonly taskId: string;
    readonly patch: DeskUpdateTaskMetaBody;
  }):
    | { status: 200; data: TaskMeta }
    | { status: 400; code: "invalid_request" }
    | { status: 404; code: "task_not_found" };
  createCoworkerSession(
    input: DeskCreateSessionBody,
  ):
    | { status: 201; data: WorkerSession }
    | { status: 404; code: "topic_not_found" }
    | { status: 409; code: "coworker_cap_exceeded" };
  resolveAttentionItem(input: {
    readonly attentionId: string;
    readonly decision: DeskResolveAttentionDecision;
    readonly note?: string | undefined;
  }):
    | { status: 200; data: DeskResolveAttentionResponse }
    | { status: 404; code: "attention_not_found" }
    | {
        status: 409;
        code: "attention_not_open" | "worker_human_busy" | "worker_running" | "topic_not_found";
      };
  stopWorker(input: {
    readonly workerId: string;
    readonly allowPreemptHuman?: boolean | undefined;
  }):
    | { status: 200; workerSession: WorkerSession }
    | { status: 404; code: "worker_not_found" }
    | { status: 409; code: "worker_human_busy" };
  dismissCoworker(input: {
    readonly workerId: string;
  }): { status: 200; workerSession: WorkerSession } | { status: 404; code: "worker_not_found" };
  resetSessionContext(input: {
    threadId: string;
  }):
    | { status: 200; data: SessionResetResult }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "handoff_not_supported" };
  rewindSession(input: {
    threadId: string;
    fromMessageId: string;
    dryRun?: boolean | undefined;
    planId?: string | undefined;
  }):
    | { status: 200; data: SecretaryRewindResult }
    | { status: 400; code: "invalid_request" }
    | { status: 409; code: "rewind_conflict" };
  handoffSession(input: {
    readonly threadId: string;
    readonly reason?: string | undefined;
  }): Promise<
    | { status: 200; data: SessionHandoffResult }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "handoff_not_supported" }
  >;
  shutdown(): void;
}

export function createSessionRuntime(options: CreateSessionRuntimeOptions): SessionRuntime {
  const rawEnv = (options.env ?? process.env) as NodeJS.ProcessEnv;
  const globalMemoryDir =
    options.globalMemoryDir !== undefined
      ? options.globalMemoryDir
      : rawEnv.DESK_GLOBAL_MEMORY_DIR?.trim() || null;
  const defaultWorkspacesDir =
    options.defaultWorkspacesDir !== undefined
      ? options.defaultWorkspacesDir
      : rawEnv.DESK_WORKSPACES_DIR?.trim() || null;
  const { store, skillSessions } = options;
  const events = options.events ?? new DeskEventBus();
  const emitUpdate = events.emitUpdate;
  const liveHandles = options.liveHandles ?? new LiveHandleRegistry();
  const snapshots = options.snapshots;
  let closed = false;
  const isClosed = () => closed || (options.isClosed?.() ?? false);
  const runGuarded = (label: string, fn: () => Promise<unknown>): void => {
    fn().catch((error: unknown) => {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      console.error(JSON.stringify({ type: "desk_background_error", label, message }));
    });
  };

  const boundRoles = createSessionRoleFactory({
    clock: options.clock,
    defer: options.defer,
    store,
    events,
    env: rawEnv,
    liveHandles,
    globalMemoryDir,
    defaultWorkspacesDir,
    snapshots,
    workflows: options.workflows,
    createWorkflowController: options.createWorkflowController,
    memory: options.memory,
    schedules: options.schedules,
    skillSessions,
    hasAttachment: options.hasAttachment,
  });

  const engine = createSessionTurnEngine({
    clock: options.clock,
    defer: options.defer,
    store,
    driver: options.driver,
    createRoles: boundRoles.createRoles,
    env: rawEnv,
    events,
    liveHandles,
    traces: options.traces,
    hasAttachment: options.hasAttachment,
    admitHuman: (threadId, effectiveBody) =>
      admitHumanMessage(
        {
          store,
          env: rawEnv,
          liveHandles,
          emitUpdate,
          snapshots,
          skillSessions,
          touchTopicFocusLease: (topicId) =>
            touchTopicFocusLease(store, rawEnv, topicId, options.clock?.nowMs()),
        },
        threadId,
        effectiveBody,
      ),
    readTraceMemories: () => options.memory?.list({ status: "active" }) ?? [],
    onSyncMemoryMirror: (scope, topicId) => {
      if (!options.memory) return;
      if (scope === "global") options.memory.syncGlobalMirrors(globalMemoryDir);
      else if (topicId) {
        const topic = store.transaction(() => store.getTopic(topicId), "BEGIN");
        if (topic) options.memory.syncTopicMirrors(topic.id, topic.title, topic.workspacePath);
      }
    },
    isClosed,
    runGuarded,
    onTurnSettled: boundRoles.settleTurn,
  });

  const deskOps = boundRoles.getDeskOps();
  const checkpointOps = boundRoles.getCheckpointOps();
  const workflowRunner = boundRoles.getWorkflowRunner();
  const lifecycleDeps = { store, liveHandles, skillSessions, snapshots, emitUpdate };
  const taskWatchdog = new TaskWatchdog(
    { store, liveHandles, emitUpdate, isClosed, drainMailbox: engine.drainMailbox },
    {
      pollIntervalMs: parsePositiveIntEnv(rawEnv.DESK_WATCHDOG_POLL_MS) ?? DEFAULT_POLL_MS,
      stallThresholdMs: parsePositiveIntEnv(rawEnv.DESK_TASK_STALL_MS) ?? DEFAULT_STALL_MS,
    },
    options.clock,
  );

  reconcileOrphansOnStartupOp({ store, workflowRunner, snapshots });
  if (rawEnv.DESK_DISABLE_WATCHDOG !== "1") taskWatchdog.start();
  engine.drainMailbox();

  return {
    store,
    events,
    isClosed,
    runGuarded,
    drainMailbox: engine.drainMailbox,
    spawnDelegatedTurn: engine.spawnDelegatedTurn,
    executeTurn: engine.executeTurn,
    sendMessage: engine.sendMessage,
    getDeskSnapshot: deskOps.getDeskSnapshot,
    getSessionSnapshot: deskOps.getSessionSnapshot,
    getStageLoopView: deskOps.getStageLoopView,
    listCheckpoints: checkpointOps.listCheckpoints,
    explainFile: checkpointOps.explainFile,
    getSnapshotFileDiff: (input) => getSnapshotFileDiffOp({ store, snapshots }, input),
    rewindCheckpoint: checkpointOps.rewindCheckpoint,
    forkCheckpoint: checkpointOps.forkCheckpoint,
    promoteFork: checkpointOps.promoteFork,
    discardFork: checkpointOps.discardFork,
    collectSessionContext: deskOps.collectSessionContext,
    createTopic: deskOps.createTopic,
    updateTopic: deskOps.updateTopic,
    updateTaskMeta: deskOps.updateTaskMeta,
    createCoworkerSession: deskOps.createCoworkerSession,
    resolveAttentionItem: deskOps.resolveAttentionItem,
    stopWorker: (input) =>
      stopWorkerOp(
        lifecycleDeps,
        input.workerId,
        input.allowPreemptHuman !== undefined
          ? { allowPreemptHuman: input.allowPreemptHuman }
          : undefined,
      ),
    dismissCoworker: (input) => dismissCoworkerOp(lifecycleDeps, input.workerId),
    resetSessionContext({ threadId }) {
      if (threadId === "secretary") store.ensureSecretarySession();
      if (!store.getThreadKind(threadId)) return { status: 404, code: "thread_not_found" };
      const reset = options.driver.resetSessionContext;
      if (!reset) return { status: 409, code: "handoff_not_supported" };
      return store.transaction(() => {
        if (store.getActiveRunId(threadId)) {
          if (threadId === "secretary")
            store.afterCommit(() =>
              abortLiveHandleFromLifecycle(liveHandles, threadId, new Error("user_reset")),
            );
          else stopWorkerOp(lifecycleDeps, threadId, { allowPreemptHuman: true });
        }
        return { status: 200 as const, data: reset(threadId) };
      });
    },
    rewindSession({ threadId, fromMessageId, dryRun, planId }) {
      const plan = store.rewind.planInclusive(threadId, fromMessageId);
      if (!plan) return { status: 400, code: "invalid_request" };
      if (planId && planId !== plan.planId) return { status: 409, code: "rewind_conflict" };
      if (dryRun) return { status: 200, data: plan };
      const data = store.rewind.commit(plan);
      if (!data) return { status: 409, code: "rewind_conflict" };
      store.afterCommit(() => {
        options.driver.discardPending?.(threadId);
        abortLiveHandleFromLifecycle(liveHandles, threadId, new Error("session_rewound"));
        emitUpdate("session_handoff", { threadId });
      });
      return { status: 200, data };
    },
    async handoffSession({ threadId, reason }) {
      const data = deskOps.collectSessionContext({ threadId, includePeers: false })?.current;
      if (!data) return { status: 404, code: "thread_not_found" };
      if (data.hasActiveRun || !options.driver.handoff)
        return { status: 409, code: "handoff_not_supported" };
      const handoff = await options.driver.handoff(
        data,
        store.mailbox.getThreadEpoch(threadId),
        reason,
      );
      return { status: 200, data: handoff };
    },
    shutdown: () => {
      closed = true;
      options.driver.close?.();
      taskWatchdog.stop();
      workflowRunner.close();
      engine.stop();
    },
  };
}
