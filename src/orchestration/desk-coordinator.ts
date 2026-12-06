import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type BotMessage,
  type CreateTopicBody,
  type DeskApplyPageChangeBody,
  type DeskBlockedToolAttempt,
  type DeskPageDetail,
  type DeskPageSummary,
  type DeskResolveAttentionDecision,
  type DeskResolveAttentionResponse,
  type DeskSendMessageBody,
  type DeskSendMessageResponse,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskSubmitPageAnnotationsResponse,
  type DeskTopicView,
  type DeskUpdateReason,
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
  checkPageChange,
  commitPage,
  commitPageBatch,
  deletePageAnnotation,
  getPageTopicId,
  listPagesByTopic,
  readPage,
  readPageById,
  readPageByIdForTopic,
  readPageDetail,
  setPageBlockCheckState,
  updatePageAnnotationsStatus,
} from "../state/pages.js";
import {
  CommandDeskService,
  type DispatchWorkerResult,
  type TopicSummaryView,
} from "./command-desk.js";
import { DeskEventBus } from "./desk-events.js";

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
  | "worker_error"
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
  blocker: string | null;
  timestamp: string;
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
  silentUpdates?: readonly DeskQueuedUpdate[];
  preferredTopicId?: string;
  revisionContext?: PageRevisionContext & { workerSessionId: string };
  topics: TopicSummaryView[];
  signal: AbortSignal;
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
  readTopicMemory(targetTopicId: string, query?: string): unknown;
  writeMemory(
    content: string,
  ):
    | { accepted: true }
    | { accepted: false; code: "inactive_run" | "memory_already_staged" | "memory_too_large" };
  readPage(target?: { topicId?: string; pageId?: string }): unknown;
  writePage(change: PageChange, target?: { topicId?: string; pageId?: string }): PageWriteResult;
  resolveTargetTopicId(toolName: string, args: unknown): string | undefined;
}

export interface WorkerTurnOutput {
  replyText: string;
  receipt: WorkerReceipt;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  pageId: string | null;
}

export interface DeskAgentRunner {
  getPaidLlmCallCount(): number;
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
  private readonly activeWorkers = new Map<string, AbortController>();
  private readonly activeForeground = new Set<string>();
  private readonly pendingUpdates = new Map<string, DeskQueuedUpdate>();
  private readonly takeoverBaselineMsgId = new Map<string, string | null>();
  private activeCallbackDrain: Promise<void> | null = null;
  private callbackScheduled = false;
  private closed = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runner: DeskAgentRunner,
  ) {
    this.desk = new CommandDeskService(db);
    this.store = this.desk.store;
  }

  getPaidLlmCallCount(): number {
    return this.runner.getPaidLlmCallCount();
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
      pages: pages.map((page) => summarizePage(page, workerNameByThread.get(page.threadId))),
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
    if (this.activeCallbackDrain) {
      await this.activeCallbackDrain;
    }
    if (this.activeForeground.has("secretary")) {
      return { status: 409, code: "thread_busy" };
    }

    const prep = this.store.transaction<
      | {
          kind: "replay";
          data: DeskSubmitPageAnnotationsResponse;
        }
      | {
          kind: "admitted";
          runId: string;
          inputMessage: UserMessage;
          topicId: string;
          workerSessionId: string;
          promptText: string;
          revisionItems: PageRevisionItem[];
          submittedAnnotationIds: string[];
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

      const ownerWorker = this.store.getWorkerSession(detail.threadId);
      if (ownerWorker?.workerState === "human_taken_over") {
        return { status: 409, code: "worker_human_taken_over" };
      }

      if (this.store.getActiveRunId("secretary")) {
        return { status: 409, code: "thread_busy" };
      }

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
          `${idx + 1}. 区块 [${item.blockId.slice(0, 8)}]（摘录：「${item.blockExcerpt}」）-> 批注：${item.body}`,
      );
      const promptText = [
        `请向主题「${topicTitle}」的 Worker 派发原地修订任务（page_id=${detail.id}，仅做块级修订，严禁重写整页、严禁影响已有勾选状态）：`,
        ...lines,
      ].join("\n");

      const submittedAnnotationIds = openAnnotations.map((ann) => ann.id);
      updatePageAnnotationsStatus(this.db, {
        pageId: detail.id,
        annotationIds: submittedAnnotationIds,
        status: "submitted",
      });

      const started = this.store.startDeskRun({
        threadId: "secretary",
        botId: DESK_SECRETARY_BOT_ID,
        submissionId,
        userText: promptText,
      });

      return {
        kind: "admitted",
        runId: started.runId,
        inputMessage: started.inputMessage,
        topicId: detail.topicId,
        workerSessionId: detail.threadId,
        promptText,
        revisionItems,
        submittedAnnotationIds,
      };
    });

    if ("status" in prep) return prep;
    if (prep.kind === "replay") return { status: 200, data: prep.data };

    const revisionContext: PageRevisionContext & { workerSessionId: string } = {
      pageId,
      workerSessionId: prep.workerSessionId,
      annotations: prep.revisionItems,
    };

    try {
      const secretaryOut = await this.executeSecretaryRun({
        runId: prep.runId,
        inputMessage: prep.inputMessage,
        inputText: prep.promptText,
        preferredTopicId: prep.topicId,
        revisionContext,
      });

      const workerRunning = secretaryOut.workerSession?.workerState === "running";
      if (!secretaryOut.attentionItem && !workerRunning) {
        // Dispatch did not proceed (e.g., backed off); restore annotations to open so user retains them.
        this.store.transaction(() => {
          updatePageAnnotationsStatus(this.db, {
            pageId,
            annotationIds: prep.submittedAnnotationIds,
            status: "open",
          });
        });
      }

      this.emitUpdate("page_updated", {
        topicId: prep.topicId,
        threadId: "secretary",
        workerSessionId: prep.workerSessionId,
        attentionItemId: secretaryOut.attentionItem?.id ?? null,
        pageId,
      });

      return {
        status: 200,
        data: {
          submittedAnnotationIds:
            secretaryOut.attentionItem || workerRunning ? prep.submittedAnnotationIds : [],
          userMessage: secretaryOut.userMessage,
          assistantMessage: secretaryOut.assistantMessage,
          attentionItem: secretaryOut.attentionItem,
          blockedToolAttempts: secretaryOut.blockedToolAttempts,
        },
      };
    } catch (error) {
      this.store.transaction(() => {
        updatePageAnnotationsStatus(this.db, {
          pageId,
          annotationIds: prep.submittedAnnotationIds,
          status: "open",
        });
      });
      throw error;
    } finally {
      this.scheduleCallbackDrain();
    }
  }

  async sendMessage(
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | { status: 200; data: DeskSendMessageResponse }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "worker_human_taken_over" | "submission_conflict" }
  > {
    if (threadId === "secretary" && this.activeCallbackDrain) {
      await this.activeCallbackDrain;
    }
    if (this.activeForeground.has(threadId)) {
      return { status: 409, code: "thread_busy" };
    }

    const admission = this.store.transaction<
      | {
          kind: "replay";
          data: DeskSendMessageResponse;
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

      this.ensureSystemBots();
      if (kind === "worker") {
        // Bypass human intervention immediately preempts background worker run if one is active.
        const runningBg = this.activeWorkers.get(threadId);
        if (runningBg) {
          runningBg.abort();
          this.activeWorkers.delete(threadId);
        }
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

      if (this.store.getActiveRunId(threadId)) {
        return { status: 409, code: "thread_busy" };
      }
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

    this.activeForeground.add(threadId);
    const controller = new AbortController();

    try {
      if (admission.sessionKind === "secretary") {
        const data = await this.executeSecretaryRun({
          runId: admission.runId,
          inputMessage: admission.inputMessage,
          inputText: body.text,
          ...(body.topicId ? { preferredTopicId: body.topicId } : {}),
          signal: controller.signal,
        });
        return { status: 200, data };
      }

      // Direct human intervention inside Worker session
      const worker = admission.worker;
      const topic = admission.topic;
      if (!worker || !topic) {
        return { status: 404, code: "thread_not_found" };
      }
      this.emitUpdate("worker_updated", {
        topicId: topic.id,
        threadId: worker.id,
        workerSessionId: worker.id,
      });

      const { assistantMessage, updatedWorker, blockedToolAttempts, pageUpdated } =
        await this.executeWorkerTurn(
          worker,
          topic,
          admission.runId,
          body.text,
          controller.signal,
          true,
        );

      this.emitUpdate(pageUpdated ? "page_updated" : "worker_updated", {
        topicId: topic.id,
        threadId: worker.id,
        workerSessionId: worker.id,
        pageId: pageUpdated,
      });

      return {
        status: 200,
        data: {
          userMessage: admission.inputMessage,
          assistantMessage,
          workerSession: updatedWorker,
          attentionItem: null,
          blockedToolAttempts,
        },
      };
    } catch (error) {
      this.store.transaction(() => {
        this.store.failDeskRun(threadId, admission.runId, "internal_error");
      });
      throw error;
    } finally {
      this.activeForeground.delete(threadId);
      if (threadId === "secretary") {
        this.scheduleCallbackDrain();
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
            openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
            workers: workers.map((w) => ({
              workerSessionId: w.id,
              name: w.name,
              state: w.workerState,
              pageId: pageByThread.get(w.id)?.id ?? w.lastReceipt?.page_id ?? null,
              latestReceiptOneLiner: w.lastReceipt?.summary ?? null,
            })),
            pages: pages.map((p) => {
              const summary = summarizePage(p, workerNameByThread.get(p.threadId));
              return { pageId: p.id, title: summary.title, version: p.version };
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
        title: summarizePage(page, workerNameByThread.get(page.threadId)).title,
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

    try {
      await this.executeSecretaryRun({
        runId: setup.runId,
        inputMessage: setup.inputMessage,
        inputText: envelope,
        isCallbackTurn: true,
      });
    } catch {
      this.store.transaction(() => {
        this.store.failDeskRun("secretary", setup.runId, "internal_error");
      });
    }
  }

  private async executeSecretaryRun(input: {
    runId: string;
    inputMessage: UserMessage;
    inputText: string;
    isCallbackTurn?: boolean;
    preferredTopicId?: string;
    revisionContext?: PageRevisionContext & { workerSessionId: string };
    signal?: AbortSignal;
  }): Promise<DeskSendMessageResponse> {
    const threadId = "secretary";
    const ownsForeground = !this.activeForeground.has(threadId);
    if (ownsForeground) this.activeForeground.add(threadId);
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
        ...(silentUpdates.length > 0 ? { silentUpdates } : {}),
        ...(input.preferredTopicId ? { preferredTopicId: input.preferredTopicId } : {}),
        ...(input.revisionContext ? { revisionContext: input.revisionContext } : {}),
        topics,
        signal,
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

      const assistantMessage = this.store.transaction(() =>
        this.store.completeDeskRun({
          threadId,
          runId: input.runId,
          botId: DESK_SECRETARY_BOT_ID,
          replyText: committedReplyText,
        }),
      );

      this.emitUpdate(attentionItem ? "attention_updated" : "message_committed", {
        threadId,
        topicId: turnOut.dispatchedTopicId ?? attentionItem?.topicId ?? null,
        workerSessionId: turnOut.workerSessionId ?? null,
        attentionItemId: attentionItem?.id ?? null,
        pageId: input.revisionContext?.pageId ?? null,
      });

      if (workerSession && workerSession.workerState === "running") {
        const bgRevision = input.revisionContext
          ? {
              pageId: input.revisionContext.pageId,
              annotations: input.revisionContext.annotations,
            }
          : undefined;
        const workerTaskPrompt = turnOut.dispatchedPrompt ?? input.inputText;
        setImmediate(
          () => void this.runWorkerInBackground(workerSession.id, workerTaskPrompt, bgRevision),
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
      if (ownsForeground) {
        this.store.transaction(() => {
          this.store.failDeskRun(threadId, input.runId, "internal_error");
        });
      }
      throw error;
    } finally {
      if (ownsForeground) this.activeForeground.delete(threadId);
    }
  }

  resolveAttentionItem(
    attentionId: string,
    decision: DeskResolveAttentionDecision,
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
        setImmediate(
          () =>
            void this.runWorkerInBackground(
              target.workerSessionId,
              target.task,
              target.revisionContext,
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

    const worker = this.store.transaction(() => this.store.getWorkerSession(workerId), "BEGIN");
    if (!worker) return { status: 404, code: "worker_not_found" };

    if (handbackContext) {
      const allMsgs = handbackContext.msgs;
      const baseIdx = baselineId ? allMsgs.findIndex((m) => m.id === baselineId) : -1;
      const takeoverMsgs = baseIdx >= 0 ? allMsgs.slice(baseIdx + 1) : allMsgs.slice(-4);
      const recentUsers = takeoverMsgs
        .filter((m) => m.author === "user")
        .slice(-2)
        .map((m) => m.text.replace(/\s+/g, " ").trim());
      const recentBot = takeoverMsgs
        .filter((m) => m.author === "bot")
        .slice(-1)
        .map((m) =>
          m.text
            .replace(/\s+/g, " ")
            .trim()
            .replace(/[。！!;；]+$/u, ""),
        );
      const pageVersionNote = handbackContext.rawPage
        ? `（活Page v${handbackContext.rawPage.version}）`
        : "";
      const rawSummary = [
        recentUsers.length > 0 ? `旁路改动：${recentUsers.join(" / ")}` : "用户已结束旁路接管",
        recentBot.length > 0 ? `处理结果：${recentBot[0]}${pageVersionNote}` : pageVersionNote,
      ]
        .filter(Boolean)
        .join("；");
      const summary = [...rawSummary].slice(0, 220).join("");
      const topicTitle = handbackContext.topic?.title ?? worker.topicId;
      const pageSummary = handbackContext.rawPage
        ? summarizePage({ ...handbackContext.rawPage, topicId: worker.topicId }, worker.name)
        : null;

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
      active.abort();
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
  ): Promise<{
    assistantMessage: BotMessage | null;
    updatedWorker: WorkerSession;
    receipt: WorkerReceipt;
    blockedToolAttempts: DeskBlockedToolAttempt[];
    pageUpdated: string | null;
    changedBlockIds: string[];
    changeSummary: string;
  }> {
    let stagedCreate: Extract<PageChange, { operation: "create" }> | null = null;
    const stagedMutations: PageBlockMutation[] = [];
    let stagedPageId: string | null = null;
    let baseVersion: number | null = null;
    let virtualBlocks: Array<{ id: string; text: string }> | null = null;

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
      readPage: (target) =>
        this.store.transaction(() => {
          if (target?.pageId) {
            return readPageByIdForTopic(this.db, target.pageId, worker.topicId);
          }
          if (target?.topicId && target.topicId !== worker.topicId) {
            return { ok: false, code: "cross_topic_denied" };
          }
          const page = readPage(this.db, worker.id);
          return {
            ok: true,
            page: page ? { ...page, topicId: worker.topicId } : null,
          };
        }, "BEGIN"),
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
          if (stagedCreate || stagedMutations.length > 0) {
            return { accepted: false, code: "change_already_staged" };
          }
          const livePage = this.store.transaction(() => readPage(this.db, worker.id), "BEGIN");
          const checked = checkPageChange(livePage, change);
          if (checked.accepted) stagedCreate = change;
          return checked;
        }
        if (stagedCreate) {
          return { accepted: false, code: "change_already_staged" };
        }
        const livePage = this.store.transaction(() => {
          if (targetPageId) {
            const byId = readPageById(this.db, targetPageId);
            return byId && byId.topicId === worker.topicId ? byId : null;
          }
          return readPage(this.db, worker.id);
        }, "BEGIN");
        if (!livePage) return { accepted: false, code: "page_not_found" };
        if (stagedPageId !== null && stagedPageId !== livePage.id) {
          return { accepted: false, code: "change_already_staged" };
        }
        stagedPageId ??= livePage.id;
        baseVersion ??= livePage.version;
        if (change.expectedVersion !== baseVersion) {
          return { accepted: false, code: "stale_version" };
        }
        virtualBlocks ??= livePage.blocks.map((block) => ({ ...block }));
        if (change.operation === "replace_block") {
          if (!virtualBlocks.some((block) => block.id === change.blockId)) {
            return { accepted: false, code: "unknown_block" };
          }
        } else if (change.operation === "insert_block") {
          if (
            change.afterBlockId !== null &&
            !virtualBlocks.some((block) => block.id === change.afterBlockId)
          ) {
            return { accepted: false, code: "unknown_block" };
          }
          const insertIdx =
            change.afterBlockId === null
              ? 0
              : virtualBlocks.findIndex((block) => block.id === change.afterBlockId) + 1;
          virtualBlocks.splice(insertIdx, 0, {
            id: `pending-${stagedMutations.length}`,
            text: change.text,
          });
        } else {
          const idx = virtualBlocks.findIndex((block) => block.id === change.blockId);
          if (idx === -1) return { accepted: false, code: "unknown_block" };
          if (virtualBlocks.length <= 1) {
            return { accepted: false, code: "cannot_delete_last_block" };
          }
          virtualBlocks.splice(idx, 1);
        }
        stagedMutations.push(change);
        return { accepted: true };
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
          changedBlockIds: [],
          changeSummary: "",
        };
      }
      let committedPageId = turnOut.pageId;
      let changedBlockIds: string[] = [];
      let changeSummary = "";
      const now = new Date().toISOString();

      if (stagedCreate) {
        const committed = commitPage(this.db, worker.id, runId, now, stagedCreate);
        if (committed) committedPageId = committed.id;
      } else if (stagedMutations.length > 0 && stagedPageId && baseVersion !== null) {
        const batchRes = commitPageBatch(this.db, {
          pageId: stagedPageId,
          expectedVersion: baseVersion,
          runId,
          now,
          changes: stagedMutations,
          ...(revisionContext
            ? {
                changeSummary: `已按 ${revisionContext.annotations.length} 条批注原地修订 ${stagedMutations.length} 个区块`,
              }
            : {}),
        });
        if (!batchRes.ok) {
          this.store.failDeskRun(worker.id, runId, "internal_error");
          throw new Error(`Page batch commit rejected: ${batchRes.code}`);
        }
        committedPageId = batchRes.page.id;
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
      const didUpdatePage = Boolean(stagedCreate || stagedMutations.length > 0);
      return {
        assistantMessage,
        updatedWorker: savedWorker,
        receipt: finalReceipt,
        blockedToolAttempts: turnOut.blockedToolAttempts,
        pageUpdated: didUpdatePage ? committedPageId : null,
        changedBlockIds,
        changeSummary,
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
    this.activeWorkers.set(workerSessionId, controller);
    try {
      const outcome = await this.executeWorkerTurn(
        setup.worker,
        setup.topic,
        setup.runId,
        task,
        controller.signal,
        false,
        revisionContext,
      );
      if (controller.signal.aborted || outcome.updatedWorker.workerState === "human_taken_over") {
        return;
      }
      const recorded = this.desk.recordWorkerReceipt(workerSessionId, outcome.receipt, {
        emitAttention: true,
        ...(outcome.changedBlockIds.length > 0
          ? {
              extraPayload: {
                changedBlockIds: outcome.changedBlockIds,
                changeSummary: outcome.changeSummary,
              },
            }
          : {}),
      });
      const updatedPageInfo = outcome.receipt.page_id
        ? this.store.transaction(() => {
            const p = readPageById(this.db, outcome.receipt.page_id as string);
            if (!p) return null;
            return {
              id: p.id,
              title: summarizePage(p, setup.worker.name).title,
              version: p.version,
            };
          }, "BEGIN")
        : null;
      this.enqueueDeskUpdate(`worker:${workerSessionId}`, {
        kind:
          outcome.receipt.status === "error" || outcome.receipt.status === "stalled"
            ? "worker_error"
            : "worker_done",
        wakeSecretary: true,
        topicId: setup.topic.id,
        topicTitle: setup.topic.title,
        workerSessionId,
        workerName: setup.worker.name,
        summary: outcome.receipt.summary,
        pageId: updatedPageInfo?.id ?? outcome.receipt.page_id ?? null,
        pageTitle: updatedPageInfo?.title ?? null,
        pageVersion: updatedPageInfo?.version ?? null,
        blocker: outcome.receipt.blocker ?? null,
        timestamp: new Date().toISOString(),
      });
      this.emitUpdate(outcome.pageUpdated ? "page_updated" : "worker_updated", {
        topicId: setup.topic.id,
        threadId: workerSessionId,
        workerSessionId,
        attentionItemId: recorded?.attentionItem?.id ?? null,
        pageId: outcome.receipt.page_id ?? null,
      });
    } catch {
      if (this.closed || controller.signal.aborted) return;
      this.store.transaction(() => {
        this.store.failDeskRun(workerSessionId, setup.runId, "internal_error");
        const latest = this.store.getWorkerSession(workerSessionId);
        if (latest && latest.workerState !== "human_taken_over") {
          this.desk.recordWorkerReceipt(
            workerSessionId,
            {
              status: "error",
              summary: "后台执行异常中断，请检查或人工接管。",
              blocker: "background_worker_error",
            },
            { emitAttention: true },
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
        summary: "后台执行异常中断，请检查或人工接管。",
        pageId: null,
        pageTitle: null,
        pageVersion: null,
        blocker: "background_worker_error",
        timestamp: new Date().toISOString(),
      });
      this.emitUpdate("attention_updated", {
        topicId: setup.topic.id,
        threadId: workerSessionId,
        workerSessionId,
      });
    } finally {
      if (this.activeWorkers.get(workerSessionId) === controller) {
        this.activeWorkers.delete(workerSessionId);
      }
    }
  }

  stop(): void {
    this.closed = true;
    this.pendingUpdates.clear();
    for (const controller of this.activeWorkers.values()) {
      controller.abort();
    }
    this.activeWorkers.clear();
  }
}
