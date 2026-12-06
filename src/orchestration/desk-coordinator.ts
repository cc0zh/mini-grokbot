import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type BotMessage,
  type CreateTopicBody,
  type DeskBlockedToolAttempt,
  type DeskPageSummary,
  type DeskResolveAttentionDecision,
  type DeskResolveAttentionResponse,
  type DeskSendMessageBody,
  type DeskSendMessageResponse,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskTopicView,
  type DeskUpdateReason,
  type DeskWorkerSummary,
  type PageChange,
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
  checkPageChange,
  commitPage,
  getPageTopicId,
  listPagesByTopic,
  readPage,
  readPageById,
  readPageByIdForTopic,
} from "../state/pages.js";
import {
  CommandDeskService,
  type DispatchWorkerResult,
  type TopicSummaryView,
} from "./command-desk.js";
import { DeskEventBus } from "./desk-events.js";

export const DESK_SECRETARY_BOT_ID = "desk-secretary";
export const DESK_WORKER_BOT_ID = "desk-worker";

export interface SecretaryRunnerTools {
  dispatchWorker(input: {
    topicId: string;
    task: string;
    workerSessionId?: string;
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
  preferredTopicId?: string;
  topics: TopicSummaryView[];
  signal: AbortSignal;
  tools: SecretaryRunnerTools;
}

export interface SecretaryTurnOutput {
  replyText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  dispatchedTopicId?: string;
  workerSessionId?: string;
  attentionItemId?: string;
}

export interface WorkerTurnInput {
  runId: string;
  threadId: string;
  topic: Topic;
  worker: WorkerSession;
  inputText: string;
  page: TopicPage | null;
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

  getPage(pageId: string): TopicPage | null {
    return this.store.transaction(() => readPageById(this.db, pageId), "BEGIN");
  }

  async sendMessage(
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | { status: 200; data: DeskSendMessageResponse }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "worker_human_taken_over" | "submission_conflict" }
  > {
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
        const topics = this.desk.listTopics();
        const turnOut = await this.runner.runSecretaryTurn({
          runId: admission.runId,
          threadId,
          inputText: body.text,
          ...(body.topicId ? { preferredTopicId: body.topicId } : {}),
          topics,
          signal: controller.signal,
          tools: {
            dispatchWorker: (input) =>
              this.desk.dispatchWorker({
                topicId: input.topicId,
                task: input.task,
                ...(input.workerSessionId ? { workerSessionId: input.workerSessionId } : {}),
                requestedBy: "secretary",
              }),
            stopWorker: (input) => this.desk.stopWorker(input.workerSessionId),
            getWorkerReceipt: (input) => this.desk.getWorkerReceipt(input.workerSessionId),
            manageSchedule: (input) => {
              if (input.action === "create") {
                if (!input.topicId || !input.kind || !input.taskPrompt) {
                  return { ok: false, code: "invalid_request" };
                }
                return this.desk.manageSchedule({
                  action: "create",
                  topicId: input.topicId,
                  kind: input.kind,
                  taskPrompt: input.taskPrompt,
                  ...(input.cronExpr ? { cronExpr: input.cronExpr } : {}),
                  ...(input.runAt ? { runAt: input.runAt } : {}),
                });
              }
              if (input.action === "list") {
                return this.desk.manageSchedule({
                  action: "list",
                  ...(input.topicId ? { topicId: input.topicId } : {}),
                });
              }
              if (!input.scheduleId) return { ok: false, code: "invalid_request" };
              return this.desk.manageSchedule({
                action: input.action,
                scheduleId: input.scheduleId,
              });
            },
            listTopics: () => this.desk.listTopics(),
          },
        });

        const assistantMessage = this.store.transaction(() =>
          this.store.completeDeskRun({
            threadId,
            runId: admission.runId,
            botId: DESK_SECRETARY_BOT_ID,
            replyText: turnOut.replyText,
          }),
        );
        const attentionItemId = turnOut.attentionItemId;
        const workerSessionId = turnOut.workerSessionId;
        const attentionItem = attentionItemId
          ? this.store.transaction(() => this.store.getAttentionItem(attentionItemId), "BEGIN")
          : null;
        const workerSession = workerSessionId
          ? this.store.transaction(() => this.store.getWorkerSession(workerSessionId), "BEGIN")
          : null;

        this.emitUpdate(attentionItem ? "attention_updated" : "message_committed", {
          threadId,
          topicId: turnOut.dispatchedTopicId ?? attentionItem?.topicId ?? null,
          workerSessionId: turnOut.workerSessionId ?? null,
          attentionItemId: attentionItem?.id ?? null,
        });

        if (workerSession && workerSession.workerState === "running") {
          setImmediate(() => void this.runWorkerInBackground(workerSession.id, body.text));
        }

        return {
          status: 200,
          data: {
            userMessage: admission.inputMessage,
            assistantMessage,
            workerSession,
            attentionItem,
            blockedToolAttempts: turnOut.blockedToolAttempts,
          },
        };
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
    let launchTarget: { workerSessionId: string; task: string; topicId: string } | undefined;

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
          typeof item.payload.task === "string" && item.payload.task.trim()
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
        launchTarget = {
          workerSessionId: dispatch.workerSessionId,
          task,
          topicId: item.topicId,
        };
        return {
          status: 200,
          data: { attentionItem: resolved, workerSession: worker },
        };
      }

      const nextStatus = decision === "cancel" || decision === "dismiss" ? "dismissed" : "resolved";
      const updated = this.store.resolveAttentionItem(attentionId, nextStatus);
      if (!updated) return { status: 404, code: "attention_not_found" };
      const worker = updated.workerSessionId
        ? this.store.getWorkerSession(updated.workerSessionId)
        : null;
      return {
        status: 200,
        data: { attentionItem: updated, workerSession: worker },
      };
    });

    if (result.status === 200) {
      this.emitUpdate("attention_updated", {
        topicId: result.data.attentionItem.topicId,
        workerSessionId: result.data.workerSession?.id ?? null,
        attentionItemId: result.data.attentionItem.id,
        pageId: result.data.attentionItem.pageId,
      });
      if (launchTarget) {
        const target = launchTarget;
        setImmediate(() => void this.runWorkerInBackground(target.workerSessionId, target.task));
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
    const res = this.desk.handBackWorker(workerId);
    if (!res.accepted) {
      return res.code === "worker_not_found"
        ? { status: 404, code: "worker_not_found" }
        : { status: 409, code: "not_taken_over" };
    }
    const worker = this.store.transaction(() => this.store.getWorkerSession(workerId), "BEGIN");
    if (!worker) return { status: 404, code: "worker_not_found" };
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
  ): Promise<{
    assistantMessage: BotMessage | null;
    updatedWorker: WorkerSession;
    receipt: WorkerReceipt;
    blockedToolAttempts: DeskBlockedToolAttempt[];
    pageUpdated: string | null;
  }> {
    let stagedPageChange: PageChange | null = null;
    const rawCurrent = this.store.transaction(() => readPage(this.db, worker.id), "BEGIN");
    const currentPage: TopicPage | null = rawCurrent
      ? { ...rawCurrent, topicId: worker.topicId }
      : null;

    const turnOut = await this.runner.runWorkerTurn({
      runId,
      threadId: worker.id,
      topic,
      worker,
      inputText: task,
      page: currentPage,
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
        const targetPageId = target?.pageId;
        if (targetPageId) {
          const ownerTopic = this.store.transaction(
            () => getPageTopicId(this.db, targetPageId),
            "BEGIN",
          );
          if (ownerTopic && ownerTopic !== worker.topicId) {
            return { accepted: false, code: "inactive_run" };
          }
        }
        if (stagedPageChange) {
          return { accepted: false, code: "change_already_staged" };
        }
        const livePage = this.store.transaction(() => readPage(this.db, worker.id), "BEGIN");
        const checked = checkPageChange(livePage, change);
        if (checked.accepted) stagedPageChange = change;
        return checked;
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
        };
      }
      let committedPageId = turnOut.pageId;
      if (stagedPageChange) {
        const committed = commitPage(
          this.db,
          worker.id,
          runId,
          new Date().toISOString(),
          stagedPageChange,
        );
        if (committed) committedPageId = committed.id;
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
        pageUpdated: stagedPageChange ? committedPageId : null,
      };
    });
  }

  private async runWorkerInBackground(workerSessionId: string, task: string): Promise<void> {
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
      );
      if (controller.signal.aborted || outcome.updatedWorker.workerState === "human_taken_over") {
        return;
      }
      const recorded = this.desk.recordWorkerReceipt(workerSessionId, outcome.receipt, {
        emitAttention: true,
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
    for (const controller of this.activeWorkers.values()) {
      controller.abort();
    }
    this.activeWorkers.clear();
  }
}
