import type { DatabaseSync } from "node:sqlite";
import {
  type CreateTopicBody,
  type DeskCreateMemoryBody,
  type DeskCreateScheduleBody,
  type DeskCreateSessionBody,
  type DeskOpenMemoryMirrorBody,
  type DeskResolveAttentionDecision,
  type DeskRuntimeInfo,
  type DeskSendMessageBody,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskSseEventName,
  type DeskTopicView,
  type DeskUpdateMemoryBody,
  type DeskUpdateReason,
  type DeskUpdateTaskMetaBody,
  type DeskWorkerSummary,
  type SecretarySession,
  type Topic,
  type UpdateTopicBody,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import { CommandDeskStore } from "../state/command-desk.js";
import {
  deleteTopicFocusLease,
  getTopicFocusLease,
  hasPendingUpdate,
  hasWakePendingUpdates,
  setTopicFocusLease,
  upsertPendingUpdate,
} from "../state/runtime-state.js";
import {
  getStandaloneSessionRow,
  listStandaloneSessionRows,
} from "../state/standalone-sessions.js";
import {
  dispatchWorker,
  handBackWorkerOp,
  recordWorkerReceipt,
  resolveAttentionItemOp,
  stopWorkerOp,
} from "./desk-actions.js";
import { DeskEventBus, type DeskSseDataMap } from "./desk-events.js";
import { sendMessageOp } from "./desk-foreground.js";
import { buildSituationSnapshotOp, drainCallbackQueueOp } from "./desk-secretary-runner.js";
import {
  DESK_SYSTEM_BOTS,
  type DeskAgentRunner,
  type DeskCallbackState,
  type DeskQueuedUpdate,
  type DeskRuntimeContext,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  parsePositiveIntEnv,
} from "./desk-types.js";
import { runWorkerInBackgroundOp } from "./desk-worker-background.js";
import { executeWorkerTurnOp } from "./desk-worker-turn.js";
import {
  createMemoryOp,
  deleteMemoryOp,
  listMemoryOp,
  openMemoryMirrorOp,
  syncAllMirrorsForTopicOp,
  updateMemoryOp,
} from "./memory-operations.js";
import type { RunWatchdog, RunWatchdogLimits } from "./run-watchdog.js";
import {
  createScheduleOp,
  deleteScheduleOp,
  type EvaluateScheduleInput,
  evaluateSchedule,
  type ManageScheduleCommand,
  manageSchedule,
  runScheduleNowOp,
  type ScheduleEvaluationResult,
  ScheduleRunner,
  updateScheduleOp,
} from "./schedule-runner.js";
import { TaskWatchdog } from "./task-watchdog.js";
import {
  createStandaloneSessionOp,
  createTopicOp,
  explainFileOp,
  getStageLoopViewOp,
  handoffSessionOp,
  listCheckpointsOp,
  rewindCheckpointOp,
  updateTaskMetaOp,
} from "./v2-operations.js";

export * from "./desk-types.js";

export class DeskCoordinator {
  readonly store: CommandDeskStore;
  readonly events = new DeskEventBus();
  private readonly activeWorkers = new Map<
    string,
    { controller: AbortController; watchdog?: RunWatchdog }
  >();
  private readonly activeForeground = new Set<string>();
  private readonly activeSteerHandlers = new Map<string, (text: string) => boolean>();
  private readonly callbackState: DeskCallbackState = {
    activeDrain: null,
    activeController: null,
    activeBatch: [],
    scheduled: false,
  };
  private closed = false;
  private readonly scheduleRunner: ScheduleRunner;
  private readonly taskWatchdog: TaskWatchdog;
  private readonly ctx: DeskRuntimeContext;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runner: DeskAgentRunner,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly globalMemoryDir: string | null = env.DESK_GLOBAL_MEMORY_DIR?.trim() || null,
    private readonly defaultWorkspacesDir: string | null = env.DESK_WORKSPACES_DIR?.trim() || null,
  ) {
    this.store = new CommandDeskStore(db);
    this.ctx = {
      db: this.db,
      store: this.store,
      runner: this.runner,
      events: this.events,
      env: this.env,
      globalMemoryDir: this.globalMemoryDir,
      defaultWorkspacesDir: this.defaultWorkspacesDir,
      createTopic: (input) => this.createTopic(input),
      activeWorkers: this.activeWorkers,
      activeForeground: this.activeForeground,
      activeSteerHandlers: this.activeSteerHandlers,
      callbackState: this.callbackState,
      isClosed: () => this.closed,
      readWatchdogLimits: () => this.readWatchdogLimits(),
      touchTopicFocusLease: (topicId, nowMs) => this.touchTopicFocusLease(topicId, nowMs),
      ensureSystemBots: () => this.ensureSystemBots(),
      emitUpdate: (reason, refs) => this.emitUpdate(reason, refs),
      emitStreamEvent: (event, data) => this.emitStreamEvent(event, data),
      enqueueDeskUpdate: (dedupKey, update) => this.enqueueDeskUpdate(dedupKey, update),
      scheduleCallbackDrain: () => this.scheduleCallbackDrain(),
      preemptCallbackDrain: () => this.preemptCallbackDrain(),
      runGuarded: (label, fn) => this.runGuarded(label, fn),
      runWorkerInBackground: (workerSessionId, task) =>
        runWorkerInBackgroundOp(this.ctx, workerSessionId, task),
    };
    this.scheduleRunner = new ScheduleRunner({
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      onTick: () => this.runDueSchedules(),
    });
    this.taskWatchdog = new TaskWatchdog(this.ctx, {
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_WATCHDOG_POLL_MS) ?? 15_000,
      stallThresholdMs: parsePositiveIntEnv(this.env.DESK_TASK_STALL_MS) ?? 120_000,
    });
    this.reconcileOrphansOnStartup();
    if (this.env.DESK_DISABLE_SCHEDULE_RUNNER !== "1") {
      this.scheduleRunner.start();
    }
    if (this.env.DESK_DISABLE_WATCHDOG !== "1") {
      this.taskWatchdog.start();
    }
    this.scheduleCallbackDrain();
  }

  private readWatchdogLimits(): RunWatchdogLimits | undefined {
    const idleMs = parsePositiveIntEnv(this.env.DESK_WORKER_IDLE_MS);
    const hardMs = parsePositiveIntEnv(this.env.DESK_WORKER_HARD_TIMEOUT_MS);
    return {
      idleWindowMs: {
        ...(idleMs !== undefined
          ? { idle_model: idleMs, idle_text: idleMs, idle_tool: idleMs }
          : { idle_tool: 25_000 }),
      },
      ...(hardMs !== undefined ? { runTimeoutMs: hardMs, chainTimeoutMs: hardMs } : {}),
    };
  }

  private reconcileOrphansOnStartup(): void {
    const orphanUpdates: DeskQueuedUpdate[] = [];
    this.store.transaction(() => {
      this.store.failOrphanSecretaryRuns();
      const orphans = this.store.listOrphanRunningWorkers();
      if (orphans.length === 0) return;
      this.ensureSystemBots();
      for (const orphan of orphans) {
        this.store.failAllRunningRuns(orphan.worker.id, "interrupted");
        if (orphan.worker.workerState === "human_taken_over") continue;
        const summary = `服务重启导致「${orphan.topicTitle}」后台任务中断，已安全收口，请确认是否重派。`;
        const receipt = workerReceiptSchema.parse({
          status: "interrupted",
          summary,
          blocker: "restart_interrupted",
        });
        this.store.saveWorkerReceipt(orphan.worker.id, receipt, "stalled");
        const existingOpen = this.store.findOpenAttentionForWorker(
          orphan.worker.id,
          "STALLED_OR_ERROR",
          "restart_interrupted",
        );
        if (!existingOpen) {
          this.store.createAttentionItem({
            type: "STALLED_OR_ERROR",
            topicId: orphan.worker.topicId,
            workerSessionId: orphan.worker.id,
            payload: {
              status: "interrupted",
              summary,
              blocker: "restart_interrupted",
              ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
            },
          });
        }
        orphanUpdates.push({
          kind: "worker_interrupted",
          wakeSecretary: true,
          topicId: orphan.worker.topicId,
          topicTitle: orphan.topicTitle,
          workerSessionId: orphan.worker.id,
          workerName: orphan.worker.name,
          summary,
          blocker: "restart_interrupted",
          retryBudget: 0,
          ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
          timestamp: new Date().toISOString(),
        });
      }
    });
    for (const update of orphanUpdates) {
      if (update.workerSessionId) {
        this.enqueueDeskUpdate(`worker:${update.workerSessionId}`, update);
      }
    }
  }

  getPaidLlmCallCount(): number {
    return this.runner.getPaidLlmCallCount();
  }

  private getFocusLeaseMs(): number {
    return parsePositiveIntEnv(this.env.DESK_FOCUS_LEASE_MS) ?? 120_000;
  }

  touchTopicFocusLease(topicId: string, nowMs = Date.now()): number {
    const expiresAt = nowMs + this.getFocusLeaseMs();
    this.store.transaction(() => {
      setTopicFocusLease(this.db, topicId, expiresAt);
    });
    return expiresAt;
  }

  isTopicFocusLeaseActive(topicId: string, nowMs = Date.now()): boolean {
    return this.store.transaction(() => {
      const expiresAt = getTopicFocusLease(this.db, topicId);
      if (expiresAt === null) return false;
      if (nowMs >= expiresAt) {
        deleteTopicFocusLease(this.db, topicId);
        return false;
      }
      return true;
    });
  }

  dispatchWorker = (input: Parameters<typeof dispatchWorker>[2]) =>
    dispatchWorker(this.db, this.store, input);
  recordWorkerReceipt = (
    workerSessionId: string,
    rawReceipt: unknown,
    options?: { emitAttention?: boolean; extraPayload?: Record<string, unknown> },
  ) => recordWorkerReceipt(this.store, workerSessionId, rawReceipt, options);
  manageSchedule = (command: ManageScheduleCommand) => manageSchedule(this.store, command);

  evaluateScheduleWithLease(
    input: EvaluateScheduleInput,
    nowMs = Date.now(),
  ):
    | ScheduleEvaluationResult
    | { executed: false; reason: "focus_lease_active"; attentionCreated: false } {
    const schedule = this.store.transaction(
      () => this.store.getSchedule(input.scheduleId),
      "BEGIN",
    );
    if (schedule && this.isTopicFocusLeaseActive(schedule.topicId, nowMs)) {
      return { executed: false, reason: "focus_lease_active", attentionCreated: false };
    }
    return evaluateSchedule(this.db, this.store, input);
  }

  getSituationSnapshot(): DeskSituationSnapshot {
    return buildSituationSnapshotOp(this.ctx);
  }

  private ensureSystemBots(): void {
    for (const bot of DESK_SYSTEM_BOTS) {
      this.store.ensureSystemBot(bot);
    }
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

  private enqueueDeskUpdate(dedupKey: string, update: DeskQueuedUpdate): void {
    if (this.closed) return;
    this.store.transaction(() => {
      upsertPendingUpdate(this.db, dedupKey, update);
    });
    if (update.wakeSecretary) {
      this.scheduleCallbackDrain();
    }
  }

  private preemptCallbackDrain(): void {
    if (!this.callbackState.activeController) return;
    const batch = this.callbackState.activeBatch;
    this.callbackState.activeBatch = [];
    this.callbackState.activeController.abort(new Error("preempted_by_user"));
    this.callbackState.activeController = null;
    this.store.transaction(() => {
      for (const item of batch) {
        const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
        if (!hasPendingUpdate(this.db, key)) {
          upsertPendingUpdate(this.db, key, { ...item, wakeSecretary: false });
        }
      }
    });
  }

  private scheduleCallbackDrain(): void {
    if (this.closed || this.callbackState.activeDrain) {
      return;
    }
    const hasWake = this.store.transaction(() => hasWakePendingUpdates(this.db), "BEGIN");
    if (!hasWake || this.callbackState.scheduled) return;
    this.callbackState.scheduled = true;
    setImmediate(() => {
      this.callbackState.scheduled = false;
      if (this.closed || this.callbackState.activeDrain) {
        return;
      }
      const stillHasWake = this.store.transaction(() => hasWakePendingUpdates(this.db), "BEGIN");
      if (!stillHasWake) return;
      const drain = drainCallbackQueueOp(this.ctx)
        .catch((error: unknown) => {
          if (this.closed) return;
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 160);
          console.error(
            JSON.stringify({ type: "desk_background_error", label: "callback_drain", message }),
          );
        })
        .finally(() => {
          if (this.callbackState.activeDrain === drain) {
            this.callbackState.activeDrain = null;
          }
          if (!this.closed) {
            this.scheduleCallbackDrain();
          }
        });
      this.callbackState.activeDrain = drain;
    });
  }

  private buildTopicView(topic: Topic): DeskTopicView {
    const workers = this.store.listWorkerSessions(topic.id);
    const workerSummaries: DeskWorkerSummary[] = workers.map((worker) => ({
      ...worker,
      activeRunId: this.store.getActiveRunId(worker.id),
    }));
    return {
      ...topic,
      workers: workerSummaries,
    };
  }

  getRuntimeInfo(): DeskRuntimeInfo {
    return { aiMode: "live", modelId: this.env.OPENAI_MODEL?.trim() || null };
  }

  getDeskSnapshot(): DeskSnapshot {
    return this.store.transaction(() => {
      const secretary: SecretarySession = this.store.ensureSecretarySession();
      const standaloneSessions = listStandaloneSessionRows(this.db);
      const topics = this.store.listTopics().map((topic) => this.buildTopicView(topic));
      const attentionItems = this.store.listAttentionItems({ status: "open" });
      const schedules = this.store.listSchedules();
      return {
        secretary,
        standaloneSessions,
        topics,
        attentionItems,
        schedules,
        runtime: this.getRuntimeInfo(),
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
        ...(body.memoryDoc !== undefined ? { memoryDoc: body.memoryDoc } : {}),
        ...(body.workspacePath !== undefined ? { workspacePath: body.workspacePath } : {}),
        ...(body.stages !== undefined ? { stages: body.stages } : {}),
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
    return this.store.transaction(() => {
      if (threadId === "secretary") {
        const secretary = this.store.ensureSecretarySession();
        return {
          session: secretary,
          topic: null,
          messages: this.store.listMessages(secretary.id),
          attentionItems: this.store.listAttentionItems({ status: "open" }),
          latestRun: this.store.getLatestRun(secretary.id),
          eventCursor: this.events.cursor(),
          eventEpoch: this.events.eventEpoch,
        };
      }
      const standalone = getStandaloneSessionRow(this.db, threadId);
      if (standalone) {
        const topic = standalone.topicId ? this.store.getTopic(standalone.topicId) : null;
        return {
          session: standalone,
          topic,
          messages: this.store.listMessages(standalone.id),
          attentionItems: this.store.listAttentionItems({
            status: "open",
            ...(standalone.topicId ? { topicId: standalone.topicId } : {}),
          }),
          latestRun: this.store.getLatestRun(standalone.id),
          eventCursor: this.events.cursor(),
          eventEpoch: this.events.eventEpoch,
        };
      }
      const worker = this.store.getWorkerSession(threadId);
      if (!worker) return null;
      const topic = this.store.getTopic(worker.topicId);
      const attentionItems = this.store
        .listAttentionItems({ status: "open", topicId: worker.topicId })
        .filter((item) => item.workerSessionId === worker.id || item.workerSessionId === null);
      return {
        session: worker,
        topic,
        messages: this.store.listMessages(worker.id),
        attentionItems,
        latestRun: this.store.getLatestRun(worker.id),
        eventCursor: this.events.cursor(),
        eventEpoch: this.events.eventEpoch,
      };
    }, "BEGIN");
  }

  sendMessage = (threadId: string, body: DeskSendMessageBody) =>
    sendMessageOp(this.ctx, threadId, body);
  resolveAttentionItem = (
    attentionId: string,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => resolveAttentionItemOp(this.ctx, attentionId, decision, note);
  handBackWorker = (workerId: string) => handBackWorkerOp(this.ctx, workerId);

  listMemory = (filter?: Parameters<typeof listMemoryOp>[1]) => listMemoryOp(this.ctx, filter);

  createMemory = (body: DeskCreateMemoryBody) => createMemoryOp(this.ctx, body);

  updateMemory = (memoryId: string, patch: DeskUpdateMemoryBody) =>
    updateMemoryOp(this.ctx, memoryId, patch);

  deleteMemory = (memoryId: string) => deleteMemoryOp(this.ctx, memoryId);

  openMemoryMirror = (body: DeskOpenMemoryMirrorBody) => openMemoryMirrorOp(this.ctx, body);

  stopWorker = (workerId: string) => stopWorkerOp(this.ctx, workerId);

  getTopicById(topicId: string): Topic | null {
    return this.store.transaction(() => this.store.getTopic(topicId), "BEGIN");
  }

  createStandaloneSession = (body: DeskCreateSessionBody) =>
    createStandaloneSessionOp(this.ctx, body);

  handoffSession = (threadId: string, reason?: string) =>
    handoffSessionOp(this.ctx, threadId, reason);

  getStageLoopView = (topicId: string) => getStageLoopViewOp(this.ctx, topicId);

  updateTaskMeta = (taskId: string, body: DeskUpdateTaskMetaBody) =>
    updateTaskMetaOp(this.ctx, taskId, body);

  listCheckpoints = (topicId: string) => listCheckpointsOp(this.ctx, topicId);

  explainFile = (topicId: string, relPath: string) => explainFileOp(this.ctx, topicId, relPath);

  rewindCheckpoint = (checkpointId: string, options?: Parameters<typeof rewindCheckpointOp>[2]) =>
    rewindCheckpointOp(this.ctx, checkpointId, options);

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

  runScheduleNow(scheduleId: string, options?: { digestInput?: string; nowMs?: number }) {
    return runScheduleNowOp(
      this.db,
      this.store,
      (reason, refs) => this.emitUpdate(reason, refs),
      (input, nowMs) => this.evaluateScheduleWithLease(input, nowMs),
      scheduleId,
      {
        ...options,
        onLaunchWorker: (workerSessionId, taskPrompt) => {
          setImmediate(() =>
            this.runGuarded("schedule_worker_dispatch", () =>
              this.ctx.runWorkerInBackground(workerSessionId, taskPrompt),
            ),
          );
        },
      },
    );
  }

  runDueSchedules(nowMs = Date.now()): void {
    const due = this.store.transaction(
      () => this.store.listDueSchedules(new Date(nowMs).toISOString()),
      "BEGIN",
    );
    for (const schedule of due) {
      if (this.closed) return;
      this.runScheduleNow(schedule.id, { nowMs });
    }
  }

  executeWorkerTurn(
    worker: WorkerSession,
    topic: Topic,
    runId: string,
    task: string,
    signal: AbortSignal,
    isHumanTakeover: boolean,
    onProgress?: (cause: "model" | "text" | "tool") => void,
    onTextDelta?: (delta: string) => void,
    onToolActivity?: (evt: DeskToolActivityEvent) => void,
    setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void,
  ) {
    return executeWorkerTurnOp(
      this.ctx,
      worker,
      topic,
      runId,
      task,
      signal,
      isHumanTakeover,
      onProgress,
      onTextDelta,
      onToolActivity,
      setSteerHandler,
    );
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
    this.callbackState.activeController?.abort(new Error("coordinator_stopped"));
    this.callbackState.activeController = null;
    for (const active of this.activeWorkers.values()) {
      active.watchdog?.dispose();
      active.controller.abort();
    }
    this.activeWorkers.clear();
  }
}
