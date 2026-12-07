import type { DatabaseSync } from "node:sqlite";
import {
  type CreateTopicBody,
  type DeskApplyPageChangeBody,
  type DeskCreateScheduleBody,
  type DeskCreateTopicPageBody,
  type DeskPageDetail,
  type DeskResolveAttentionDecision,
  type DeskResolvePageSuggestionBody,
  type DeskRevertPageBlockBody,
  type DeskRuntimeInfo,
  type DeskSendMessageBody,
  type DeskSendMessageResponse,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskSseEventName,
  type DeskTopicView,
  type DeskUpdateReason,
  type DeskUserEditPageBlockBody,
  type DeskUserMutatePageBlocksBody,
  type DeskWorkerSummary,
  type SecretarySession,
  type Topic,
  type TopicPage,
  type UpdateTopicBody,
  type UserMessage,
  V1_CAPABILITY_PACK_IDS,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import { listPagesByTopic, readPage, readPageDetail } from "../state/pages.js";
import { CommandDeskService } from "./command-desk.js";
import { handBackWorkerOp, resolveAttentionItemOp, stopWorkerOp } from "./desk-actions.js";
import { DeskEventBus, type DeskSseDataMap } from "./desk-events.js";
import { sendMessageOp } from "./desk-foreground.js";
import {
  applyPageChangeOp,
  createPageAnnotationOp,
  createTopicPageOp,
  deletePageAnnotationOp,
  deletePageOp,
  editPageBlockByUserOp,
  exportPageMarkdownOp,
  mutatePageBlocksByUserOp,
  resolvePageSuggestionOp,
  revertPageBlockOp,
  setPageCheckStateOp,
  submitPageAnnotationsOp,
} from "./desk-pages.js";
import { buildSituationSnapshotOp, drainCallbackQueueOp } from "./desk-secretary-runner.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskAgentRunner,
  type DeskCallbackState,
  type DeskQueuedUpdate,
  type DeskRuntimeContext,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  type PageRevisionContext,
  parsePositiveIntEnv,
  summarizePage,
} from "./desk-types.js";
import { runWorkerInBackgroundOp } from "./desk-worker-background.js";
import { executeWorkerTurnOp } from "./desk-worker-turn.js";
import type { RunWatchdog, RunWatchdogLimits } from "./run-watchdog.js";
import {
  createScheduleOp,
  deleteScheduleOp,
  runScheduleNowOp,
  ScheduleRunner,
  updateScheduleOp,
} from "./schedule-runner.js";

export * from "./desk-types.js";

export class DeskCoordinator {
  readonly desk: CommandDeskService;
  readonly store: CommandDeskStore;
  readonly events = new DeskEventBus();
  private readonly activeWorkers = new Map<
    string,
    { controller: AbortController; watchdog?: RunWatchdog }
  >();
  private readonly activeForeground = new Set<string>();
  private readonly activeSteerHandlers = new Map<string, (text: string) => boolean>();
  private readonly pendingUserQueue = new Map<
    string,
    Array<{ submissionId: string; text: string; topicId?: string; message: UserMessage }>
  >();
  private readonly steeredReceipts = new Map<
    string,
    Map<string, { text: string; response: DeskSendMessageResponse }>
  >();
  private readonly pendingUpdates = new Map<string, DeskQueuedUpdate>();
  private readonly takeoverBaselineMsgId = new Map<string, string | null>();
  private readonly autoRetryCountByWorker = new Map<string, number>();
  private readonly focusLeaseUntilByTopic = new Map<string, number>();
  private readonly callbackState: DeskCallbackState = {
    activeDrain: null,
    activeController: null,
    activeBatch: [],
    scheduled: false,
  };
  private closed = false;
  private readonly scheduleRunner: ScheduleRunner;
  private readonly ctx: DeskRuntimeContext;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runner: DeskAgentRunner,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.desk = new CommandDeskService(db);
    this.store = this.desk.store;
    this.ctx = {
      db: this.db,
      desk: this.desk,
      store: this.store,
      runner: this.runner,
      events: this.events,
      env: this.env,
      activeWorkers: this.activeWorkers,
      activeForeground: this.activeForeground,
      activeSteerHandlers: this.activeSteerHandlers,
      pendingUserQueue: this.pendingUserQueue,
      steeredReceipts: this.steeredReceipts,
      pendingUpdates: this.pendingUpdates,
      takeoverBaselineMsgId: this.takeoverBaselineMsgId,
      autoRetryCountByWorker: this.autoRetryCountByWorker,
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
      runWorkerInBackground: (workerSessionId, task, revisionContext) =>
        runWorkerInBackgroundOp(this.ctx, workerSessionId, task, revisionContext),
    };
    this.scheduleRunner = new ScheduleRunner({
      pollIntervalMs: parsePositiveIntEnv(this.env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      onTick: () => this.runDueSchedules(),
    });
    this.reconcileOrphansOnStartup();
    if (this.env.DESK_DISABLE_SCHEDULE_RUNNER !== "1") {
      this.scheduleRunner.start();
    }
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
            pageId: null,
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
          pageId: null,
          pageTitle: null,
          pageVersion: null,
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
    this.focusLeaseUntilByTopic.set(topicId, expiresAt);
    return expiresAt;
  }

  isTopicFocusLeaseActive(topicId: string, nowMs = Date.now()): boolean {
    const expiresAt = this.focusLeaseUntilByTopic.get(topicId);
    if (expiresAt === undefined) return false;
    if (nowMs >= expiresAt) {
      this.focusLeaseUntilByTopic.delete(topicId);
      return false;
    }
    return true;
  }

  evaluateScheduleWithLease(
    input: Parameters<CommandDeskService["evaluateSchedule"]>[0],
    nowMs = Date.now(),
  ):
    | ReturnType<CommandDeskService["evaluateSchedule"]>
    | { executed: false; reason: "focus_lease_active"; attentionCreated: false } {
    const schedule = this.store.transaction(
      () => this.store.getSchedule(input.scheduleId),
      "BEGIN",
    );
    if (schedule && this.isTopicFocusLeaseActive(schedule.topicId, nowMs)) {
      return { executed: false, reason: "focus_lease_active", attentionCreated: false };
    }
    return this.desk.evaluateSchedule(input);
  }

  getSituationSnapshot(): DeskSituationSnapshot {
    return buildSituationSnapshotOp(this.ctx);
  }

  private ensureSystemBots(): void {
    this.store.ensureSystemBot({
      id: DESK_SECRETARY_BOT_ID,
      name: "DeskSecretary",
      color: "blue",
      roleSummary: "全局秘书：拆活、派发/叫停 Worker、读取结构化回执，绝不直接干活。",
      instructions:
        "你是个人 AI 指挥台的唯一全局秘书。只能使用 dispatch_worker、stop_worker、get_worker_receipt、manage_schedule、list_topics。严禁直接搜索、读网页或写 Page。",
      allowedTools: [],
    });
    this.store.ensureSystemBot({
      id: DESK_WORKER_BOT_ID,
      name: "DeskWorker",
      color: "teal",
      roleSummary: "主题 Worker：在隔离 Topic 内调用挂载的能力包产出或更新活 Page。",
      instructions:
        "你是独立主题 Worker。只能在当前 Topic 内读取资料、联网调研并原地更新活 Page，绝不跨 Topic 访问。",
      allowedTools: ["write_page", "write_memory"],
    });
  }

  private emitUpdate(
    reason: DeskUpdateReason,
    refs: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
      pageId?: string | null;
    } = {},
  ): void {
    this.events.publish("desk.updated", {
      reason,
      topicId: refs.topicId ?? null,
      threadId: refs.threadId ?? null,
      workerSessionId: refs.workerSessionId ?? null,
      attentionItemId: refs.attentionItemId ?? null,
      pageId: refs.pageId ?? null,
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
    this.pendingUpdates.set(dedupKey, update);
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
    for (const item of batch) {
      const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
      if (!this.pendingUpdates.has(key)) {
        this.pendingUpdates.set(key, { ...item, wakeSecretary: false });
      }
    }
  }

  private scheduleCallbackDrain(): void {
    if (this.closed || this.activeForeground.has("secretary") || this.callbackState.activeDrain) {
      return;
    }
    const hasWake = [...this.pendingUpdates.values()].some((u) => u.wakeSecretary);
    if (!hasWake || this.callbackState.scheduled) return;
    this.callbackState.scheduled = true;
    setImmediate(() => {
      this.callbackState.scheduled = false;
      if (this.closed || this.activeForeground.has("secretary") || this.callbackState.activeDrain) {
        return;
      }
      const stillHasWake = [...this.pendingUpdates.values()].some((u) => u.wakeSecretary);
      if (!stillHasWake) return;
      const drain = drainCallbackQueueOp(this.ctx).finally(() => {
        if (this.callbackState.activeDrain === drain) {
          this.callbackState.activeDrain = null;
        }
        this.scheduleCallbackDrain();
      });
      this.callbackState.activeDrain = drain;
    });
  }

  private buildTopicView(topic: Topic): DeskTopicView {
    const workers = this.store.listWorkerSessions(topic.id);
    const pages = listPagesByTopic(this.db, topic.id);
    const pageByThread = new Map(pages.map((page) => [page.threadId, page]));
    const workerNameByThread = new Map(workers.map((worker) => [worker.id, worker.name]));
    const workerSummaries: DeskWorkerSummary[] = workers.map((worker) => ({
      ...worker,
      pageId: pageByThread.get(worker.id)?.id ?? null,
      activeRunId: this.store.getActiveRunId(worker.id),
    }));
    return {
      ...topic,
      workers: workerSummaries,
      pages: pages.map((page) =>
        summarizePage(page, page.threadId ? workerNameByThread.get(page.threadId) : undefined),
      ),
    };
  }

  getRuntimeInfo(): DeskRuntimeInfo {
    return this.env.AI_MODE === "live"
      ? { aiMode: "live", modelId: this.env.OPENAI_MODEL?.trim() || null }
      : { aiMode: "mock", modelId: "mock" };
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
        eventCursor: this.events.cursor(),
        eventEpoch: this.events.eventEpoch,
      };
    }, "BEGIN");
  }

  createTopic(input: CreateTopicBody): DeskTopicView {
    const view = this.store.transaction(() => {
      this.store.ensureSecretarySession();
      const topic = this.store.createTopic({
        title: input.title,
        capabilityPackIds: input.capabilityPackIds ?? [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: input.autoDispatch ?? false,
        memoryDoc: input.memoryDoc ?? "",
      });
      return this.buildTopicView(topic);
    });
    this.emitUpdate("topic_created", { topicId: view.id });
    return view;
  }

  updateTopic(
    topicId: string,
    body: UpdateTopicBody,
  ): { status: 200; data: DeskTopicView } | { status: 404; code: "topic_not_found" } {
    const view = this.store.transaction(() => {
      const updated = this.store.updateTopic(topicId, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.memoryDoc !== undefined ? { memoryDoc: body.memoryDoc } : {}),
        ...(body.archived !== undefined ? { archived: body.archived } : {}),
      });
      return updated ? this.buildTopicView(updated) : null;
    });
    if (!view) return { status: 404, code: "topic_not_found" };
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
          page: null,
          attentionItems: this.store.listAttentionItems({ status: "open" }),
          latestRun: this.store.getLatestRun(secretary.id),
          eventCursor: this.events.cursor(),
          eventEpoch: this.events.eventEpoch,
        };
      }
      const worker = this.store.getWorkerSession(threadId);
      if (!worker) return null;
      const topic = this.store.getTopic(worker.topicId);
      const rawPage = readPage(this.db, worker.id);
      const page: TopicPage | null = rawPage ? { ...rawPage, topicId: worker.topicId } : null;
      const attentionItems = this.store
        .listAttentionItems({ status: "open", topicId: worker.topicId })
        .filter((item) => item.workerSessionId === worker.id || item.workerSessionId === null);
      return {
        session: worker,
        topic,
        messages: this.store.listMessages(worker.id),
        page,
        attentionItems,
        latestRun: this.store.getLatestRun(worker.id),
        eventCursor: this.events.cursor(),
        eventEpoch: this.events.eventEpoch,
      };
    }, "BEGIN");
  }

  getPage(pageId: string): DeskPageDetail | null {
    return this.store.transaction(() => readPageDetail(this.db, pageId), "BEGIN");
  }

  setPageCheckState(pageId: string, blockId: string, checked: boolean) {
    return setPageCheckStateOp(this.ctx, pageId, blockId, checked);
  }

  createPageAnnotation(pageId: string, blockId: string, body: string) {
    return createPageAnnotationOp(this.ctx, pageId, blockId, body);
  }

  deletePageAnnotation(pageId: string, annotationId: string) {
    return deletePageAnnotationOp(this.ctx, pageId, annotationId);
  }

  applyPageChange(pageId: string, body: DeskApplyPageChangeBody) {
    return applyPageChangeOp(this.ctx, pageId, body);
  }

  createTopicPage(topicId: string, body: DeskCreateTopicPageBody) {
    return createTopicPageOp(this.ctx, topicId, body);
  }

  deletePage(pageId: string) {
    return deletePageOp(this.ctx, pageId);
  }

  exportPageMarkdown(pageId: string) {
    return exportPageMarkdownOp(this.ctx, pageId);
  }

  editPageBlockByUser(pageId: string, blockId: string, body: DeskUserEditPageBlockBody) {
    return editPageBlockByUserOp(this.ctx, pageId, blockId, body);
  }

  mutatePageBlocksByUser(pageId: string, body: DeskUserMutatePageBlocksBody) {
    return mutatePageBlocksByUserOp(this.ctx, pageId, body);
  }

  revertPageBlock(pageId: string, blockId: string, body: DeskRevertPageBlockBody) {
    return revertPageBlockOp(this.ctx, pageId, blockId, body);
  }

  resolvePageSuggestion(pageId: string, suggestionId: string, body: DeskResolvePageSuggestionBody) {
    return resolvePageSuggestionOp(this.ctx, pageId, suggestionId, body);
  }

  submitPageAnnotations(pageId: string, submissionId: string) {
    return submitPageAnnotationsOp(this.ctx, pageId, submissionId);
  }

  sendMessage(threadId: string, body: DeskSendMessageBody) {
    return sendMessageOp(this.ctx, threadId, body);
  }

  resolveAttentionItem(attentionId: string, decision: DeskResolveAttentionDecision, note?: string) {
    return resolveAttentionItemOp(this.ctx, attentionId, decision, note);
  }

  handBackWorker(workerId: string) {
    return handBackWorkerOp(this.ctx, workerId);
  }

  stopWorker(workerId: string) {
    return stopWorkerOp(this.ctx, workerId);
  }

  listSchedules(topicId?: string) {
    return this.store.transaction(() => this.store.listSchedules(topicId), "BEGIN");
  }

  createSchedule(body: DeskCreateScheduleBody) {
    return createScheduleOp(this.desk, (reason, refs) => this.emitUpdate(reason, refs), body);
  }

  updateSchedule(scheduleId: string, action: "pause" | "resume") {
    return updateScheduleOp(
      this.desk,
      (reason, refs) => this.emitUpdate(reason, refs),
      scheduleId,
      action,
    );
  }

  deleteSchedule(scheduleId: string) {
    return deleteScheduleOp(
      this.desk,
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
      options,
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
    revisionContext?: PageRevisionContext,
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
      revisionContext,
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
    this.pendingUpdates.clear();
    this.pendingUserQueue.clear();
    this.callbackState.activeController?.abort(new Error("coordinator_stopped"));
    this.callbackState.activeController = null;
    for (const active of this.activeWorkers.values()) {
      active.watchdog?.dispose();
      active.controller.abort();
    }
    this.activeWorkers.clear();
  }
}
