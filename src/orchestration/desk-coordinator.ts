import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AttentionItem,
  type BotMessage,
  type CreateTopicBody,
  type DeskApplyPageChangeBody,
  type DeskBlockedToolAttempt,
  type DeskCreateTopicPageBody,
  type DeskPageDetail,
  type DeskPageSummary,
  type DeskResolveAttentionDecision,
  type DeskResolveAttentionResponse,
  type DeskResolvePageSuggestionBody,
  type DeskRevertPageBlockBody,
  type DeskSendMessageBody,
  type DeskSendMessageResponse,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskSseEventName,
  type DeskSubmitPageAnnotationsResponse,
  type DeskTopicView,
  type DeskUpdateReason,
  type DeskUserEditPageBlockBody,
  type DeskUserMutatePageBlocksBody,
  type DeskWorkerSummary,
  type Message,
  type PageAnnotation,
  type PageBlockMutation,
  type PageChange,
  type PageCheckState,
  type PageWriteResult,
  type SecretarySession,
  type Topic,
  type TopicPage,
  type UserMessage,
  V1_CAPABILITY_PACK_IDS,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import {
  addPageAnnotation,
  commitPageBatch,
  commitPageWithPresetBlocks,
  createTopicPageByUser,
  deletePageAnnotation,
  deletePageBlockByUser,
  editPageBlockByUser,
  getPageTopicId,
  insertPageBlockByUser,
  listPagesByTopic,
  readPage,
  readPageById,
  readPageByIdForTopic,
  readPageDetail,
  resolvePageBlockSuggestion,
  revertPageBlockRevision,
  setPageBlockCheckState,
  updatePageAnnotationsStatus,
} from "../state/pages.js";
import {
  CommandDeskService,
  type DispatchWorkerResult,
  type TopicSummaryView,
} from "./command-desk.js";
import { DeskEventBus, type DeskSseDataMap } from "./desk-events.js";
import { RunWatchdog, type RunWatchdogLimits, type TimeoutCause } from "./run-watchdog.js";

const MAX_CALLBACK_AUTO_RETRIES = 1;

function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export const DESK_SECRETARY_BOT_ID = "desk-secretary";
export const DESK_WORKER_BOT_ID = "desk-worker";

export interface PageRevisionItem {
  annotationId: string;
  blockId: string;
  blockExcerpt: string;
  body: string;
}

export interface PageRevisionContext {
  pageId: string;
  annotations: PageRevisionItem[];
}

export interface DeskSituationTopic {
  topicId: string;
  title: string;
  memoryExcerpt: string;
  openAttentionCount: number;
  workers: Array<{
    workerSessionId: string;
    name: string;
    state: string;
    pageId: string | null;
    latestReceiptOneLiner: string | null;
  }>;
  pages: Array<{
    pageId: string;
    kind: "hub" | "subpage";
    title: string;
    version: number;
  }>;
}

export interface DeskSituationSnapshot {
  openAttentionCount: number;
  topics: DeskSituationTopic[];
}

export interface TopicPageSkeleton {
  pageId: string;
  title: string;
  version: number;
  blockIds: string[];
}

export type DeskQueuedUpdateKind =
  | "worker_done"
  | "worker_waiting_user"
  | "worker_stalled"
  | "worker_error"
  | "worker_interrupted"
  | "worker_handback"
  | "dispatch_canceled";

export interface DeskQueuedUpdate {
  kind: DeskQueuedUpdateKind;
  wakeSecretary: boolean;
  topicId: string;
  topicTitle: string;
  workerSessionId: string | null;
  workerName: string | null;
  summary: string;
  pageId: string | null;
  pageTitle: string | null;
  pageVersion: number | null;
  pageBlockCount?: number | null;
  changedBlockCount?: number | null;
  verifiedArtifact?: boolean;
  blocker: string | null;
  needsUserInput?: string | null;
  decisionOptions?: readonly string[];
  retryBudget?: number;
  originalTask?: string;
  timestamp: string;
}

export interface DeskToolActivityEvent {
  phase: "started" | "finished";
  toolName: string;
  phrase: string;
  detail: string | null;
  isError?: boolean;
  durationMs?: number;
}

export interface SecretaryRunnerTools {
  dispatchWorker(input: {
    topicId: string;
    brief?: string;
    prompt?: string;
    task: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    pageId?: string;
    extraPayload?: Record<string, unknown>;
  }): DispatchWorkerResult;
  stopWorker(input: { workerSessionId: string }): unknown;
  getWorkerReceipt(input: { workerSessionId: string }): unknown;
  manageSchedule(input: {
    action: "create" | "pause" | "resume" | "delete" | "list";
    topicId?: string;
    scheduleId?: string;
    kind?: "once" | "recurring";
    cronExpr?: string;
    runAt?: string;
    taskPrompt?: string;
  }): unknown;
  listTopics(): TopicSummaryView[];
}

export interface SecretaryTurnInput {
  runId: string;
  threadId: string;
  inputText: string;
  history: readonly Message[];
  situation: DeskSituationSnapshot;
  isCallbackTurn?: boolean;
  allowCallbackDispatch?: boolean;
  silentUpdates?: readonly DeskQueuedUpdate[];
  preferredTopicId?: string;
  revisionContext?: PageRevisionContext & { workerSessionId: string };
  topics: TopicSummaryView[];
  signal: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (event: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  tools: SecretaryRunnerTools;
}

export interface SecretaryTurnOutput {
  replyText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  dispatchedTopicId?: string;
  dispatchedBrief?: string;
  dispatchedPrompt?: string;
  workerSessionId?: string;
  attentionItemId?: string;
}

export interface WorkerTurnInput {
  runId: string;
  threadId: string;
  topic: Topic;
  worker: WorkerSession;
  inputText: string;
  history: readonly Message[];
  topicPageSkeletons: readonly TopicPageSkeleton[];
  page: TopicPage | null;
  revisionContext?: PageRevisionContext;
  signal: AbortSignal;
  isHumanTakeover: boolean;
  onProgress?: (cause: "model" | "text" | "tool") => void;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (event: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  readTopicMemory(targetTopicId: string, query?: string): unknown;
  writeMemory(
    content: string,
  ):
    | { accepted: true }
    | { accepted: false; code: "inactive_run" | "memory_already_staged" | "memory_too_large" };
  readPage(target?: { topicId?: string; pageId?: string }): unknown;
  writePage(change: PageChange, target?: { topicId?: string; pageId?: string }): PageWriteResult;
  escalateToSecretary?(input: {
    reason: string;
    targetTopicHint?: string;
    suggestedAction?: string;
  }): {
    accepted: boolean;
    attentionItemId?: string;
  };
  resolveTargetTopicId(toolName: string, args: unknown): string | undefined;
}

export interface WorkerTurnOutput {
  replyText: string;
  receipt: WorkerReceipt;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  pageId: string | null;
  blockCount?: number;
  decisionOptions?: string[];
}

export interface DeskAgentRunner {
  getPaidLlmCallCount(): number;
  auditDispatchWorker?(input: { runId: string; threadId: string; args: unknown }): void;
  formatDeskUpdates(updates: readonly DeskQueuedUpdate[]): string;
  formatDeskDispatch(info: {
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    brief: string;
    prompt: string;
  }): string;
  runSecretaryTurn(input: SecretaryTurnInput): Promise<SecretaryTurnOutput>;
  runWorkerTurn(input: WorkerTurnInput): Promise<WorkerTurnOutput>;
}

function summarizePage(page: TopicPage, workerName?: string): DeskPageSummary {
  const firstLine =
    page.blocks[0]?.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  const title =
    page.title.trim() ||
    firstLine.replace(/^#+\s*/, "").slice(0, 48) ||
    (workerName ? `${workerName} · 活页` : "主题活页");
  const preview = page.blocks
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join(" · ")
    .slice(0, 140);
  return {
    id: page.id,
    topicId: page.topicId,
    threadId: page.threadId,
    kind: page.kind,
    title,
    version: page.version,
    updatedAt: page.updatedAt,
    blockCount: page.blocks.length,
    preview,
  };
}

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
  private activeCallbackDrain: Promise<void> | null = null;
  private activeCallbackController: AbortController | null = null;
  private activeCallbackBatch: DeskQueuedUpdate[] = [];
  private callbackScheduled = false;
  private closed = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runner: DeskAgentRunner,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.desk = new CommandDeskService(db);
    this.store = this.desk.store;
    this.reconcileOrphansOnStartup();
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
    return this.buildSituationSnapshot();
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

  private preemptCallbackDrain(): void {
    if (!this.activeCallbackController) return;
    const batch = this.activeCallbackBatch;
    this.activeCallbackBatch = [];
    this.activeCallbackController.abort(new Error("preempted_by_user"));
    this.activeCallbackController = null;
    for (const item of batch) {
      const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
      if (!this.pendingUpdates.has(key)) {
        this.pendingUpdates.set(key, { ...item, wakeSecretary: false });
      }
    }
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

  getDeskSnapshot(): DeskSnapshot {
    return this.store.transaction(() => {
      const secretary: SecretarySession = this.store.ensureSecretarySession();
      const topics = this.store.listTopics().map((topic) => this.buildTopicView(topic));
      const attentionItems = this.store.listAttentionItems({ status: "open" });
      return {
        secretary,
        topics,
        attentionItems,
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

  setPageCheckState(
    pageId: string,
    blockId: string,
    checked: boolean,
  ):
    | { status: 200; checkState: PageCheckState }
    | { status: 404; code: "page_not_found" | "unknown_block" } {
    const res = this.store.transaction(() =>
      setPageBlockCheckState(this.db, { pageId, blockId, checked }),
    );
    if (!res.ok) {
      return {
        status: 404,
        code: res.code === "unknown_block" ? "unknown_block" : "page_not_found",
      };
    }
    const topicId = this.store.transaction(() => getPageTopicId(this.db, pageId), "BEGIN");
    this.emitUpdate("page_updated", { topicId, pageId });
    return { status: 200, checkState: res.checkState };
  }

  createPageAnnotation(
    pageId: string,
    blockId: string,
    body: string,
  ):
    | { status: 201; annotation: PageAnnotation }
    | { status: 404; code: "page_not_found" | "unknown_block" } {
    const res = this.store.transaction(() => addPageAnnotation(this.db, { pageId, blockId, body }));
    if (!res.ok) {
      return {
        status: 404,
        code: res.code === "unknown_block" ? "unknown_block" : "page_not_found",
      };
    }
    const topicId = this.store.transaction(() => getPageTopicId(this.db, pageId), "BEGIN");
    if (topicId) this.touchTopicFocusLease(topicId);
    this.emitUpdate("page_updated", { topicId, pageId });
    return { status: 201, annotation: res.annotation };
  }

  deletePageAnnotation(
    pageId: string,
    annotationId: string,
  ):
    | { status: 200; id: string }
    | { status: 404; code: "page_not_found" | "annotation_not_found" } {
    const res = this.store.transaction(() =>
      deletePageAnnotation(this.db, { pageId, annotationId }),
    );
    if (!res.ok) {
      return {
        status: 404,
        code: res.code === "annotation_not_found" ? "annotation_not_found" : "page_not_found",
      };
    }
    const topicId = this.store.transaction(() => getPageTopicId(this.db, pageId), "BEGIN");
    this.emitUpdate("page_updated", { topicId, pageId });
    return { status: 200, id: res.id };
  }

  applyPageChange(
    pageId: string,
    body: DeskApplyPageChangeBody,
  ):
    | { status: 200; page: DeskPageDetail }
    | { status: 403; code: "secretary_forbidden" | "cross_topic_denied" | "capability_not_mounted" }
    | { status: 404; code: "page_not_found" | "worker_not_found" | "unknown_block" }
    | { status: 409; code: "stale_version" | "cannot_delete_last_block" } {
    const result = this.store.transaction<
      | { status: 200; page: DeskPageDetail }
      | {
          status: 403;
          code: "secretary_forbidden" | "cross_topic_denied" | "capability_not_mounted";
        }
      | { status: 404; code: "page_not_found" | "worker_not_found" | "unknown_block" }
      | { status: 409; code: "stale_version" | "cannot_delete_last_block" }
    >(() => {
      if (body.workerSessionId === "secretary") {
        return { status: 403, code: "secretary_forbidden" };
      }
      const kind = this.store.getThreadKind(body.workerSessionId);
      if (kind === "secretary") {
        return { status: 403, code: "secretary_forbidden" };
      }
      const worker = this.store.getWorkerSession(body.workerSessionId);
      if (!worker) return { status: 404, code: "worker_not_found" };
      const existing = readPageById(this.db, pageId);
      if (!existing) return { status: 404, code: "page_not_found" };
      if (worker.topicId !== existing.topicId) {
        return { status: 403, code: "cross_topic_denied" };
      }
      const topic = this.store.getTopic(worker.topicId);
      if (!topic?.capabilityPackIds.includes("topic_page_rw")) {
        return { status: 403, code: "capability_not_mounted" };
      }
      const committed = commitPageBatch(this.db, {
        pageId,
        expectedVersion: body.change.expectedVersion,
        changes: [body.change],
        ...(body.changeSummary ? { changeSummary: body.changeSummary } : {}),
      });
      if (!committed.ok) {
        if (committed.code === "stale_version" || committed.code === "cannot_delete_last_block") {
          return { status: 409, code: committed.code };
        }
        return {
          status: 404,
          code: committed.code === "unknown_block" ? "unknown_block" : "page_not_found",
        };
      }
      return { status: 200, page: committed.page };
    });

    if (result.status === 200) {
      this.emitUpdate("page_updated", {
        topicId: result.page.topicId,
        threadId: result.page.threadId,
        workerSessionId: result.page.threadId,
        pageId: result.page.id,
      });
    }
    return result;
  }

  createTopicPage(
    topicId: string,
    body: DeskCreateTopicPageBody,
  ):
    | { status: 201; page: DeskPageDetail }
    | { status: 404; code: "topic_not_found" }
    | { status: 409; code: "hub_page_exists" } {
    const res = this.store.transaction(() => {
      const primaryWorker = this.store.listWorkerSessions(topicId)[0] ?? null;
      return createTopicPageByUser(this.db, {
        topicId,
        kind: body.kind,
        title: body.title,
        ...(body.blocks ? { blocks: body.blocks } : {}),
        threadId: primaryWorker?.id ?? null,
      });
    });
    if (!res.ok) {
      return res.code === "hub_page_exists"
        ? { status: 409, code: "hub_page_exists" }
        : { status: 404, code: "topic_not_found" };
    }
    this.emitUpdate("page_updated", {
      topicId: res.page.topicId,
      threadId: res.page.threadId,
      workerSessionId: res.page.threadId,
      pageId: res.page.id,
    });
    return { status: 201, page: res.page };
  }

  editPageBlockByUser(
    pageId: string,
    blockId: string,
    body: DeskUserEditPageBlockBody,
  ):
    | { status: 200; page: DeskPageDetail }
    | { status: 404; code: "page_not_found" | "unknown_block" }
    | { status: 409; code: "stale_block_version" } {
    const res = this.store.transaction(() =>
      editPageBlockByUser(this.db, {
        pageId,
        blockId,
        ...(body.text !== undefined ? { text: body.text } : {}),
        ...(body.locked !== undefined ? { locked: body.locked } : {}),
        ...(body.expectedBlockVersion !== undefined
          ? { expectedBlockVersion: body.expectedBlockVersion }
          : {}),
      }),
    );
    if (!res.ok) {
      return res.code === "stale_block_version"
        ? { status: 409, code: "stale_block_version" }
        : { status: 404, code: res.code };
    }
    this.touchTopicFocusLease(res.page.topicId);
    this.emitUpdate("page_updated", {
      topicId: res.page.topicId,
      threadId: res.page.threadId,
      workerSessionId: res.page.threadId,
      pageId: res.page.id,
    });
    return { status: 200, page: res.page };
  }

  mutatePageBlocksByUser(
    pageId: string,
    body: DeskUserMutatePageBlocksBody,
  ):
    | { status: 200; page: DeskPageDetail }
    | { status: 404; code: "page_not_found" | "unknown_block" }
    | { status: 409; code: "cannot_delete_last_block" } {
    const res = this.store.transaction(() =>
      body.operation === "insert_block"
        ? insertPageBlockByUser(this.db, {
            pageId,
            afterBlockId: body.afterBlockId,
            text: body.text,
          })
        : deletePageBlockByUser(this.db, { pageId, blockId: body.blockId }),
    );
    if (!res.ok) {
      return res.code === "cannot_delete_last_block"
        ? { status: 409, code: "cannot_delete_last_block" }
        : { status: 404, code: res.code };
    }
    this.emitUpdate("page_updated", {
      topicId: res.page.topicId,
      threadId: res.page.threadId,
      workerSessionId: res.page.threadId,
      pageId: res.page.id,
    });
    return { status: 200, page: res.page };
  }

  revertPageBlock(
    pageId: string,
    blockId: string,
    body: DeskRevertPageBlockBody,
  ):
    | { status: 200; page: DeskPageDetail }
    | { status: 404; code: "page_not_found" | "unknown_block" | "revision_not_found" } {
    const res = this.store.transaction(() =>
      revertPageBlockRevision(this.db, {
        pageId,
        blockId,
        ...(body.revisionId ? { revisionId: body.revisionId } : {}),
      }),
    );
    if (!res.ok) return { status: 404, code: res.code };
    this.emitUpdate("page_updated", {
      topicId: res.page.topicId,
      threadId: res.page.threadId,
      workerSessionId: res.page.threadId,
      pageId: res.page.id,
    });
    return { status: 200, page: res.page };
  }

  resolvePageSuggestion(
    pageId: string,
    suggestionId: string,
    body: DeskResolvePageSuggestionBody,
  ):
    | { status: 200; page: DeskPageDetail }
    | { status: 404; code: "page_not_found" | "suggestion_not_found" }
    | { status: 409; code: "suggestion_not_open" } {
    const res = this.store.transaction(() =>
      resolvePageBlockSuggestion(this.db, {
        pageId,
        suggestionId,
        decision: body.decision,
      }),
    );
    if (!res.ok) {
      return res.code === "suggestion_not_open"
        ? { status: 409, code: "suggestion_not_open" }
        : { status: 404, code: res.code };
    }
    this.emitUpdate("page_updated", {
      topicId: res.page.topicId,
      threadId: res.page.threadId,
      workerSessionId: res.page.threadId,
      pageId: res.page.id,
    });
    return { status: 200, page: res.page };
  }

  async submitPageAnnotations(
    pageId: string,
    submissionId: string,
  ): Promise<
    | { status: 200; data: DeskSubmitPageAnnotationsResponse }
    | { status: 404; code: "page_not_found" }
    | {
        status: 409;
        code:
          | "no_open_annotations"
          | "thread_busy"
          | "worker_human_taken_over"
          | "submission_conflict";
      }
  > {
    this.preemptCallbackDrain();
    if (this.activeForeground.has("secretary")) {
      return { status: 409, code: "thread_busy" };
    }

    const prep = this.store.transaction<
      | {
          kind: "replay";
          data: DeskSubmitPageAnnotationsResponse;
        }
      | {
          kind: "dispatched";
          runId: string;
          userMessage: UserMessage;
          assistantMessage: BotMessage;
          topicId: string;
          workerSessionId: string;
          promptText: string;
          revisionItems: PageRevisionItem[];
          submittedAnnotationIds: string[];
          attentionItem: AttentionItem | null;
        }
      | { status: 404; code: "page_not_found" }
      | {
          status: 409;
          code:
            | "no_open_annotations"
            | "thread_busy"
            | "worker_human_taken_over"
            | "submission_conflict";
        }
    >(() => {
      this.store.ensureSecretarySession();
      this.ensureSystemBots();

      const detail = readPageDetail(this.db, pageId);
      if (!detail) return { status: 404, code: "page_not_found" };

      const existing = this.store.findRunBySubmission("secretary", submissionId);
      if (existing) {
        if (!existing.inputMessage.text.includes(`page_id=${detail.id}`)) {
          return { status: 409, code: "submission_conflict" };
        }
        return {
          kind: "replay",
          data: {
            submittedAnnotationIds: [],
            userMessage: existing.inputMessage,
            assistantMessage: existing.assistantMessage,
            attentionItem: null,
            blockedToolAttempts: [],
          },
        };
      }

      const openAnnotations = detail.annotations.filter((ann) => ann.status === "open");
      if (openAnnotations.length === 0) {
        return { status: 409, code: "no_open_annotations" };
      }

      const ownerWorker = detail.threadId
        ? this.store.getWorkerSession(detail.threadId)
        : (this.store.listWorkerSessions(detail.topicId)[0] ?? null);
      if (ownerWorker?.workerState === "human_taken_over") {
        return { status: 409, code: "worker_human_taken_over" };
      }

      if (this.activeForeground.has("secretary")) {
        return { status: 409, code: "thread_busy" };
      }
      this.store.failAllRunningRuns("secretary", "interrupted");

      const topic = this.store.getTopic(detail.topicId);
      const topicTitle = topic?.title ?? detail.topicId;
      const blockMap = new Map(detail.blocks.map((block) => [block.id, block.text]));
      const revisionItems: PageRevisionItem[] = openAnnotations.map((ann) => ({
        annotationId: ann.id,
        blockId: ann.blockId,
        blockExcerpt: (blockMap.get(ann.blockId) ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
        body: ann.body,
      }));
      const lines = revisionItems.map(
        (item, idx) =>
          `${idx + 1}. 区块 blockId="${item.blockId}"（摘录：「${item.blockExcerpt}」）-> 批注：${item.body}`,
      );
      const promptText = [
        `请向主题「${topicTitle}」的 Worker 派发原地修订任务（page_id=${detail.id}，仅做块级修订，严禁重写整页、严禁影响已有勾选状态）：`,
        ...lines,
      ].join("\n");

      const submittedAnnotationIds = openAnnotations.map((ann) => ann.id);
      const started = this.store.startDeskRun({
        threadId: "secretary",
        botId: DESK_SECRETARY_BOT_ID,
        submissionId,
        userText: promptText,
      });

      const dispatchWorkerSessionId = ownerWorker?.id;
      const brief = `按 ${openAnnotations.length} 条批注修订「${topicTitle}」活页`.slice(0, 30);
      this.runner.auditDispatchWorker?.({
        runId: started.runId,
        threadId: "secretary",
        args: {
          topicId: detail.topicId,
          brief,
          prompt: promptText,
          requiresApproval: false,
          ...(dispatchWorkerSessionId ? { workerSessionId: dispatchWorkerSessionId } : {}),
        },
      });

      const dispatch = this.desk.dispatchWorker({
        topicId: detail.topicId,
        brief,
        prompt: promptText,
        task: promptText,
        requiresApproval: false,
        ...(dispatchWorkerSessionId ? { workerSessionId: dispatchWorkerSessionId } : {}),
        pageId: detail.id,
        requestedBy: "secretary",
        approvalConfirmed: true,
        extraPayload: {
          kind: "page_revision",
          pageId: detail.id,
          annotationIds: submittedAnnotationIds,
          annotations: revisionItems,
        },
      });

      if (!dispatch.accepted) {
        this.store.failDeskRun("secretary", started.runId, "internal_error");
        if (dispatch.code === "worker_human_taken_over") {
          return { status: 409, code: "worker_human_taken_over" };
        }
        return { status: 409, code: "thread_busy" };
      }

      updatePageAnnotationsStatus(this.db, {
        pageId: detail.id,
        annotationIds: submittedAnnotationIds,
        status: "submitted",
      });

      const dispatchReply = this.runner.formatDeskDispatch({
        topicId: detail.topicId,
        topicTitle,
        workerSessionId: dispatch.workerSessionId,
        brief,
        prompt: promptText,
      });
      const assistantMessage = this.store.completeDeskRun({
        threadId: "secretary",
        runId: started.runId,
        botId: DESK_SECRETARY_BOT_ID,
        replyText: dispatchReply,
      });

      return {
        kind: "dispatched",
        runId: started.runId,
        userMessage: started.inputMessage,
        assistantMessage,
        topicId: detail.topicId,
        workerSessionId: dispatch.workerSessionId,
        promptText,
        revisionItems,
        submittedAnnotationIds,
        attentionItem: null,
      };
    });

    if ("status" in prep) return prep;
    if (prep.kind === "replay") return { status: 200, data: prep.data };

    const revisionContext: PageRevisionContext = {
      pageId,
      annotations: prep.revisionItems,
    };

    this.emitUpdate("page_updated", {
      topicId: prep.topicId,
      threadId: "secretary",
      workerSessionId: prep.workerSessionId,
      pageId,
    });
    this.emitUpdate("worker_updated", {
      topicId: prep.topicId,
      threadId: prep.workerSessionId,
      workerSessionId: prep.workerSessionId,
      pageId,
    });

    setImmediate(() =>
      this.runGuarded("worker_background_revision", () =>
        this.runWorkerInBackground(prep.workerSessionId, prep.promptText, revisionContext),
      ),
    );

    return {
      status: 200,
      data: {
        submittedAnnotationIds: prep.submittedAnnotationIds,
        userMessage: prep.userMessage,
        assistantMessage: prep.assistantMessage,
        attentionItem: prep.attentionItem,
        blockedToolAttempts: [],
      },
    };
  }

  async sendMessage(
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | { status: 200; data: DeskSendMessageResponse }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "worker_human_taken_over" | "submission_conflict" }
  > {
    if (threadId === "secretary") {
      this.preemptCallbackDrain();
    }

    const admission = this.store.transaction<
      | {
          kind: "replay";
          data: DeskSendMessageResponse;
        }
      | {
          kind: "steered";
          sessionKind: "secretary" | "worker";
          userMessage: UserMessage;
          worker: WorkerSession | null;
        }
      | {
          kind: "admitted";
          sessionKind: "secretary" | "worker";
          runId: string;
          inputMessage: UserMessage;
          worker?: WorkerSession;
          topic?: Topic;
        }
      | { status: 404; code: "thread_not_found" }
      | { status: 409; code: "thread_busy" | "submission_conflict" }
    >(() => {
      if (threadId === "secretary") {
        this.store.ensureSecretarySession();
      }
      const kind = this.store.getThreadKind(threadId);
      if (!kind) return { status: 404, code: "thread_not_found" };

      const existing = this.store.findRunBySubmission(threadId, body.submissionId);
      if (existing) {
        if (existing.inputMessage.text !== body.text) {
          return { status: 409, code: "submission_conflict" };
        }
        const worker = kind === "worker" ? this.store.getWorkerSession(threadId) : null;
        return {
          kind: "replay",
          data: {
            userMessage: existing.inputMessage,
            assistantMessage: existing.assistantMessage,
            workerSession: worker,
            attentionItem: null,
            blockedToolAttempts: [],
          },
        };
      }

      const steeredPrev = this.steeredReceipts.get(threadId)?.get(body.submissionId);
      if (steeredPrev) {
        if (steeredPrev.text !== body.text) {
          return { status: 409, code: "submission_conflict" };
        }
        return { kind: "replay", data: steeredPrev.response };
      }

      this.ensureSystemBots();

      if (this.activeForeground.has(threadId)) {
        const msgId = this.store.appendUserMessage(threadId, body.text);
        const userMessage: UserMessage = {
          author: "user",
          id: msgId,
          text: body.text,
          createdAt: new Date().toISOString(),
        };
        const worker =
          kind === "worker"
            ? (this.store.updateWorkerState(threadId, "human_taken_over") ??
              this.store.getWorkerSession(threadId))
            : null;
        return {
          kind: "steered",
          sessionKind: kind,
          userMessage,
          worker,
        };
      }

      if (kind === "worker") {
        // Bypass human intervention immediately preempts background worker run if one is active.
        const runningBg = this.activeWorkers.get(threadId);
        if (runningBg) {
          runningBg.watchdog?.dispose();
          runningBg.controller.abort();
          this.activeWorkers.delete(threadId);
        }
        this.autoRetryCountByWorker.delete(threadId);
        const activeRunId = this.store.getActiveRunId(threadId);
        if (activeRunId) {
          this.store.failDeskRun(threadId, activeRunId, "interrupted");
        }
        const prevWorker = this.store.getWorkerSession(threadId);
        if (prevWorker && prevWorker.workerState !== "human_taken_over") {
          const existingMsgs = this.store.listMessages(threadId);
          this.takeoverBaselineMsgId.set(threadId, existingMsgs.at(-1)?.id ?? null);
        }
        const worker = this.store.updateWorkerState(threadId, "human_taken_over");
        if (!worker) return { status: 404, code: "thread_not_found" };
        const topic = this.store.getTopic(worker.topicId);
        if (!topic) return { status: 404, code: "thread_not_found" };
        const started = this.store.startDeskRun({
          threadId,
          botId: DESK_WORKER_BOT_ID,
          submissionId: body.submissionId,
          userText: body.text,
        });
        return {
          kind: "admitted",
          sessionKind: "worker",
          runId: started.runId,
          inputMessage: started.inputMessage,
          worker,
          topic,
        };
      }

      // If a preempted callback run was still finishing up, mark it interrupted before admitting user turn.
      this.store.failAllRunningRuns(threadId, "interrupted");
      this.autoRetryCountByWorker.clear();
      const started = this.store.startDeskRun({
        threadId,
        botId: DESK_SECRETARY_BOT_ID,
        submissionId: body.submissionId,
        userText: body.text,
      });
      return {
        kind: "admitted",
        sessionKind: "secretary",
        runId: started.runId,
        inputMessage: started.inputMessage,
      };
    });

    if ("status" in admission) return admission;
    if (admission.kind === "replay") return { status: 200, data: admission.data };

    if (admission.kind === "steered") {
      const response: DeskSendMessageResponse = {
        userMessage: admission.userMessage,
        assistantMessage: null,
        workerSession: admission.worker,
        attentionItem: null,
        blockedToolAttempts: [],
      };
      let threadSteers = this.steeredReceipts.get(threadId);
      if (!threadSteers) {
        threadSteers = new Map();
        this.steeredReceipts.set(threadId, threadSteers);
      }
      threadSteers.set(body.submissionId, { text: body.text, response });
      this.emitUpdate("message_committed", {
        threadId,
        ...(admission.worker
          ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
          : {}),
      });
      const delivered = this.activeSteerHandlers.get(threadId)?.(body.text) ?? false;
      if (!delivered) {
        const q = this.pendingUserQueue.get(threadId) ?? [];
        q.push({
          submissionId: body.submissionId,
          text: body.text,
          ...(body.topicId ? { topicId: body.topicId } : {}),
          message: admission.userMessage,
        });
        this.pendingUserQueue.set(threadId, q);
      }
      return { status: 200, data: response };
    }

    this.activeForeground.add(threadId);
    this.emitUpdate("message_committed", {
      threadId,
      ...(admission.worker
        ? { topicId: admission.worker.topicId, workerSessionId: admission.worker.id }
        : {}),
    });
    if (admission.sessionKind === "worker" && admission.topic) {
      this.emitUpdate("worker_updated", {
        topicId: admission.topic.id,
        threadId,
        workerSessionId: threadId,
      });
    }
    this.emitStreamEvent("desk.run_started", {
      threadId,
      runId: admission.runId,
      role: admission.sessionKind,
      topicId: admission.topic?.id ?? body.topicId ?? null,
    });

    setImmediate(() =>
      this.runGuarded("foreground_submission", () =>
        this.runForegroundSubmission({
          threadId,
          sessionKind: admission.sessionKind,
          runId: admission.runId,
          inputMessage: admission.inputMessage,
          inputText: body.text,
          ...(body.topicId ? { preferredTopicId: body.topicId } : {}),
          ...(admission.worker ? { worker: admission.worker } : {}),
          ...(admission.topic ? { topic: admission.topic } : {}),
        }),
      ),
    );

    return {
      status: 200,
      data: {
        userMessage: admission.inputMessage,
        assistantMessage: null,
        workerSession: admission.worker ?? null,
        attentionItem: null,
        blockedToolAttempts: [],
      },
    };
  }

  private async runForegroundSubmission(input: {
    threadId: string;
    sessionKind: "secretary" | "worker";
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    preferredTopicId?: string;
    worker?: WorkerSession;
    topic?: Topic;
  }): Promise<void> {
    const controller = new AbortController();
    const { threadId } = input;
    try {
      if (input.sessionKind === "secretary") {
        const out = await this.executeSecretaryRun({
          runId: input.runId,
          inputMessage: input.inputMessage,
          inputText: input.inputText,
          ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
          signal: controller.signal,
          onTextDelta: (delta) =>
            this.emitStreamEvent("desk.text_delta", {
              threadId,
              runId: input.runId,
              role: "secretary",
              delta,
            }),
          onToolActivity: (evt) =>
            this.emitStreamEvent("desk.tool_activity", {
              threadId,
              runId: input.runId,
              role: "secretary",
              topicId: input.preferredTopicId ?? null,
              ...evt,
            }),
          setSteerHandler: (handler) => {
            if (handler) this.activeSteerHandlers.set(threadId, handler);
            else this.activeSteerHandlers.delete(threadId);
          },
        });
        this.emitStreamEvent("desk.run_finished", {
          threadId,
          runId: input.runId,
          role: "secretary",
          topicId: out.workerSession?.topicId ?? out.attentionItem?.topicId ?? null,
          status: "completed",
          blockedToolAttempts: out.blockedToolAttempts,
        });
      } else if (input.worker && input.topic) {
        const out = await this.executeWorkerTurn(
          input.worker,
          input.topic,
          input.runId,
          input.inputText,
          controller.signal,
          true,
          undefined,
          undefined,
          (delta) =>
            this.emitStreamEvent("desk.text_delta", {
              threadId,
              runId: input.runId,
              role: "worker",
              delta,
            }),
          (evt) =>
            this.emitStreamEvent("desk.tool_activity", {
              threadId,
              runId: input.runId,
              role: "worker",
              topicId: input.topic?.id ?? null,
              ...evt,
            }),
          (handler) => {
            if (handler) this.activeSteerHandlers.set(threadId, handler);
            else this.activeSteerHandlers.delete(threadId);
          },
        );
        this.emitStreamEvent("desk.run_finished", {
          threadId,
          runId: input.runId,
          role: "worker",
          topicId: input.topic.id,
          status: "completed",
          blockedToolAttempts: out.blockedToolAttempts,
        });
        this.emitUpdate(out.pageUpdated ? "page_updated" : "worker_updated", {
          topicId: input.topic.id,
          threadId: input.worker.id,
          workerSessionId: input.worker.id,
          pageId: out.pageUpdated,
        });
      }
    } catch {
      this.store.transaction(() => {
        this.store.failDeskRun(threadId, input.runId, "internal_error");
      });
      this.emitStreamEvent("desk.run_finished", {
        threadId,
        runId: input.runId,
        role: input.sessionKind,
        topicId: input.topic?.id ?? input.preferredTopicId ?? null,
        status: "error",
        blockedToolAttempts: [],
      });
      this.emitUpdate("message_committed", {
        threadId,
        ...(input.topic ? { topicId: input.topic.id, workerSessionId: threadId } : {}),
      });
    } finally {
      this.activeSteerHandlers.delete(threadId);
      let chained = false;
      const nextQueued = this.pendingUserQueue.get(threadId)?.shift();
      if (nextQueued && !this.closed) {
        const nextAdmission = this.store.transaction(() => {
          const kind = this.store.getThreadKind(threadId);
          if (!kind) return null;
          if (kind === "worker") {
            const worker = this.store.getWorkerSession(threadId);
            const topic = worker ? this.store.getTopic(worker.topicId) : null;
            if (!worker || !topic) return null;
            const started = this.store.startDeskRun({
              threadId,
              botId: DESK_WORKER_BOT_ID,
              submissionId: nextQueued.submissionId,
              userText: nextQueued.text,
              reuseLatestUserMessage: true,
            });
            return { sessionKind: "worker" as const, runId: started.runId, worker, topic };
          }
          const started = this.store.startDeskRun({
            threadId,
            botId: DESK_SECRETARY_BOT_ID,
            submissionId: nextQueued.submissionId,
            userText: nextQueued.text,
            reuseLatestUserMessage: true,
          });
          return { sessionKind: "secretary" as const, runId: started.runId };
        });
        if (nextAdmission) {
          chained = true;
          this.emitStreamEvent("desk.run_started", {
            threadId,
            runId: nextAdmission.runId,
            role: nextAdmission.sessionKind,
            topicId:
              ("topic" in nextAdmission ? nextAdmission.topic?.id : undefined) ??
              nextQueued.topicId ??
              null,
          });
          setImmediate(() =>
            this.runGuarded("queued_foreground_submission", () =>
              this.runForegroundSubmission({
                threadId,
                sessionKind: nextAdmission.sessionKind,
                runId: nextAdmission.runId,
                inputMessage: nextQueued.message,
                inputText: nextQueued.text,
                ...(nextQueued.topicId ? { preferredTopicId: nextQueued.topicId } : {}),
                ...("worker" in nextAdmission && nextAdmission.worker
                  ? { worker: nextAdmission.worker }
                  : {}),
                ...("topic" in nextAdmission && nextAdmission.topic
                  ? { topic: nextAdmission.topic }
                  : {}),
              }),
            ),
          );
        }
      }
      if (!chained) {
        this.activeForeground.delete(threadId);
        if (threadId === "secretary") {
          this.scheduleCallbackDrain();
        }
      }
    }
  }

  private buildSituationSnapshot(): DeskSituationSnapshot {
    return this.store.transaction(() => {
      const topics = this.store.listTopics();
      const openItems = this.store.listAttentionItems({ status: "open" });
      return {
        openAttentionCount: openItems.length,
        topics: topics.map((topic) => {
          const workers = this.store.listWorkerSessions(topic.id);
          const pages = listPagesByTopic(this.db, topic.id);
          const pageByThread = new Map(pages.map((p) => [p.threadId, p]));
          const workerNameByThread = new Map(workers.map((w) => [w.id, w.name]));
          return {
            topicId: topic.id,
            title: topic.title,
            memoryExcerpt: topic.memoryDoc.replace(/\s+/g, " ").trim().slice(0, 240),
            openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
            workers: workers.map((w) => ({
              workerSessionId: w.id,
              name: w.name,
              state: w.workerState,
              pageId: pageByThread.get(w.id)?.id ?? w.lastReceipt?.page_id ?? null,
              latestReceiptOneLiner: w.lastReceipt?.summary ?? null,
            })),
            pages: pages.map((p) => {
              const summary = summarizePage(
                p,
                p.threadId ? workerNameByThread.get(p.threadId) : undefined,
              );
              return { pageId: p.id, kind: p.kind, title: summary.title, version: p.version };
            }),
          };
        }),
      };
    }, "BEGIN");
  }

  private buildTopicPageSkeletons(topicId: string): TopicPageSkeleton[] {
    return this.store.transaction(() => {
      const workers = this.store.listWorkerSessions(topicId);
      const workerNameByThread = new Map(workers.map((w) => [w.id, w.name]));
      return listPagesByTopic(this.db, topicId).map((page) => ({
        pageId: page.id,
        title: summarizePage(
          page,
          page.threadId ? workerNameByThread.get(page.threadId) : undefined,
        ).title,
        version: page.version,
        blockIds: page.blocks.map((block) => block.id),
      }));
    }, "BEGIN");
  }

  private enqueueDeskUpdate(dedupKey: string, update: DeskQueuedUpdate): void {
    if (this.closed) return;
    this.pendingUpdates.set(dedupKey, update);
    if (update.wakeSecretary) {
      this.scheduleCallbackDrain();
    }
  }

  private scheduleCallbackDrain(): void {
    if (this.closed || this.activeForeground.has("secretary") || this.activeCallbackDrain) {
      return;
    }
    const hasWake = [...this.pendingUpdates.values()].some((u) => u.wakeSecretary);
    if (!hasWake || this.callbackScheduled) return;
    this.callbackScheduled = true;
    setImmediate(() => {
      this.callbackScheduled = false;
      if (this.closed || this.activeForeground.has("secretary") || this.activeCallbackDrain) {
        return;
      }
      const stillHasWake = [...this.pendingUpdates.values()].some((u) => u.wakeSecretary);
      if (!stillHasWake) return;
      const drain = this.drainCallbackQueue().finally(() => {
        if (this.activeCallbackDrain === drain) {
          this.activeCallbackDrain = null;
        }
        this.scheduleCallbackDrain();
      });
      this.activeCallbackDrain = drain;
    });
  }

  private async drainCallbackQueue(): Promise<void> {
    if (this.closed || this.activeForeground.has("secretary")) return;
    const hasWake = [...this.pendingUpdates.values()].some((u) => u.wakeSecretary);
    if (!hasWake) return;

    const batch = [...this.pendingUpdates.values()];
    const allowCallbackDispatch = batch.some(
      (u) => u.kind === "worker_error" && (u.retryBudget ?? 0) > 0,
    );
    const envelope = this.runner.formatDeskUpdates(batch);
    const setup = this.store.transaction(() => {
      if (this.closed || this.activeForeground.has("secretary")) return null;
      if (this.store.getActiveRunId("secretary")) return null;
      this.store.ensureSecretarySession();
      this.ensureSystemBots();
      this.pendingUpdates.clear();
      return this.store.startDeskRun({
        threadId: "secretary",
        botId: DESK_SECRETARY_BOT_ID,
        submissionId: `cb-${randomUUID()}`,
        userText: envelope,
      });
    });
    if (!setup) {
      // Re-restore batch if admission couldn't proceed (e.g., busy race).
      for (const item of batch) {
        const key = item.workerSessionId ? `worker:${item.workerSessionId}` : `evt:${item.topicId}`;
        if (!this.pendingUpdates.has(key)) this.pendingUpdates.set(key, item);
      }
      return;
    }

    const cbController = new AbortController();
    this.activeCallbackController = cbController;
    this.activeCallbackBatch = batch;
    this.emitUpdate("message_committed", { threadId: "secretary" });
    this.emitStreamEvent("desk.run_started", {
      threadId: "secretary",
      runId: setup.runId,
      role: "secretary",
      topicId: batch[0]?.topicId ?? null,
    });
    try {
      const out = await this.executeSecretaryRun({
        runId: setup.runId,
        inputMessage: setup.inputMessage,
        inputText: envelope,
        isCallbackTurn: true,
        allowCallbackDispatch,
        signal: cbController.signal,
        onTextDelta: (delta) =>
          this.emitStreamEvent("desk.text_delta", {
            threadId: "secretary",
            runId: setup.runId,
            role: "secretary",
            delta,
          }),
        onToolActivity: (evt) =>
          this.emitStreamEvent("desk.tool_activity", {
            threadId: "secretary",
            runId: setup.runId,
            role: "secretary",
            topicId: batch[0]?.topicId ?? null,
            ...evt,
          }),
      });
      this.emitStreamEvent("desk.run_finished", {
        threadId: "secretary",
        runId: setup.runId,
        role: "secretary",
        topicId: out.workerSession?.topicId ?? batch[0]?.topicId ?? null,
        status: cbController.signal.aborted ? "interrupted" : "completed",
        blockedToolAttempts: out.blockedToolAttempts,
      });
    } catch {
      const reason = cbController.signal.aborted ? "interrupted" : "internal_error";
      this.store.transaction(() => {
        this.store.failDeskRun("secretary", setup.runId, reason);
      });
      this.emitStreamEvent("desk.run_finished", {
        threadId: "secretary",
        runId: setup.runId,
        role: "secretary",
        topicId: batch[0]?.topicId ?? null,
        status: reason === "interrupted" ? "interrupted" : "error",
        blockedToolAttempts: [],
      });
    } finally {
      if (this.activeCallbackController === cbController) {
        this.activeCallbackController = null;
        this.activeCallbackBatch = [];
      }
    }
  }

  private async executeSecretaryRun(input: {
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    isCallbackTurn?: boolean;
    allowCallbackDispatch?: boolean;
    preferredTopicId?: string;
    revisionContext?: PageRevisionContext & { workerSessionId: string };
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
    onToolActivity?: (evt: DeskToolActivityEvent) => void;
    setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  }): Promise<DeskSendMessageResponse> {
    const threadId = "secretary";
    const localController = new AbortController();
    const signal = input.signal ?? localController.signal;

    try {
      const topics = this.desk.listTopics();
      const history = this.store
        .transaction(() => this.store.listMessages(threadId), "BEGIN")
        .filter((msg) => msg.id !== input.inputMessage.id);
      const situation = this.buildSituationSnapshot();
      const silentUpdates: DeskQueuedUpdate[] = [];
      if (!input.isCallbackTurn) {
        for (const [key, item] of this.pendingUpdates.entries()) {
          if (!item.wakeSecretary) {
            silentUpdates.push(item);
            this.pendingUpdates.delete(key);
          }
        }
      }

      const turnOut = await this.runner.runSecretaryTurn({
        runId: input.runId,
        threadId,
        inputText: input.inputText,
        history,
        situation,
        ...(input.isCallbackTurn ? { isCallbackTurn: true } : {}),
        ...(input.allowCallbackDispatch ? { allowCallbackDispatch: true } : {}),
        ...(silentUpdates.length > 0 ? { silentUpdates } : {}),
        ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
        ...(input.revisionContext ? { revisionContext: input.revisionContext } : {}),
        topics,
        signal,
        ...(input.onTextDelta ? { onTextDelta: input.onTextDelta } : {}),
        ...(input.onToolActivity ? { onToolActivity: input.onToolActivity } : {}),
        ...(input.setSteerHandler ? { setSteerHandler: input.setSteerHandler } : {}),
        tools: {
          dispatchWorker: (args) =>
            this.desk.dispatchWorker({
              topicId: args.topicId,
              ...(args.brief ? { brief: args.brief } : {}),
              ...(args.prompt ? { prompt: args.prompt } : {}),
              task: args.task,
              requiresApproval: args.requiresApproval ?? false,
              ...(args.workerSessionId ? { workerSessionId: args.workerSessionId } : {}),
              ...(args.pageId ? { pageId: args.pageId } : {}),
              ...(args.extraPayload ? { extraPayload: args.extraPayload } : {}),
              requestedBy: "secretary",
            }),
          stopWorker: (args) => this.desk.stopWorker(args.workerSessionId),
          getWorkerReceipt: (args) => this.desk.getWorkerReceipt(args.workerSessionId),
          manageSchedule: (args) => {
            if (args.action === "create") {
              if (!args.topicId || !args.kind || !args.taskPrompt) {
                return { ok: false, code: "invalid_request" };
              }
              return this.desk.manageSchedule({
                action: "create",
                topicId: args.topicId,
                kind: args.kind,
                taskPrompt: args.taskPrompt,
                ...(args.cronExpr ? { cronExpr: args.cronExpr } : {}),
                ...(args.runAt ? { runAt: args.runAt } : {}),
              });
            }
            if (args.action === "list") {
              return this.desk.manageSchedule({
                action: "list",
                ...(args.topicId ? { topicId: args.topicId } : {}),
              });
            }
            if (!args.scheduleId) return { ok: false, code: "invalid_request" };
            return this.desk.manageSchedule({
              action: args.action,
              scheduleId: args.scheduleId,
            });
          },
          listTopics: () => this.desk.listTopics(),
        },
      });

      if (signal.aborted) {
        this.store.transaction(() => {
          this.store.failDeskRun(threadId, input.runId, "interrupted");
        });
        return {
          userMessage: input.inputMessage,
          assistantMessage: null,
          workerSession: null,
          attentionItem: null,
          blockedToolAttempts: [],
        };
      }

      const workerSessionId = turnOut.workerSessionId;
      const attentionItemId = turnOut.attentionItemId;
      const attentionItem = attentionItemId
        ? this.store.transaction(() => this.store.getAttentionItem(attentionItemId), "BEGIN")
        : null;
      const workerSession = workerSessionId
        ? this.store.transaction(() => this.store.getWorkerSession(workerSessionId), "BEGIN")
        : null;

      let committedReplyText = turnOut.replyText;
      if (
        workerSession &&
        workerSession.workerState === "running" &&
        !attentionItem &&
        turnOut.dispatchedPrompt
      ) {
        const targetTopicTitle =
          topics.find((t) => t.id === workerSession.topicId)?.title ?? workerSession.topicId;
        committedReplyText = this.runner.formatDeskDispatch({
          topicId: workerSession.topicId,
          topicTitle: targetTopicTitle,
          workerSessionId: workerSession.id,
          brief: turnOut.dispatchedBrief ?? turnOut.dispatchedPrompt.slice(0, 30),
          prompt: turnOut.dispatchedPrompt,
        });
      }

      let clearedSupersededCards = false;
      if (
        input.isCallbackTurn &&
        input.allowCallbackDispatch &&
        workerSession &&
        workerSession.workerState === "running"
      ) {
        const prevRetries = this.autoRetryCountByWorker.get(workerSession.id) ?? 0;
        this.autoRetryCountByWorker.set(workerSession.id, prevRetries + 1);
        clearedSupersededCards =
          this.store.transaction(() =>
            this.store.resolveOpenAttentionForWorker(
              workerSession.id,
              "STALLED_OR_ERROR",
              "resolved",
            ),
          ) > 0;
      }

      const assistantMessage = this.store.transaction(() =>
        this.store.completeDeskRun({
          threadId,
          runId: input.runId,
          botId: DESK_SECRETARY_BOT_ID,
          replyText: committedReplyText,
        }),
      );

      this.emitUpdate(
        attentionItem || clearedSupersededCards ? "attention_updated" : "message_committed",
        {
          threadId,
          topicId: turnOut.dispatchedTopicId ?? attentionItem?.topicId ?? null,
          workerSessionId: turnOut.workerSessionId ?? null,
          attentionItemId: attentionItem?.id ?? null,
          pageId: input.revisionContext?.pageId ?? null,
        },
      );

      if (workerSession && workerSession.workerState === "running") {
        const bgRevision = input.revisionContext
          ? {
              pageId: input.revisionContext.pageId,
              annotations: input.revisionContext.annotations,
            }
          : undefined;
        const workerTaskPrompt = turnOut.dispatchedPrompt ?? input.inputText;
        setImmediate(() =>
          this.runGuarded("worker_background_dispatch", () =>
            this.runWorkerInBackground(workerSession.id, workerTaskPrompt, bgRevision),
          ),
        );
      }

      return {
        userMessage: input.inputMessage,
        assistantMessage,
        workerSession,
        attentionItem,
        blockedToolAttempts: turnOut.blockedToolAttempts,
      };
    } catch (error) {
      this.store.transaction(() => {
        this.store.failDeskRun(
          threadId,
          input.runId,
          signal.aborted ? "interrupted" : "internal_error",
        );
      });
      throw error;
    }
  }

  resolveAttentionItem(
    attentionId: string,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ):
    | { status: 200; data: DeskResolveAttentionResponse }
    | { status: 404; code: "attention_not_found" }
    | {
        status: 409;
        code: "attention_not_open" | "worker_human_taken_over" | "topic_not_found";
      } {
    let launchTarget:
      | {
          workerSessionId: string;
          task: string;
          topicId: string;
          revisionContext?: PageRevisionContext;
        }
      | undefined;

    const result = this.store.transaction<
      | { status: 200; data: DeskResolveAttentionResponse }
      | { status: 404; code: "attention_not_found" }
      | {
          status: 409;
          code: "attention_not_open" | "worker_human_taken_over" | "topic_not_found";
        }
    >(() => {
      const item = this.store.getAttentionItem(attentionId);
      if (!item) return { status: 404, code: "attention_not_found" };
      if (item.status !== "open") return { status: 409, code: "attention_not_open" };

      if (item.type === "NEED_DECISION" && decision === "resolve" && item.workerSessionId) {
        const decisionNote =
          note?.trim() ||
          (Array.isArray(item.payload.options) && typeof item.payload.options[0] === "string"
            ? item.payload.options[0]
            : "请按推荐方案继续推进并更新活 Page。");
        const resumeTask = `【用户拍板决定】${decisionNote}`;
        const dispatch = this.desk.dispatchWorker({
          topicId: item.topicId,
          task: resumeTask,
          prompt: resumeTask,
          workerSessionId: item.workerSessionId,
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        if (!dispatch.accepted) {
          if (dispatch.code === "worker_human_taken_over") {
            return { status: 409, code: "worker_human_taken_over" };
          }
          if (dispatch.code === "topic_not_found") {
            return { status: 409, code: "topic_not_found" };
          }
          return { status: 409, code: "attention_not_open" };
        }
        const resolved = this.store.resolveAttentionItem(attentionId, "resolved");
        if (!resolved) return { status: 404, code: "attention_not_found" };
        const worker = this.store.getWorkerSession(dispatch.workerSessionId);
        this.autoRetryCountByWorker.set(dispatch.workerSessionId, 0);
        launchTarget = {
          workerSessionId: dispatch.workerSessionId,
          task: resumeTask,
          topicId: item.topicId,
        };
        return {
          status: 200,
          data: { attentionItem: resolved, workerSession: worker },
        };
      }

      if (item.type === "STALLED_OR_ERROR" && decision === "approve") {
        const originalTask =
          typeof item.payload.originalTask === "string" && item.payload.originalTask.trim()
            ? item.payload.originalTask.trim()
            : "请继续完成此前中断的主题任务并更新活 Page。";
        const dispatch = this.desk.dispatchWorker({
          topicId: item.topicId,
          task: originalTask,
          prompt: originalTask,
          ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        if (!dispatch.accepted) {
          if (dispatch.code === "worker_human_taken_over") {
            return { status: 409, code: "worker_human_taken_over" };
          }
          if (dispatch.code === "topic_not_found") {
            return { status: 409, code: "topic_not_found" };
          }
          return { status: 409, code: "attention_not_open" };
        }
        const resolved = this.store.resolveAttentionItem(attentionId, "resolved");
        if (!resolved) return { status: 404, code: "attention_not_found" };
        const worker = this.store.getWorkerSession(dispatch.workerSessionId);
        this.autoRetryCountByWorker.set(dispatch.workerSessionId, 0);
        launchTarget = {
          workerSessionId: dispatch.workerSessionId,
          task: originalTask,
          topicId: item.topicId,
        };
        return {
          status: 200,
          data: { attentionItem: resolved, workerSession: worker },
        };
      }

      if (item.type === "APPROVAL_DISPATCH" && decision === "approve") {
        const task =
          typeof item.payload.prompt === "string" && item.payload.prompt.trim()
            ? item.payload.prompt
            : typeof item.payload.task === "string" && item.payload.task.trim()
              ? item.payload.task
              : "执行已确认的主题任务";
        const dispatch = this.desk.dispatchWorker({
          topicId: item.topicId,
          task,
          ...(item.workerSessionId ? { workerSessionId: item.workerSessionId } : {}),
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        if (!dispatch.accepted) {
          if (dispatch.code === "worker_human_taken_over") {
            return { status: 409, code: "worker_human_taken_over" };
          }
          if (dispatch.code === "topic_not_found") {
            return { status: 409, code: "topic_not_found" };
          }
          return { status: 409, code: "attention_not_open" };
        }
        const resolved = this.store.resolveAttentionItem(attentionId, "resolved");
        if (!resolved) return { status: 404, code: "attention_not_found" };
        const worker = this.store.getWorkerSession(dispatch.workerSessionId);

        let revisionContext: PageRevisionContext | undefined;
        if (
          item.payload.kind === "page_revision" &&
          typeof item.payload.pageId === "string" &&
          Array.isArray(item.payload.annotations)
        ) {
          const validItems: PageRevisionItem[] = [];
          for (const raw of item.payload.annotations) {
            if (raw && typeof raw === "object") {
              const rec = raw as Record<string, unknown>;
              if (
                typeof rec.annotationId === "string" &&
                typeof rec.blockId === "string" &&
                typeof rec.blockExcerpt === "string" &&
                typeof rec.body === "string"
              ) {
                validItems.push({
                  annotationId: rec.annotationId,
                  blockId: rec.blockId,
                  blockExcerpt: rec.blockExcerpt,
                  body: rec.body,
                });
              }
            }
          }
          if (validItems.length > 0) {
            revisionContext = { pageId: item.payload.pageId, annotations: validItems };
          }
        }

        launchTarget = {
          workerSessionId: dispatch.workerSessionId,
          task,
          topicId: item.topicId,
          ...(revisionContext ? { revisionContext } : {}),
        };
        return {
          status: 200,
          data: { attentionItem: resolved, workerSession: worker },
        };
      }

      const nextStatus = decision === "cancel" || decision === "dismiss" ? "dismissed" : "resolved";
      const updated = this.store.resolveAttentionItem(attentionId, nextStatus);
      if (!updated) return { status: 404, code: "attention_not_found" };
      if (
        nextStatus === "dismissed" &&
        item.payload.kind === "page_revision" &&
        typeof item.payload.pageId === "string" &&
        Array.isArray(item.payload.annotationIds)
      ) {
        const ids = item.payload.annotationIds.filter((v): v is string => typeof v === "string");
        updatePageAnnotationsStatus(this.db, {
          pageId: item.payload.pageId,
          annotationIds: ids,
          status: "open",
        });
      }
      const worker = updated.workerSessionId
        ? this.store.getWorkerSession(updated.workerSessionId)
        : null;
      return {
        status: 200,
        data: { attentionItem: updated, workerSession: worker },
      };
    });

    let canceledTopicTitle = "";
    let canceledBrief = "";
    if (result.status === 200) {
      if (
        result.data.attentionItem.type === "APPROVAL_DISPATCH" &&
        result.data.attentionItem.status === "dismissed"
      ) {
        const canceledTopic = this.store.transaction(
          () => this.store.getTopic(result.data.attentionItem.topicId),
          "BEGIN",
        );
        canceledTopicTitle = canceledTopic?.title ?? result.data.attentionItem.topicId;
        const p = result.data.attentionItem.payload;
        canceledBrief =
          typeof p.brief === "string"
            ? p.brief
            : typeof p.task === "string"
              ? p.task.slice(0, 60)
              : "派活请求";
        this.enqueueDeskUpdate(`cancel:${result.data.attentionItem.id}`, {
          kind: "dispatch_canceled",
          wakeSecretary: false,
          topicId: result.data.attentionItem.topicId,
          topicTitle: canceledTopicTitle,
          workerSessionId: result.data.attentionItem.workerSessionId,
          workerName: result.data.workerSession?.name ?? null,
          summary: `用户取消了对主题「${canceledTopicTitle}」的派活确认（${canceledBrief}）。`,
          pageId: result.data.attentionItem.pageId,
          pageTitle: null,
          pageVersion: null,
          blocker: null,
          timestamp: new Date().toISOString(),
        });
      }
      this.emitUpdate("attention_updated", {
        topicId: result.data.attentionItem.topicId,
        workerSessionId: result.data.workerSession?.id ?? null,
        attentionItemId: result.data.attentionItem.id,
        pageId: result.data.attentionItem.pageId,
      });
      if (launchTarget) {
        const target = launchTarget;
        setImmediate(() =>
          this.runGuarded("worker_background_resume", () =>
            this.runWorkerInBackground(target.workerSessionId, target.task, target.revisionContext),
          ),
        );
      }
    }
    return result;
  }

  handBackWorker(
    workerId: string,
  ):
    | { status: 200; workerSession: WorkerSession }
    | { status: 404; code: "worker_not_found" }
    | { status: 409; code: "not_taken_over" } {
    const handbackContext = this.store.transaction(() => {
      const worker = this.store.getWorkerSession(workerId);
      if (!worker) return null;
      const topic = this.store.getTopic(worker.topicId);
      const msgs = this.store.listMessages(workerId);
      const rawPage = readPage(this.db, workerId);
      return { worker, topic, msgs, rawPage };
    }, "BEGIN");

    const res = this.desk.handBackWorker(workerId);
    if (!res.accepted) {
      return res.code === "worker_not_found"
        ? { status: 404, code: "worker_not_found" }
        : { status: 409, code: "not_taken_over" };
    }
    const baselineId = this.takeoverBaselineMsgId.get(workerId) ?? null;
    this.takeoverBaselineMsgId.delete(workerId);
    this.autoRetryCountByWorker.delete(workerId);

    const worker = this.store.transaction(() => this.store.getWorkerSession(workerId), "BEGIN");
    if (!worker) return { status: 404, code: "worker_not_found" };

    if (handbackContext) {
      const allMsgs = handbackContext.msgs;
      const baseIdx = baselineId ? allMsgs.findIndex((m) => m.id === baselineId) : -1;
      const takeoverMsgs = baseIdx >= 0 ? allMsgs.slice(baseIdx + 1) : allMsgs.slice(-6);
      const recentUsers = takeoverMsgs
        .filter((m) => m.author === "user")
        .slice(-4)
        .map((m) => m.text.replace(/\s+/g, " ").trim().slice(0, 70))
        .filter(Boolean);
      const recentBot = takeoverMsgs
        .filter((m) => m.author === "bot")
        .slice(-1)
        .map((m) =>
          m.text
            .replace(/\s+/g, " ")
            .trim()
            .replace(/[。！!;；]+$/u, "")
            .slice(0, 90),
        );
      const pageSummary = handbackContext.rawPage
        ? summarizePage({ ...handbackContext.rawPage, topicId: worker.topicId }, worker.name)
        : null;
      const pageNote = handbackContext.rawPage
        ? `活Page「${pageSummary?.title ?? "未命名"}」v${handbackContext.rawPage.version}（${handbackContext.rawPage.blocks.length}块）`
        : "";
      const rawSummary = [
        recentUsers.length > 0 ? `旁路约束/指令：${recentUsers.join(" | ")}` : "用户已结束旁路接管",
        recentBot.length > 0 ? `处理结果：${recentBot[0]}` : "",
        pageNote,
      ]
        .filter(Boolean)
        .join("；");
      const summary = [...rawSummary].slice(0, 350).join("");
      const topicTitle = handbackContext.topic?.title ?? worker.topicId;

      this.enqueueDeskUpdate(`worker:${worker.id}`, {
        kind: "worker_handback",
        wakeSecretary: true,
        topicId: worker.topicId,
        topicTitle,
        workerSessionId: worker.id,
        workerName: worker.name,
        summary,
        pageId: handbackContext.rawPage?.id ?? null,
        pageTitle: pageSummary?.title ?? null,
        pageVersion: handbackContext.rawPage?.version ?? null,
        pageBlockCount: handbackContext.rawPage?.blocks.length ?? null,
        verifiedArtifact: Boolean(handbackContext.rawPage),
        blocker: null,
        timestamp: new Date().toISOString(),
      });
    }

    this.emitUpdate("worker_updated", {
      topicId: worker.topicId,
      threadId: worker.id,
      workerSessionId: worker.id,
    });
    return { status: 200, workerSession: worker };
  }

  stopWorker(
    workerId: string,
  ):
    | { status: 200; workerSession: WorkerSession }
    | { status: 404; code: "worker_not_found" }
    | { status: 409; code: "worker_human_taken_over" } {
    const res = this.desk.stopWorker(workerId);
    if (!res.accepted) {
      return res.code === "worker_not_found"
        ? { status: 404, code: "worker_not_found" }
        : { status: 409, code: "worker_human_taken_over" };
    }
    const active = this.activeWorkers.get(workerId);
    if (active) {
      active.watchdog?.dispose();
      active.controller.abort();
      this.activeWorkers.delete(workerId);
    }
    this.store.transaction(() => {
      const activeRunId = this.store.getActiveRunId(workerId);
      if (activeRunId) {
        this.store.failDeskRun(workerId, activeRunId, "interrupted");
      }
    });
    const worker = this.store.transaction(() => this.store.getWorkerSession(workerId), "BEGIN");
    if (!worker) return { status: 404, code: "worker_not_found" };
    this.emitUpdate("worker_updated", {
      topicId: worker.topicId,
      threadId: worker.id,
      workerSessionId: worker.id,
    });
    return { status: 200, workerSession: worker };
  }

  private async executeWorkerTurn(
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
  ): Promise<{
    assistantMessage: BotMessage | null;
    updatedWorker: WorkerSession;
    receipt: WorkerReceipt;
    blockedToolAttempts: DeskBlockedToolAttempt[];
    pageUpdated: string | null;
    blockCount: number;
    changedBlockIds: string[];
    changeSummary: string;
    decisionOptions?: string[];
  }> {
    const currentPage: TopicPage | null = this.store.transaction(() => {
      if (revisionContext) {
        const targetPage = readPageById(this.db, revisionContext.pageId);
        if (targetPage && targetPage.topicId === worker.topicId) {
          return targetPage;
        }
      }
      const raw = readPage(this.db, worker.id);
      return raw ? { ...raw, topicId: worker.topicId } : null;
    }, "BEGIN");

    let virtualPage: {
      id: string;
      topicId: string;
      threadId: string | null;
      version: number;
      blocks: Array<{ id: string; text: string }>;
      isNew: boolean;
    } | null = currentPage
      ? {
          id: currentPage.id,
          topicId: currentPage.topicId,
          threadId: currentPage.threadId,
          version: currentPage.version,
          blocks: currentPage.blocks.map((block) => ({ ...block })),
          isNew: false,
        }
      : null;
    let baseVersion: number | null = currentPage ? currentPage.version : null;
    const expectedBlockVersions: Record<string, number> = Object.fromEntries(
      (currentPage?.blocks ?? []).map((b) => [b.id, b.blockVersion]),
    );
    const stagedMutations: PageBlockMutation[] = [];
    const presetInsertIds: Array<string | undefined> = [];
    let pageTouched = false;

    const workerHistory = this.store.transaction(() => {
      const msgs = this.store.listMessages(worker.id);
      const last = msgs.at(-1);
      if (last && last.author === "user" && last.text === task) {
        return msgs.slice(0, -1);
      }
      return msgs;
    }, "BEGIN");
    const topicPageSkeletons = this.buildTopicPageSkeletons(topic.id);

    const turnOut = await this.runner.runWorkerTurn({
      runId,
      threadId: worker.id,
      topic,
      worker,
      inputText: task,
      history: workerHistory,
      topicPageSkeletons,
      page: currentPage,
      ...(revisionContext ? { revisionContext } : {}),
      signal,
      isHumanTakeover,
      ...(onProgress ? { onProgress } : {}),
      ...(onTextDelta ? { onTextDelta } : {}),
      ...(onToolActivity ? { onToolActivity } : {}),
      ...(setSteerHandler ? { setSteerHandler } : {}),
      readTopicMemory: (targetTopicId, _query) =>
        this.store.transaction(
          () => this.store.readTopicMemory(worker.topicId, targetTopicId),
          "BEGIN",
        ),
      writeMemory: (content) => {
        const res = this.store.transaction(() =>
          this.store.writeTopicMemory(worker.topicId, topic.id, content),
        );
        return res.ok ? { accepted: true } : { accepted: false, code: "inactive_run" };
      },
      escalateToSecretary: (args) => {
        const created = this.store.transaction(() =>
          this.store.createAttentionItem({
            type: "NEED_DECISION",
            topicId: worker.topicId,
            workerSessionId: worker.id,
            pageId: virtualPage?.id ?? null,
            payload: {
              kind: "cross_topic_escalation",
              reason: args.reason,
              ...(args.targetTopicHint ? { targetTopicHint: args.targetTopicHint } : {}),
              ...(args.suggestedAction ? { suggestedAction: args.suggestedAction } : {}),
              summary: args.reason,
              needs_user_input: args.suggestedAction ?? args.reason,
            },
          }),
        );
        this.emitUpdate("attention_updated", {
          topicId: worker.topicId,
          workerSessionId: worker.id,
          attentionItemId: created.id,
          pageId: virtualPage?.id ?? null,
        });
        return { accepted: true, attentionItemId: created.id };
      },
      readPage: (target) => {
        if (target?.topicId && target.topicId !== worker.topicId) {
          return { ok: false, code: "cross_topic_denied" };
        }
        if (virtualPage && (!target?.pageId || target.pageId === virtualPage.id)) {
          return {
            ok: true,
            page: {
              id: virtualPage.id,
              topicId: virtualPage.topicId,
              threadId: virtualPage.threadId,
              version: virtualPage.version,
              blocks: virtualPage.blocks.map((b) => ({ ...b })),
              updatedAt: new Date().toISOString(),
              updatedByRunId: runId,
            },
          };
        }
        return this.store.transaction(() => {
          if (target?.pageId) {
            return readPageByIdForTopic(this.db, target.pageId, worker.topicId);
          }
          const page = readPage(this.db, worker.id);
          return {
            ok: true,
            page: page ? { ...page, topicId: worker.topicId } : null,
          };
        }, "BEGIN");
      },
      writePage: (change, target) => {
        if (target?.topicId && target.topicId !== worker.topicId) {
          return { accepted: false, code: "inactive_run" };
        }
        const targetPageId = target?.pageId ?? revisionContext?.pageId;
        if (targetPageId) {
          const ownerTopic = this.store.transaction(
            () => getPageTopicId(this.db, targetPageId),
            "BEGIN",
          );
          if (ownerTopic && ownerTopic !== worker.topicId) {
            return { accepted: false, code: "inactive_run" };
          }
        }
        if (change.operation === "create") {
          const livePage = this.store.transaction(() => readPage(this.db, worker.id), "BEGIN");
          if (virtualPage || livePage) {
            return { accepted: false, code: "page_exists" };
          }
          virtualPage = {
            id: randomUUID(),
            topicId: worker.topicId,
            threadId: worker.id,
            version: 1,
            blocks: change.blocks.map((text) => ({ id: randomUUID(), text })),
            isNew: true,
          };
          pageTouched = true;
          return {
            accepted: true,
            pageId: virtualPage.id,
            version: virtualPage.version,
            blockIds: virtualPage.blocks.map((b) => b.id),
          };
        }

        if (!virtualPage) {
          const livePage = this.store.transaction(() => {
            if (targetPageId) {
              const byId = readPageById(this.db, targetPageId);
              return byId && byId.topicId === worker.topicId ? byId : null;
            }
            const own = readPage(this.db, worker.id);
            return own ? { ...own, topicId: worker.topicId } : null;
          }, "BEGIN");
          if (!livePage) return { accepted: false, code: "page_not_found" };
          virtualPage = {
            id: livePage.id,
            topicId: livePage.topicId,
            threadId: livePage.threadId,
            version: livePage.version,
            blocks: livePage.blocks.map((b) => ({ ...b })),
            isNew: false,
          };
          baseVersion = livePage.version;
        }
        if (targetPageId && targetPageId !== virtualPage.id) {
          return { accepted: false, code: "change_already_staged" };
        }
        if (!virtualPage.isNew && baseVersion !== null) {
          const acceptedVersion =
            change.expectedVersion === baseVersion ||
            change.expectedVersion === baseVersion + stagedMutations.length;
          if (!acceptedVersion) {
            return { accepted: false, code: "stale_version" };
          }
        }

        let affectedBlockId: string | undefined;
        let normalizedMutation: PageBlockMutation;
        if (change.operation === "replace_block") {
          const blk = virtualPage.blocks.find((block) => block.id === change.blockId);
          if (!blk) return { accepted: false, code: "unknown_block" };
          blk.text = change.text;
          affectedBlockId = blk.id;
          normalizedMutation = {
            operation: "replace_block",
            expectedVersion: baseVersion ?? virtualPage.version,
            blockId: change.blockId,
            text: change.text,
          };
        } else if (change.operation === "insert_block") {
          if (
            change.afterBlockId !== null &&
            !virtualPage.blocks.some((block) => block.id === change.afterBlockId)
          ) {
            return { accepted: false, code: "unknown_block" };
          }
          const insertIdx =
            change.afterBlockId === null
              ? 0
              : virtualPage.blocks.findIndex((block) => block.id === change.afterBlockId) + 1;
          const newBlockId = randomUUID();
          virtualPage.blocks.splice(insertIdx, 0, {
            id: newBlockId,
            text: change.text,
          });
          affectedBlockId = newBlockId;
          normalizedMutation = {
            operation: "insert_block",
            expectedVersion: baseVersion ?? virtualPage.version,
            afterBlockId: change.afterBlockId,
            text: change.text,
          };
        } else {
          const idx = virtualPage.blocks.findIndex((block) => block.id === change.blockId);
          if (idx === -1) return { accepted: false, code: "unknown_block" };
          if (virtualPage.blocks.length <= 1) {
            return { accepted: false, code: "cannot_delete_last_block" };
          }
          virtualPage.blocks.splice(idx, 1);
          affectedBlockId = change.blockId;
          normalizedMutation = {
            operation: "delete_block",
            expectedVersion: baseVersion ?? virtualPage.version,
            blockId: change.blockId,
          };
        }

        if (!virtualPage.isNew) {
          stagedMutations.push(normalizedMutation);
          presetInsertIds.push(change.operation === "insert_block" ? affectedBlockId : undefined);
        }
        pageTouched = true;
        return {
          accepted: true,
          pageId: virtualPage.id,
          version: virtualPage.version,
          ...(affectedBlockId ? { blockId: affectedBlockId } : {}),
          blockIds: virtualPage.blocks.map((b) => b.id),
        };
      },
      resolveTargetTopicId: (_toolName, args) => {
        if (!args || typeof args !== "object") return undefined;
        const record = args as Record<string, unknown>;
        if (typeof record.topicId === "string" && record.topicId.length > 0) return record.topicId;
        if (typeof record.topic_id === "string" && record.topic_id.length > 0) {
          return record.topic_id;
        }
        if (typeof record.pageId === "string" && record.pageId.length > 0) {
          return (
            this.store.transaction(() => getPageTopicId(this.db, String(record.pageId)), "BEGIN") ??
            undefined
          );
        }
        return undefined;
      },
    });

    return this.store.transaction(() => {
      const latestWorker = this.store.getWorkerSession(worker.id) ?? worker;
      // If user intervened mid-flight while running in background, never overwrite human_taken_over.
      if (!isHumanTakeover && latestWorker.workerState === "human_taken_over") {
        this.store.failDeskRun(worker.id, runId, "interrupted");
        return {
          assistantMessage: null,
          updatedWorker: latestWorker,
          receipt: turnOut.receipt,
          blockedToolAttempts: turnOut.blockedToolAttempts,
          pageUpdated: null,
          blockCount: virtualPage?.blocks.length ?? 0,
          changedBlockIds: [],
          changeSummary: "",
        };
      }
      let committedPageId = turnOut.pageId;
      let committedBlockCount = virtualPage?.blocks.length ?? turnOut.blockCount ?? 0;
      let changedBlockIds: string[] = [];
      let changeSummary = "";
      const now = new Date().toISOString();

      if (pageTouched && virtualPage?.isNew) {
        const committed = commitPageWithPresetBlocks(this.db, worker.id, runId, now, {
          pageId: virtualPage.id,
          blocks: virtualPage.blocks,
        });
        if (committed) {
          committedPageId = committed.id;
          committedBlockCount = committed.blocks.length;
        }
      } else if (
        stagedMutations.length > 0 &&
        virtualPage &&
        !virtualPage.isNew &&
        baseVersion !== null
      ) {
        const batchRes = commitPageBatch(this.db, {
          pageId: virtualPage.id,
          expectedVersion: baseVersion,
          runId,
          now,
          changes: stagedMutations,
          presetInsertIds,
          expectedBlockVersions,
          ...(revisionContext
            ? {
                explicitBlockIds: new Set(revisionContext.annotations.map((ann) => ann.blockId)),
                changeSummary: `已按 ${revisionContext.annotations.length} 条批注原地修订 ${stagedMutations.length} 个区块`,
              }
            : {}),
        });
        if (!batchRes.ok) {
          this.store.failDeskRun(worker.id, runId, "internal_error");
          throw new Error(`Page batch commit rejected: ${batchRes.code}`);
        }
        committedPageId = batchRes.page.id;
        committedBlockCount = batchRes.page.blocks.length;
        changedBlockIds = batchRes.changedBlockIds;
        changeSummary = batchRes.page.lastChangeSummary;
        if (revisionContext) {
          updatePageAnnotationsStatus(this.db, {
            pageId: batchRes.page.id,
            annotationIds: revisionContext.annotations.map((ann) => ann.annotationId),
            status: "resolved",
            now,
          });
        }
      }

      const assistantMessage = this.store.completeDeskRun({
        threadId: worker.id,
        runId,
        botId: DESK_WORKER_BOT_ID,
        replyText: turnOut.replyText,
      });
      const finalReceipt = workerReceiptSchema.parse({
        ...turnOut.receipt,
        ...(committedPageId ? { page_id: committedPageId } : {}),
      });
      const nextState = isHumanTakeover ? "human_taken_over" : latestWorker.workerState;
      const savedWorker =
        this.store.saveWorkerReceipt(worker.id, finalReceipt, nextState) ?? latestWorker;
      return {
        assistantMessage,
        updatedWorker: savedWorker,
        receipt: finalReceipt,
        blockedToolAttempts: turnOut.blockedToolAttempts,
        pageUpdated: pageTouched ? committedPageId : null,
        blockCount: committedBlockCount,
        changedBlockIds,
        changeSummary,
        ...(turnOut.decisionOptions ? { decisionOptions: turnOut.decisionOptions } : {}),
      };
    });
  }

  private async runWorkerInBackground(
    workerSessionId: string,
    task: string,
    revisionContext?: PageRevisionContext,
  ): Promise<void> {
    if (this.closed) return;
    const setup = this.store.transaction(() => {
      this.ensureSystemBots();
      const worker = this.store.getWorkerSession(workerSessionId);
      if (worker?.workerState !== "running") return null;
      const topic = this.store.getTopic(worker.topicId);
      if (!topic) return null;
      if (this.store.getActiveRunId(worker.id)) return null;
      const started = this.store.startDeskRun({
        threadId: worker.id,
        botId: DESK_WORKER_BOT_ID,
        submissionId: `bg-${randomUUID()}`,
        userText: task,
        reuseLatestUserMessage: true,
      });
      return { worker, topic, runId: started.runId };
    });
    if (!setup) return;

    const controller = new AbortController();
    let timedOutCause: TimeoutCause | null = null;
    const startedAt = performance.now();
    const watchdog = new RunWatchdog(
      startedAt,
      startedAt,
      (cause) => {
        if (this.closed || controller.signal.aborted) return;
        const current = this.store.transaction(
          () => this.store.getWorkerSession(workerSessionId),
          "BEGIN",
        );
        if (!current || current.workerState === "human_taken_over") return;

        timedOutCause = cause;
        controller.abort(new Error(`watchdog_timeout:${cause}`));
        const causeLabel =
          cause === "run_hard" || cause === "chain_hard" ? "执行总时长" : "无进展停滞";
        const summary = `后台任务因${causeLabel}超时已自动中止，建议重新派发或旁路接管。`;
        const blocker = `watchdog_${cause}`;
        let attentionItemId: string | null = null;
        let handled = false;
        this.store.transaction(() => {
          const latest = this.store.getWorkerSession(workerSessionId);
          if (!latest || latest.workerState === "human_taken_over") return;
          handled = true;
          this.store.failDeskRun(workerSessionId, setup.runId, "timeout");
          const recorded = this.desk.recordWorkerReceipt(
            workerSessionId,
            { status: "stalled", summary, blocker },
            { emitAttention: true, extraPayload: { timeoutCause: cause, originalTask: task } },
          );
          attentionItemId = recorded?.attentionItem?.id ?? null;
        });
        if (!handled) return;

        this.enqueueDeskUpdate(`worker:${workerSessionId}`, {
          kind: "worker_stalled",
          wakeSecretary: true,
          topicId: setup.topic.id,
          topicTitle: setup.topic.title,
          workerSessionId,
          workerName: setup.worker.name,
          summary,
          pageId: null,
          pageTitle: null,
          pageVersion: null,
          blocker,
          retryBudget: 0,
          originalTask: task,
          timestamp: new Date().toISOString(),
        });
        this.emitStreamEvent("desk.run_finished", {
          threadId: workerSessionId,
          runId: setup.runId,
          role: "worker",
          topicId: setup.topic.id,
          status: "stalled",
          blockedToolAttempts: [],
        });
        this.emitUpdate("attention_updated", {
          topicId: setup.topic.id,
          threadId: workerSessionId,
          workerSessionId,
          attentionItemId,
        });
      },
      this.readWatchdogLimits(),
    );
    const activeEntry = { controller, watchdog };
    this.activeWorkers.set(workerSessionId, activeEntry);
    watchdog.setIdle("idle_model");
    this.emitStreamEvent("desk.run_started", {
      threadId: workerSessionId,
      runId: setup.runId,
      role: "worker",
      topicId: setup.topic.id,
    });

    try {
      const outcome = await this.executeWorkerTurn(
        setup.worker,
        setup.topic,
        setup.runId,
        task,
        controller.signal,
        false,
        revisionContext,
        (cause) => {
          if (cause === "text") watchdog.setIdle("idle_text");
          else if (cause === "tool") watchdog.setIdle("idle_tool");
          else watchdog.setIdle("idle_model");
        },
        (delta) =>
          this.emitStreamEvent("desk.text_delta", {
            threadId: workerSessionId,
            runId: setup.runId,
            role: "worker",
            delta,
          }),
        (evt) =>
          this.emitStreamEvent("desk.tool_activity", {
            threadId: workerSessionId,
            runId: setup.runId,
            role: "worker",
            topicId: setup.topic.id,
            ...evt,
          }),
      );
      if (
        timedOutCause ||
        controller.signal.aborted ||
        outcome.updatedWorker.workerState === "human_taken_over"
      ) {
        return;
      }
      watchdog.dispose();
      const recorded = this.desk.recordWorkerReceipt(workerSessionId, outcome.receipt, {
        emitAttention: true,
        extraPayload: {
          originalTask: task,
          ...(outcome.decisionOptions && outcome.decisionOptions.length > 0
            ? { options: outcome.decisionOptions }
            : {}),
          ...(outcome.changedBlockIds.length > 0
            ? {
                changedBlockIds: outcome.changedBlockIds,
                changeSummary: outcome.changeSummary,
              }
            : {}),
        },
      });
      if (outcome.receipt.status === "done" || outcome.receipt.status === "waiting_user") {
        this.autoRetryCountByWorker.set(workerSessionId, 0);
      }
      const updatedPageInfo = outcome.receipt.page_id
        ? this.store.transaction(() => {
            const p = readPageById(this.db, outcome.receipt.page_id as string);
            if (!p) return null;
            return {
              id: p.id,
              title: summarizePage(p, setup.worker.name).title,
              version: p.version,
              blockCount: p.blocks.length,
            };
          }, "BEGIN")
        : null;
      const updateKind: DeskQueuedUpdateKind =
        outcome.receipt.status === "waiting_user"
          ? "worker_waiting_user"
          : outcome.receipt.status === "stalled"
            ? "worker_stalled"
            : outcome.receipt.status === "interrupted"
              ? "worker_interrupted"
              : outcome.receipt.status === "error"
                ? "worker_error"
                : "worker_done";
      const usedRetries = this.autoRetryCountByWorker.get(workerSessionId) ?? 0;
      const isTruncatedRetryable =
        outcome.receipt.blocker === "model_output_truncated" ||
        outcome.receipt.blocker === "missing_page_artifact" ||
        Boolean(outcome.receipt.blocker && /TRANSIENT_/i.test(outcome.receipt.blocker));
      const retryBudget =
        updateKind === "worker_error" &&
        usedRetries < MAX_CALLBACK_AUTO_RETRIES &&
        isTruncatedRetryable
          ? 1
          : 0;
      this.enqueueDeskUpdate(`worker:${workerSessionId}`, {
        kind: updateKind,
        wakeSecretary: true,
        topicId: setup.topic.id,
        topicTitle: setup.topic.title,
        workerSessionId,
        workerName: setup.worker.name,
        summary: outcome.receipt.summary,
        pageId: updatedPageInfo?.id ?? outcome.receipt.page_id ?? null,
        pageTitle: updatedPageInfo?.title ?? null,
        pageVersion: updatedPageInfo?.version ?? null,
        pageBlockCount: updatedPageInfo?.blockCount ?? outcome.blockCount ?? null,
        changedBlockCount:
          outcome.changedBlockIds.length > 0 ? outcome.changedBlockIds.length : null,
        verifiedArtifact: Boolean(updatedPageInfo?.id ?? outcome.receipt.page_id),
        blocker: outcome.receipt.blocker ?? null,
        needsUserInput: outcome.receipt.needs_user_input ?? null,
        ...(outcome.decisionOptions ? { decisionOptions: outcome.decisionOptions } : {}),
        retryBudget,
        originalTask: task,
        timestamp: new Date().toISOString(),
      });
      this.emitStreamEvent("desk.run_finished", {
        threadId: workerSessionId,
        runId: setup.runId,
        role: "worker",
        topicId: setup.topic.id,
        status:
          outcome.receipt.status === "waiting_user"
            ? "waiting_user"
            : outcome.receipt.status === "stalled"
              ? "stalled"
              : outcome.receipt.status === "error"
                ? "error"
                : "completed",
        blockedToolAttempts: outcome.blockedToolAttempts,
      });
      this.emitUpdate(outcome.pageUpdated ? "page_updated" : "worker_updated", {
        topicId: setup.topic.id,
        threadId: workerSessionId,
        workerSessionId,
        attentionItemId: recorded?.attentionItem?.id ?? null,
        pageId: outcome.receipt.page_id ?? null,
      });
    } catch (error) {
      if (this.closed || timedOutCause || controller.signal.aborted) return;
      const rawMessage = error instanceof Error ? error.message.trim() : "background_worker_error";
      const isTransient =
        /TRANSIENT_|timeout|429|rate.?limit|econnreset|temporarily|model_error/i.test(rawMessage);
      const blocker = isTransient ? "TRANSIENT_UPSTREAM_TIMEOUT" : "background_worker_error";
      const summary = isTransient
        ? `后台任务遇到临时异常（${rawMessage.slice(0, 120)}），可收窄范围重试。`
        : "后台执行异常中断，请检查或人工接管。";
      const usedRetries = this.autoRetryCountByWorker.get(workerSessionId) ?? 0;
      const retryBudget = usedRetries < MAX_CALLBACK_AUTO_RETRIES ? 1 : 0;
      this.store.transaction(() => {
        this.store.failDeskRun(workerSessionId, setup.runId, "internal_error");
        const latest = this.store.getWorkerSession(workerSessionId);
        if (latest && latest.workerState !== "human_taken_over") {
          this.desk.recordWorkerReceipt(
            workerSessionId,
            {
              status: "error",
              summary,
              blocker,
            },
            { emitAttention: true, extraPayload: { originalTask: task } },
          );
        }
      });
      this.enqueueDeskUpdate(`worker:${workerSessionId}`, {
        kind: "worker_error",
        wakeSecretary: true,
        topicId: setup.topic.id,
        topicTitle: setup.topic.title,
        workerSessionId,
        workerName: setup.worker.name,
        summary,
        pageId: null,
        pageTitle: null,
        pageVersion: null,
        verifiedArtifact: false,
        blocker,
        retryBudget,
        originalTask: task,
        timestamp: new Date().toISOString(),
      });
      this.emitStreamEvent("desk.run_finished", {
        threadId: workerSessionId,
        runId: setup.runId,
        role: "worker",
        topicId: setup.topic.id,
        status: "error",
        blockedToolAttempts: [],
      });
      this.emitUpdate("attention_updated", {
        topicId: setup.topic.id,
        threadId: workerSessionId,
        workerSessionId,
      });
    } finally {
      watchdog.dispose();
      if (this.activeWorkers.get(workerSessionId) === activeEntry) {
        this.activeWorkers.delete(workerSessionId);
      }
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
    this.pendingUpdates.clear();
    this.pendingUserQueue.clear();
    this.activeCallbackController?.abort(new Error("coordinator_stopped"));
    this.activeCallbackController = null;
    for (const active of this.activeWorkers.values()) {
      active.watchdog?.dispose();
      active.controller.abort();
    }
    this.activeWorkers.clear();
  }
}
