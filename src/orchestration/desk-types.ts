import type { DatabaseSync } from "node:sqlite";
import type {
  Bot,
  DeskBlockedToolAttempt,
  DeskPageSummary,
  DeskSendMessageResponse,
  DeskSseEventName,
  DeskUpdateReason,
  Message,
  PageChange,
  PageWriteResult,
  Topic,
  TopicClaim,
  TopicClaimStatus,
  TopicDecision,
  TopicDecisionOption,
  TopicDecisionStatus,
  TopicPage,
  TopicTrack,
  TopicTrackStatus,
  UserMessage,
  WorkerReceipt,
  WorkerSession,
} from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import type { CommandDeskService, DispatchWorkerResult, TopicSummaryView } from "./command-desk.js";
import type { DeskEventBus, DeskSseDataMap } from "./desk-events.js";
import type { RunWatchdog, RunWatchdogLimits } from "./run-watchdog.js";

export const MAX_CALLBACK_AUTO_RETRIES = 1;
export const DESK_SECRETARY_BOT_ID = "desk-secretary";
export const DESK_WORKER_BOT_ID = "desk-worker";

export const DESK_SYSTEM_BOTS: readonly Bot[] = [
  {
    id: DESK_SECRETARY_BOT_ID,
    name: "DeskSecretary",
    color: "blue",
    roleSummary: "全局秘书：拆活、派发/叫停 Worker、读取结构化回执，绝不直接干活。",
    instructions:
      "你是个人 AI 指挥台的唯一全局秘书。只能使用 dispatch_worker、stop_worker、get_worker_receipt、manage_schedule、list_topics。严禁直接搜索、读网页或写 Page。",
    allowedTools: [],
  },
  {
    id: DESK_WORKER_BOT_ID,
    name: "DeskWorker",
    color: "teal",
    roleSummary: "主题 Worker：在隔离 Topic 内调用挂载的能力包产出或更新活 Page。",
    instructions:
      "你是独立主题 Worker。只能在当前 Topic 内读取资料、联网调研并原地更新活 Page，绝不跨 Topic 访问。",
    allowedTools: ["write_page", "write_memory"],
  },
];

export function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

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

export interface TopicActiveSurface {
  pinnedDecisions: Array<{ id: string; text: string }>;
  openQuestions: Array<{ id: string; question: string; options: string[] }>;
  tracks: Array<{ id: string; title: string; status: string; blocker: string | null }>;
  flaggedClaims: Array<{ id: string; statement: string; status: string }>;
}

export interface DeskSituationTopic {
  topicId: string;
  title: string;
  memoryExcerpt: string;
  openAttentionCount: number;
  activeSurface: TopicActiveSurface;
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
  activeSurface: TopicActiveSurface;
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
  recordTopicDecision?(input: {
    id?: string;
    status: TopicDecisionStatus;
    question: string;
    chosenOptionId?: string | null;
    decisionText?: string;
    rationale?: string;
    options?: readonly TopicDecisionOption[];
  }): { accepted: boolean; decision?: TopicDecision };
  upsertTopicTrack?(input: {
    id?: string;
    title: string;
    status: TopicTrackStatus;
    blockerReason?: string | null;
    nextAction?: string;
  }): { accepted: boolean; track?: TopicTrack };
  upsertTopicClaim?(input: {
    id?: string;
    statement: string;
    sourceUrl?: string | null;
    sourceLabel?: string;
    status: TopicClaimStatus;
  }): { accepted: boolean; claim?: TopicClaim };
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

export function summarizePage(page: TopicPage, workerName?: string): DeskPageSummary {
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

export interface DeskCallbackState {
  activeDrain: Promise<void> | null;
  activeController: AbortController | null;
  activeBatch: DeskQueuedUpdate[];
  scheduled: boolean;
}

export interface DeskRuntimeContext {
  readonly db: DatabaseSync;
  readonly desk: CommandDeskService;
  readonly store: CommandDeskStore;
  readonly runner: DeskAgentRunner;
  readonly events: DeskEventBus;
  readonly env: NodeJS.ProcessEnv;
  readonly activeWorkers: Map<string, { controller: AbortController; watchdog?: RunWatchdog }>;
  readonly activeForeground: Set<string>;
  readonly activeSteerHandlers: Map<string, (text: string) => boolean>;
  readonly pendingUserQueue: Map<
    string,
    Array<{ submissionId: string; text: string; topicId?: string; message: UserMessage }>
  >;
  readonly steeredReceipts: Map<
    string,
    Map<string, { text: string; response: DeskSendMessageResponse }>
  >;
  readonly pendingUpdates: Map<string, DeskQueuedUpdate>;
  readonly takeoverBaselineMsgId: Map<string, string | null>;
  readonly autoRetryCountByWorker: Map<string, number>;
  readonly callbackState: DeskCallbackState;
  isClosed(): boolean;
  readWatchdogLimits(): RunWatchdogLimits | undefined;
  touchTopicFocusLease(topicId: string, nowMs?: number): number;
  ensureSystemBots(): void;
  emitUpdate(
    reason: DeskUpdateReason,
    refs?: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
      pageId?: string | null;
    },
  ): void;
  emitStreamEvent<Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]): void;
  enqueueDeskUpdate(dedupKey: string, update: DeskQueuedUpdate): void;
  scheduleCallbackDrain(): void;
  preemptCallbackDrain(): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  runWorkerInBackground(
    workerSessionId: string,
    task: string,
    revisionContext?: PageRevisionContext,
  ): Promise<void>;
}
