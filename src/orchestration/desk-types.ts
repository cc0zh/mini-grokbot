import type { DatabaseSync } from "node:sqlite";
import type {
  Bot,
  CreateTopicBody,
  DeskBlockedToolAttempt,
  DeskSseEventName,
  DeskTopicView,
  DeskUpdateReason,
  MemoryItem,
  MemorySummaryItem,
  Message,
  SessionKind,
  TaskLifecycleMode,
  TaskTodo,
  Topic,
  WorkerReceipt,
  WorkerSession,
} from "../contracts/index.js";
import type { RunSessionLoopPort, SessionActivityEvent } from "../runtime/session-loop.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import type { DispatchWorkerResult, TopicSummaryView } from "./desk-actions.js";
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
      "你是个人 AI 指挥台的唯一全局秘书。只能使用 create_topic、dispatch_worker、stop_worker、get_worker_receipt、manage_schedule、list_topics、memory_search、memory_upsert。严禁直接搜索、读网页、调用 memory_read 或操作本地文件/脚本。",
    allowedTools: [],
  },
  {
    id: DESK_WORKER_BOT_ID,
    name: "DeskWorker",
    color: "teal",
    roleSummary: "主题 Worker：在隔离 Topic 内调用挂载的能力包执行任务并回报结构化结论。",
    instructions:
      "你是独立主题 Worker。只能在当前 Topic 内读取资料、联网调研并产出结构化结论，绝不跨 Topic 访问。",
    allowedTools: ["memory_upsert"],
  },
];

export function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface DeskSituationTopic {
  topicId: string;
  title: string;
  openAttentionCount: number;
  workers: Array<{
    workerSessionId: string;
    name: string;
    state: string;
    latestReceiptOneLiner: string | null;
  }>;
}

export interface DeskSituationSnapshot {
  openAttentionCount: number;
  topics: DeskSituationTopic[];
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
  targetSessionId?: string | null;
  topicId: string;
  topicTitle: string;
  workerSessionId: string | null;
  workerName: string | null;
  summary: string;
  blocker: string | null;
  needsUserInput?: string | null;
  decisionOptions?: readonly string[];
  retryBudget?: number;
  checkpointId?: string | null;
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
  createTopic(input: {
    title: string;
    stages?: string[];
    workspacePath?: string;
    autoDispatch?: boolean;
  }): unknown;
  dispatchWorker(input: {
    topicId: string;
    brief?: string;
    prompt?: string;
    task: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string;
    originSessionId?: string;
    originMessageId?: string;
    originText?: string;
    extraPayload?: Record<string, unknown>;
  }): DispatchWorkerResult;
  stopWorker(input: { workerSessionId: string }): unknown;
  steerWorker?(input: { workerSessionId: string; instruction: string }): unknown;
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
  memorySearch?(input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): unknown;
  memoryUpsert?(input: {
    summary: string;
    detail: string;
    scope?: "global" | "topic";
    topicId?: string;
    supersedesId?: string;
  }): unknown;
}

export interface SecretaryTurnInput {
  runId: string;
  threadId: string;
  sessionKind?: SessionKind;
  handoffSummary?: string | null;
  hardRules?: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  inputText: string;
  history: readonly Message[];
  situation: DeskSituationSnapshot;
  isCallbackTurn?: boolean;
  allowCallbackDispatch?: boolean;
  silentUpdates?: readonly DeskQueuedUpdate[];
  preferredTopicId?: string;
  topics: TopicSummaryView[];
  signal: AbortSignal;
  onActivity?: (event: SessionActivityEvent) => void;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (event: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  tools: SecretaryRunnerTools;
}

export interface DispatchedWorkerRecord {
  topicId: string;
  workerSessionId?: string;
  attentionItemId?: string;
  brief?: string;
  prompt: string;
}

export interface SecretaryTurnOutput {
  replyText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  dispatchedWorkers?: DispatchedWorkerRecord[];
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
  handoffSummary?: string | null;
  signal: AbortSignal;
  isHumanTakeover: boolean;
  hardRules?: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  memoryIndex?: readonly MemorySummaryItem[];
  recentCheckpoints?: ReadonlyArray<{
    id: string;
    stage: string | null;
    kind: string;
    intentSummary: string;
    decisionNotes: string;
    files: string[];
    createdAt: string;
  }>;
  onActivity?: (event: SessionActivityEvent) => void;
  onProgress?: (cause: "model" | "text" | "tool") => void;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (event: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  memorySearch(input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): unknown;
  memoryRead(input: { id: string }): unknown;
  memoryUpsert(input: {
    summary: string;
    detail: string;
    scope?: "global" | "topic";
    topicId?: string;
    supersedesId?: string;
  }): unknown;
  escalateToSecretary?(input: {
    reason: string;
    targetTopicHint?: string;
    suggestedAction?: string;
  }): {
    accepted: boolean;
    attentionItemId?: string;
  };
  updateTaskProgress?(input: {
    stage?: string;
    bounce?: boolean;
    todos?: TaskTodo[];
    lifecycleMode?: TaskLifecycleMode;
  }): unknown;
  onExecStart?(): void;
  onExecEnd?(): void;
  resolveTargetTopicId(toolName: string, args: unknown): string | undefined;
}

export interface WorkerTurnOutput {
  replyText: string;
  receipt: WorkerReceipt;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  decisionOptions?: string[];
  escalated?: boolean;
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

export interface DeskCallbackState {
  activeDrain: Promise<void> | null;
  activeController: AbortController | null;
  activeBatch: DeskQueuedUpdate[];
  scheduled: boolean;
}

export interface DeskRuntimeContext {
  readonly db: DatabaseSync;
  readonly store: CommandDeskStore;
  readonly runner: DeskAgentRunner;
  readonly events: DeskEventBus;
  readonly env: NodeJS.ProcessEnv;
  readonly globalMemoryDir: string | null;
  readonly defaultWorkspacesDir: string | null;
  createTopic(input: CreateTopicBody): DeskTopicView;
  readonly activeWorkers: Map<string, { controller: AbortController; watchdog?: RunWatchdog }>;
  readonly activeForeground: Set<string>;
  readonly activeHumanTurns?: Set<string>;
  readonly activeSteerHandlers: Map<string, (text: string) => boolean>;
  readonly sessionLoop?: RunSessionLoopPort;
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
    },
  ): void;
  emitStreamEvent<Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]): void;
  enqueueDeskUpdate(dedupKey: string, update: DeskQueuedUpdate): void;
  scheduleCallbackDrain(): void;
  preemptCallbackDrain(): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  runWorkerInBackground(workerSessionId: string, task: string): Promise<void>;
}
