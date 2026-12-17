import type { AttachmentCasPort } from "../contracts/attachment-port.js";
import type {
  DeskCreateScheduleBody,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "../contracts/desk-views.js";
import type {
  CreateTopicBody,
  DeskCreateSessionBody,
  DeskQueuedUpdate,
  DeskRuntimeInfo,
  DeskSendMessageBody,
  DeskSseEventName,
  DeskUpdateTaskMetaBody,
  DeskWorkerSummary,
  SecretarySession,
  Topic,
  UpdateTopicBody,
} from "../contracts/domain.js";
import type { AgentTurnDriver, DeskSituationSnapshot } from "../contracts/driver-port.js";
import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskUpdateMemoryBody,
  MemoryScope,
} from "../contracts/memory-schemas.js";
import type {
  ScheduleExternalDigests,
  ScheduleExternalProbePort,
} from "../contracts/schedule-probe-port.js";
import type { DeskResolveAttentionDecision, DeskUpdateReason } from "../contracts/session-state.js";
import type { SkillRuntimePort } from "../contracts/skill-port.js";
import type { WorkspaceToolHooks } from "../contracts/workspace-port.js";
import type { SnapshotStatus } from "../contracts/workspace-schemas.js";
import type { ReceiptAttentionPayload } from "../governance/execution-policies.js";
import { ImagePolicy } from "../governance/image-policy.js";
import { TurnKernel } from "../governance/turn-kernel.js";
import type { SqliteDatabase } from "../state/db.js";
import { DeskStore } from "../state/desk-store.js";
import { resolveAttentionItemOp } from "./attention-resolution.js";
import {
  type DiscardForkInput,
  discardForkOp,
  type ForkCheckpointInput,
  forkCheckpointOp,
  type PromoteForkInput,
  promoteForkOp,
  settleForkedCoworkerTurnOp,
} from "./checkpoint-fork-operations.js";
import {
  dismissCoworkerOp,
  dispatchWorker,
  recordWorkerReceipt,
  stopWorkerOp,
} from "./desk-actions.js";
import { DeskEventBus, type DeskSseDataMap } from "./desk-events.js";
import {
  type DeskRuntimeContext,
  parsePositiveIntEnv,
  resolveWatchdogLimitsFromEnv,
} from "./desk-types.js";
import { LiveHandleRegistry } from "./live-handles.js";
import {
  MemoryCompactionRunner,
  reconcileTopicMemoryWatermarkOp,
  rollbackMemoryCompactionBatchOp,
} from "./memory-compaction-runner.js";
import {
  createMemoryOp,
  deleteMemoryOp,
  listMemoryOp,
  openMemoryMirrorOp,
  syncAllMirrorsForTopicOp,
  updateMemoryOp,
} from "./memory-operations.js";
import {
  createCoworkerSessionOp,
  createTopicOp,
  explainFileOp,
  getStageLoopViewOp,
  handoffSessionOp,
  listCheckpointsOp,
  rewindCheckpointOp,
  updateTaskMetaOp,
} from "./project-operations.js";
import { buildSituationSnapshotWithContext } from "./role-specs.js";
import {
  createScheduleOp,
  deleteScheduleOp,
  type EvaluateScheduleInput,
  evaluateSchedule,
  type ManageScheduleCommand,
  manageSchedule,
  probeScheduleExternalDigestsSafe,
  runScheduleNowOp,
  type ScheduleEvaluationResult,
  ScheduleRunner,
  updateScheduleOp,
} from "./schedule-runner.js";
import { createSessionTurnEngine, type SessionTurnEngine } from "./session-turn-engine.js";
import { SkillSessionManager } from "./skill-sessions.js";
import {
  dropSnapshotSubtreeOp,
  type ForkSnapshotInput,
  forkSnapshotOp,
  listSnapshotsOp,
  type MergeChildSnapshotInput,
  type MergeSnapshotsInput,
  mergeChildSnapshotOp,
  mergeSnapshotsOp,
  type PromoteSnapshotInput,
  promoteSnapshotOp,
  refreshSnapshotStateOp,
} from "./snapshot-operations.js";
import { reconcileOrphansOnStartupOp } from "./startup-recovery.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import { TaskWatchdog } from "./task-watchdog.js";
import {
  cancelWorkflowOp,
  type DispatchWorkflowInput,
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  listWorkflowsOp,
  promoteWorkflowBranchOp,
  resumeWorkflowOp,
} from "./workflow-runner.js";

export * from "./desk-types.js";

export class DeskCoordinator {
  readonly store: DeskStore;
  readonly events = new DeskEventBus();
  private readonly liveHandles = new LiveHandleRegistry();
  private closed = false;
  private readonly scheduleRunner: ScheduleRunner;
  private readonly taskWatchdog: TaskWatchdog;
  private readonly memoryCompactor: MemoryCompactionRunner;
  private readonly skillSessions = new SkillSessionManager();
  private readonly ctx: DeskRuntimeContext & {
    readonly workspaceHooks?: WorkspaceToolHooks | undefined;
    readonly skillRuntime?: SkillRuntimePort | undefined;
    readonly attachments?: AttachmentCasPort | undefined;
    readonly skillSessions: SkillSessionManager;
  };
  private readonly engine: SessionTurnEngine;

  constructor(
    db: SqliteDatabase,
    private readonly driver: AgentTurnDriver,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly globalMemoryDir: string | null = env.DESK_GLOBAL_MEMORY_DIR?.trim() || null,
    private readonly defaultWorkspacesDir: string | null = env.DESK_WORKSPACES_DIR?.trim() || null,
    traceDir: string | null = null,
    workspaceHooks?: WorkspaceToolHooks,
    skillRuntime?: SkillRuntimePort,
    private readonly attachments?: AttachmentCasPort,
    private readonly externalProbe?: ScheduleExternalProbePort,
  ) {
    this.store = new DeskStore(db, traceDir, env);
    this.ctx = {
      store: this.store,
      driver: this.driver,
      events: this.events,
      env: this.env,
      globalMemoryDir: this.globalMemoryDir,
      defaultWorkspacesDir: this.defaultWorkspacesDir,
      liveHandles: this.liveHandles,
      ...(workspaceHooks ? { workspaceHooks } : {}),
      ...(skillRuntime ? { skillRuntime } : {}),
      ...(attachments ? { attachments } : {}),
      skillSessions: this.skillSessions,
      createTopic: (input) => this.createTopic(input),
      isClosed: () => this.closed,
      readWatchdogLimits: () => resolveWatchdogLimitsFromEnv(this.env),
      touchTopicFocusLease: (topicId, nowMs) => this.touchTopicFocusLease(topicId, nowMs),
      emitUpdate: (reason, refs) => this.emitUpdate(reason, refs),
      emitStreamEvent: (event, data) => this.emitStreamEvent(event, data),
      enqueueParentNotice: (dedupKey, update) => this.enqueueParentNotice(dedupKey, update),
      drainMailbox: (targetThreadId) => this.engine.drainMailbox(targetThreadId),
      runGuarded: (label, fn) => this.runGuarded(label, fn),
      spawnDelegatedTurn: (workerSessionId, task, ownerKind, options) =>
        this.engine.spawnDelegatedTurn(workerSessionId, task, ownerKind, options),
      onTurnFinishedSync: (threadId, status) => {
        if (status === "completed") {
          this.memoryCompactor.onMainlineTurnFinishedSync(threadId);
        }
      },
      onTurnSettled: async (threadId, status) => {
        const handledBySubagent = await settleSubagentTurnOp(this.ctx, threadId, status);
        if (!handledBySubagent) {
          settleForkedCoworkerTurnOp(this.ctx, threadId);
          await handleWorkerTurnSettledOp(this.ctx, threadId, status);
        }
      },
    };
    this.engine = createSessionTurnEngine(this.ctx);
    this.scheduleRunner = new ScheduleRunner({
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      onTick: () => this.runDueSchedules(),
    });
    this.taskWatchdog = new TaskWatchdog(this.ctx, {
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_WATCHDOG_POLL_MS) ?? 15_000,
      stallThresholdMs: parsePositiveIntEnv(this.env.DESK_TASK_STALL_MS) ?? 120_000,
    });
    this.memoryCompactor = new MemoryCompactionRunner(this.ctx, {
      idleDebounceMs: parsePositiveIntEnv(this.env.DESK_MEMORY_COMPACTION_IDLE_MS) ?? 15_000,
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_MEMORY_COMPACTION_POLL_MS) ?? 30_000,
    });
    reconcileOrphansOnStartupOp(this.ctx);
    if (this.env.DESK_DISABLE_SCHEDULE_RUNNER !== "1") {
      this.scheduleRunner.start();
    }
    if (this.env.DESK_DISABLE_WATCHDOG !== "1") {
      this.taskWatchdog.start();
    }
    if (this.env.DESK_DISABLE_MEMORY_COMPACTION !== "1") {
      this.memoryCompactor.start();
    }
    this.engine.drainMailbox();
  }

  getPaidLlmCallCount(): number {
    return this.driver.getPaidLlmCallCount();
  }

  private getFocusLeaseMs(): number {
    return parsePositiveIntEnv(this.env.DESK_FOCUS_LEASE_MS) ?? 120_000;
  }

  touchTopicFocusLease(topicId: string, nowMs = Date.now()): number {
    const expiresAt = nowMs + this.getFocusLeaseMs();
    this.store.transaction(() => {
      this.store.setTopicFocusLease(topicId, expiresAt);
    });
    return expiresAt;
  }

  isTopicFocusLeaseActive(topicId: string, nowMs = Date.now()): boolean {
    return this.store.transaction(() => {
      const expiresAt = this.store.getTopicFocusLease(topicId);
      if (expiresAt === null) return false;
      if (nowMs >= expiresAt) {
        this.store.deleteTopicFocusLease(topicId);
        return false;
      }
      return true;
    });
  }

  dispatchWorker = (input: Parameters<typeof dispatchWorker>[1]) => {
    const res = dispatchWorker(this.store, input, {
      activeRunThreadIds: this.store.transaction(
        () => this.store.listActiveRunThreadIds(),
        "BEGIN",
      ),
      activeHumanTurnWorkerIds: this.store.transaction(
        () => this.store.listActiveHumanWorkerIds(),
        "BEGIN",
      ),
      focusLeaseActive: this.isTopicFocusLeaseActive(input.topicId),
    });
    if (res.accepted && input.skills && input.skills.length > 0) {
      this.skillSessions.assignSkills(res.workerSessionId, input.skills);
    }
    return res;
  };

  recordWorkerReceipt = (
    workerSessionId: string,
    rawReceipt: unknown,
    options?: {
      emitAttention?: boolean;
      extraPayload?: Partial<ReceiptAttentionPayload>;
    },
  ) => recordWorkerReceipt(this.store, workerSessionId, rawReceipt, options);

  manageSchedule = (command: ManageScheduleCommand) => manageSchedule(this.store, command);

  evaluateScheduleWithLease(
    input: EvaluateScheduleInput,
    nowMs = Date.now(),
  ):
    | ScheduleEvaluationResult
    | {
        executed: false;
        reason: "focus_lease_active";
        attentionCreated: false;
      } {
    const schedule = this.store.transaction(
      () => this.store.getSchedule(input.scheduleId),
      "BEGIN",
    );
    if (schedule && this.isTopicFocusLeaseActive(schedule.topicId, nowMs)) {
      return {
        executed: false,
        reason: "focus_lease_active",
        attentionCreated: false,
      };
    }
    return evaluateSchedule(this.store, input);
  }

  getSituationSnapshot(): DeskSituationSnapshot {
    return buildSituationSnapshotWithContext(this.ctx);
  }

  private emitUpdate(
    reason: DeskUpdateReason,
    refs: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
    } = {},
  ): void {
    this.events.publish("desk.updated", {
      reason,
      topicId: refs.topicId ?? null,
      threadId: refs.threadId ?? null,
      workerSessionId: refs.workerSessionId ?? null,
      attentionItemId: refs.attentionItemId ?? null,
    });
  }

  private emitStreamEvent<Name extends DeskSseEventName>(
    event: Name,
    data: DeskSseDataMap[Name],
  ): void {
    if (this.closed) return;
    this.events.publish(event, data);
  }

  private enqueueParentNotice(dedupKey: string, update: DeskQueuedUpdate): void {
    if (this.closed) return;
    const shouldWake = this.store.transaction(() => {
      const targetThreadId = this.store.sessions.resolveLiveTargetSessionId(update.targetSessionId);
      const existing = this.store.mailbox.getParentNoticeMeta(targetThreadId, dedupKey);
      const decision = TurnKernel.decideNoticeCoalescing(targetThreadId, existing, update);
      if (decision.action === "coalesce_noop") return null;
      this.store.mailbox.upsertParentNotice({
        targetThreadId,
        dedupKey,
        fingerprint: decision.fingerprint,
        wake: decision.wake,
        update,
      });
      return decision.wake ? targetThreadId : null;
    });
    if (shouldWake) {
      this.engine.drainMailbox(shouldWake);
    }
  }

  private buildTopicView(topic: Topic): DeskTopicView {
    const workers = this.store
      .listWorkerSessions(topic.id)
      .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
    const workerSummaries: DeskWorkerSummary[] = workers.map((worker) => ({
      ...worker,
      activeRunId: this.store.getActiveRunId(worker.id),
    }));
    const workflowRuns = this.store.workflows.listSummariesByTopic(topic.id);
    return {
      ...topic,
      workers: workerSummaries,
      workflowRuns,
    };
  }

  getRuntimeInfo(): DeskRuntimeInfo {
    return { aiMode: "live", modelId: this.env.OPENAI_MODEL?.trim() || null };
  }

  getDeskSnapshot(): DeskSnapshot {
    return this.store.transaction(() => {
      const secretary: SecretarySession = this.store.ensureSecretarySession();
      const topics = this.store.listTopics().map((topic) => this.buildTopicView(topic));
      const attentionItems = this.store.listAttentionItems({ status: "open" });
      const schedules = this.store.listSchedules();
      return {
        secretary,
        topics,
        attentionItems,
        schedules,
        runtime: this.getRuntimeInfo(),
        supportsVision: ImagePolicy.resolveVisionSupport(this.env),
        eventCursor: this.events.cursor(),
        eventEpoch: this.events.eventEpoch,
      };
    }, "BEGIN");
  }

  createTopic(input: CreateTopicBody): DeskTopicView {
    return createTopicOp(this.ctx, input, (topic) => this.buildTopicView(topic));
  }

  updateTopic(
    topicId: string,
    body: UpdateTopicBody,
  ): { status: 200; data: DeskTopicView } | { status: 404; code: "topic_not_found" } {
    const view = this.store.transaction(() => {
      const updated = this.store.updateTopic(topicId, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.autoDispatch !== undefined ? { autoDispatch: body.autoDispatch } : {}),
        ...(body.capabilityPackIds !== undefined
          ? { capabilityPackIds: body.capabilityPackIds }
          : {}),
        ...(body.memoryDoc !== undefined ? { memoryDoc: body.memoryDoc } : {}),
        ...(body.workspacePath !== undefined ? { workspacePath: body.workspacePath } : {}),
        ...(body.archived !== undefined ? { archived: body.archived } : {}),
      });
      return updated ? this.buildTopicView(updated) : null;
    });
    if (!view) return { status: 404, code: "topic_not_found" };
    if (view.workspacePath) syncAllMirrorsForTopicOp(this.ctx, view.id);
    this.emitUpdate("topic_updated", { topicId: view.id });
    return { status: 200, data: view };
  }

  getSessionSnapshot(threadId: string): DeskSessionSnapshot | null {
    const base = this.store.transaction(() => {
      if (threadId === "secretary") {
        const secretary = this.store.ensureSecretarySession();
        return {
          plane: "control" as const,
          workspaceRoot: null,
          snapshot: {
            session: secretary,
            topic: null,
            messages: this.store.listMessages(secretary.id),
            runs: this.store.listRuns(secretary.id),
            toolReceipts: this.store.receipts.listTurnReceipts({
              threadId: secretary.id,
              workspacePath: null,
            }),
            subagents: [],
            attentionItems: this.store.listAttentionItems({ status: "open" }),
            latestRun: this.store.getLatestRun(secretary.id),
            eventCursor: this.events.cursor(),
            eventEpoch: this.events.eventEpoch,
          },
        };
      }
      const worker = this.store.getWorkerSession(threadId);
      if (!worker) return null;
      const topic = this.store.getTopic(worker.topicId);
      const attentionItems = this.store
        .listAttentionItems({ status: "open", topicId: worker.topicId })
        .filter((item) => item.workerSessionId === worker.id || item.workerSessionId === null);
      const childSubagents = this.store.listSubagentSessionsByParent(worker.id).map((sub) => {
        const subMsgs = this.store.listMessages(sub.id);
        const lastAssistant = [...subMsgs].reverse().find((m) => m.author === "assistant");
        const subReceipts = this.store.receipts.listTurnReceipts({
          threadId: sub.id,
          workspacePath: topic?.workspacePath ?? null,
        });
        return {
          threadId: sub.id,
          name: sub.name,
          agentType: sub.agentType,
          mode:
            sub.agentType === "scout" || sub.agentType === "reviewer"
              ? ("scout" as const)
              : ("subworker" as const),
          status: sub.workerState,
          snapshotId: sub.activeSnapshotId,
          summary: sub.lastReceipt?.summary ?? lastAssistant?.text.slice(0, 200) ?? "",
          blocker: sub.lastReceipt?.blocker ?? null,
          thinkingText: lastAssistant?.thinkingText ?? null,
          receiptIds: subReceipts.map((r) => r.receiptId),
          toolReceipts: subReceipts,
          createdAt: sub.createdAt,
          updatedAt: sub.updatedAt,
        };
      });
      return {
        plane: "data" as const,
        workspaceRoot: topic?.workspacePath ?? null,
        snapshot: {
          session: worker,
          topic,
          messages: this.store.listMessages(worker.id),
          runs: this.store.listRuns(worker.id),
          toolReceipts: this.store.receipts.listTurnReceipts({
            threadId: worker.id,
            workspacePath: topic?.workspacePath ?? null,
          }),
          subagents: childSubagents,
          attentionItems,
          latestRun: this.store.getLatestRun(worker.id),
          eventCursor: this.events.cursor(),
          eventEpoch: this.events.eventEpoch,
        },
      };
    }, "BEGIN");
    if (!base) return null;
    const availableSkills = this.ctx.skillRuntime?.listSessionSkills
      ? [
          ...this.ctx.skillRuntime.listSessionSkills({
            plane: base.plane,
            workspaceRoot: base.workspaceRoot,
          }),
        ]
      : [];
    return {
      ...base.snapshot,
      availableSkills,
    };
  }

  sendMessage = async (
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | Awaited<ReturnType<SessionTurnEngine["sendMessage"]>>
    | { status: 400; code: "invalid_request" | "attachment_not_found" }
  > => {
    const rawAttachments = body.attachments;
    if (rawAttachments && rawAttachments.length > 0) {
      if (!this.attachments || rawAttachments.some((sha) => !this.attachments?.has(sha))) {
        return { status: 400, code: "attachment_not_found" };
      }
      const composedText = ImagePolicy.composeTextWithAttachments(body.text, rawAttachments);
      return this.engine.sendMessage(threadId, { ...body, text: composedText });
    }
    if (body.text.trim().length === 0) {
      return { status: 400, code: "invalid_request" };
    }
    return this.engine.sendMessage(threadId, body);
  };

  resolveAttentionItem = (
    attentionId: string,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => resolveAttentionItemOp(this.ctx, attentionId, decision, note);

  listMemory = (filter?: Parameters<typeof listMemoryOp>[1]) => listMemoryOp(this.ctx, filter);
  createMemory = (body: DeskCreateMemoryBody) => createMemoryOp(this.ctx, body);
  updateMemory = (memoryId: string, patch: DeskUpdateMemoryBody) =>
    updateMemoryOp(this.ctx, memoryId, patch);
  deleteMemory = (memoryId: string) => deleteMemoryOp(this.ctx, memoryId);
  openMemoryMirror = (body: DeskOpenMemoryMirrorBody) => openMemoryMirrorOp(this.ctx, body);
  compactTopicMemory = (
    topicId: string,
    options?: Parameters<MemoryCompactionRunner["compactTopic"]>[1],
  ) => this.memoryCompactor.compactTopic(topicId, options);
  runMemoryCompactionSweep = () => this.memoryCompactor.sweepEligibleTopics();
  drainMemoryCompactions = () => this.memoryCompactor.drainInFlight();
  isTopicMemoryCompacting = (topicId: string) => this.memoryCompactor.isTopicCompacting(topicId);
  rollbackMemoryCompactionBatch = (batchId: string) =>
    rollbackMemoryCompactionBatchOp(this.ctx, batchId);
  reconcileTopicMemoryWatermark = (topicId: string) =>
    reconcileTopicMemoryWatermarkOp(this.ctx, topicId);
  getTopicMemoryWatermark = (topicId: string) =>
    this.store.transaction(() => this.store.memory.getWatermark(topicId), "BEGIN");
  listMemoryCompactionBatches = (topicId: string, limit?: number) =>
    this.store.transaction(() => this.store.memory.listCompactionBatches(topicId, limit), "BEGIN");
  getMemoryFunnelReport = (input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
  }) => this.store.transaction(() => this.store.memory.getFunnelReport(input), "BEGIN");

  stopWorker = (workerId: string, options?: { allowPreemptHuman?: boolean }) =>
    stopWorkerOp(this.ctx, workerId, options);
  dismissCoworker = (workerId: string) => dismissCoworkerOp(this.ctx, workerId);

  getTopicById(topicId: string): Topic | null {
    return this.store.transaction(() => this.store.getTopic(topicId), "BEGIN");
  }

  createCoworkerSession = (body: DeskCreateSessionBody) => createCoworkerSessionOp(this.ctx, body);
  handoffSession = (threadId: string, reason?: string) =>
    handoffSessionOp(this.ctx, threadId, reason);
  getStageLoopView = (topicId: string) => getStageLoopViewOp(this.ctx, topicId);
  updateTaskMeta = (taskId: string, body: DeskUpdateTaskMetaBody) =>
    updateTaskMetaOp(this.ctx, taskId, body);
  listCheckpoints = (topicId: string) => listCheckpointsOp(this.ctx, topicId);
  explainFile = (topicId: string, relPath: string) => explainFileOp(this.ctx, topicId, relPath);
  rewindCheckpoint = (checkpointId: string, options?: Parameters<typeof rewindCheckpointOp>[2]) =>
    rewindCheckpointOp(this.ctx, checkpointId, options);
  forkCheckpoint = (input: ForkCheckpointInput) => forkCheckpointOp(this.ctx, input);
  promoteFork = (input: PromoteForkInput) => promoteForkOp(this.ctx, input);
  discardFork = (input: DiscardForkInput) => discardForkOp(this.ctx, input);

  forkSnapshot = (input: ForkSnapshotInput) => forkSnapshotOp(this.ctx, input);
  refreshSnapshotState = (snapshotId: string) => refreshSnapshotStateOp(this.ctx, snapshotId);
  promoteSnapshot = (input: PromoteSnapshotInput) => promoteSnapshotOp(this.ctx, input);
  mergeSnapshots = (input: MergeSnapshotsInput) => mergeSnapshotsOp(this.ctx, input);
  mergeChildSnapshot = (input: MergeChildSnapshotInput) => mergeChildSnapshotOp(this.ctx, input);
  dropSnapshot = (snapshotId: string) => dropSnapshotSubtreeOp(this.ctx, snapshotId);
  listSnapshots = (
    topicId: string,
    filter?: {
      status?: SnapshotStatus;
      workflowRunId?: string;
      limit?: number;
    },
  ) => listSnapshotsOp(this.ctx, topicId, filter);

  getSnapshotFileDiff(input: {
    topicId: string;
    snapshotId: string;
    path: string;
    against?: "base" | "live";
  }) {
    return this.store.transaction(() => {
      const topic = this.store.getTopic(input.topicId);
      if (!topic) {
        return {
          ok: false as const,
          status: 404 as const,
          code: "topic_not_found" as const,
        };
      }
      return this.store.snapshots.readFileDiff({
        topicId: topic.id,
        workspacePath: topic.workspacePath,
        snapshotId: input.snapshotId,
        relPath: input.path,
        ...(input.against ? { against: input.against } : {}),
      });
    }, "BEGIN");
  }

  dispatchWorkflow = (input: DispatchWorkflowInput) => dispatchWorkflowOp(this.ctx, input);
  promoteWorkflowBranch = (input: Parameters<typeof promoteWorkflowBranchOp>[1]) =>
    promoteWorkflowBranchOp(this.ctx, input);
  cancelWorkflow = (input: { workflowRunId: string }) => cancelWorkflowOp(this.ctx, input);
  resumeWorkflow = (input: { workflowRunId: string }) => resumeWorkflowOp(this.ctx, input);
  listWorkflows = (topicId: string) => listWorkflowsOp(this.ctx, topicId);

  runWatchdogTick(nowMs?: number) {
    return this.taskWatchdog.tick(nowMs);
  }

  listSchedules(topicId?: string) {
    return this.store.transaction(() => this.store.listSchedules(topicId), "BEGIN");
  }

  createSchedule(body: DeskCreateScheduleBody) {
    return createScheduleOp(this.store, (reason, refs) => this.emitUpdate(reason, refs), body);
  }

  updateSchedule(scheduleId: string, action: "pause" | "resume") {
    return updateScheduleOp(
      this.store,
      (reason, refs) => this.emitUpdate(reason, refs),
      scheduleId,
      action,
    );
  }

  deleteSchedule(scheduleId: string) {
    return deleteScheduleOp(
      this.store,
      (reason, refs) => this.emitUpdate(reason, refs),
      scheduleId,
    );
  }

  async runScheduleNow(scheduleId: string, options?: { digestInput?: string; nowMs?: number }) {
    let externalDigests: ScheduleExternalDigests | undefined;
    if (options?.digestInput === undefined && this.externalProbe) {
      const schedule = this.store.transaction(() => this.store.getSchedule(scheduleId), "BEGIN");
      if (!schedule) return { status: 404 as const, code: "schedule_not_found" as const };
      externalDigests = await probeScheduleExternalDigestsSafe(
        this.externalProbe,
        this.store,
        schedule,
      );
    }
    return runScheduleNowOp(
      this.store,
      (reason, refs) => this.emitUpdate(reason, refs),
      (input, nowMs) => this.evaluateScheduleWithLease(input, nowMs),
      scheduleId,
      {
        ...options,
        ...(externalDigests ? { externalDigests } : {}),
        onLaunchWorker: (workerSessionId, taskPrompt) => {
          setImmediate(() =>
            this.runGuarded("schedule_worker_dispatch", () =>
              this.ctx.spawnDelegatedTurn(workerSessionId, taskPrompt, "schedule"),
            ),
          );
        },
        onLaunchWorkflow: (launch) => {
          this.dispatchWorkflow({
            topicId: launch.topicId,
            presetId: launch.presetId,
            prompt: launch.prompt,
            ...(launch.args ? { args: launch.args } : {}),
            triggerSource: "schedule",
            scheduleId: launch.scheduleId,
          });
        },
      },
    );
  }

  async runDueSchedules(nowMs = Date.now()): Promise<void> {
    const due = this.store.transaction(
      () => this.store.listDueSchedules(new Date(nowMs).toISOString()),
      "BEGIN",
    );
    for (const schedule of due) {
      if (this.closed) return;
      await this.runScheduleNow(schedule.id, { nowMs });
    }
  }

  private runGuarded(label: string, fn: () => Promise<unknown>): void {
    fn().catch((error: unknown) => {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      console.error(JSON.stringify({ type: "desk_background_error", label, message }));
    });
  }

  stop(): void {
    this.closed = true;
    this.scheduleRunner.stop();
    this.taskWatchdog.stop();
    this.memoryCompactor.stop();
    this.liveHandles.abortAll(new Error("coordinator_stopped"));
  }
}
