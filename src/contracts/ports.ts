import type {
  CapabilityPackId,
  Message,
  SessionActivityEvent,
  SessionKind,
  Topic,
  WorkerReceipt,
  WorkerSession,
  WorkerState,
} from "./domain.js";
import type { DeskBlockedToolAttempt } from "./http-types.js";
import type { MemoryItem, MemorySummaryItem } from "./memory-schemas.js";
import type { TaskLifecycleMode, TaskTodo } from "./v2-schemas.js";

export function escapePromptData(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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

export type DispatchWorkerResult =
  | { accepted: true; workerSessionId: string; workerState: "running" }
  | {
      accepted: false;
      code:
        | "topic_not_found"
        | "worker_not_found"
        | "cross_topic_denied"
        | "worker_human_busy"
        | "worker_running";
    }
  | { accepted: false; code: "approval_required"; attentionItemId: string };

export interface TopicSummaryView {
  id: string;
  title: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch: boolean;
  workers: Array<{
    id: string;
    name: string;
    workerState: WorkerState;
    lastReceipt: WorkerReceipt | null;
  }>;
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
  actorTopicId?: string | null;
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
  isHumanTurn: boolean;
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

export interface RawCheckpointRelay {
  id: string;
  stage: string | null;
  kind: string;
  intentSummary: string;
  decisionNotes: string;
  files: string[];
  createdAt: string;
}

export interface RawDispatcherContextData {
  kind: "dispatcher";
  threadId: string;
  name: string;
  sessionKind: "secretary" | "standalone";
  topicId: string | null;
  topicTitle: string | null;
  history: readonly Message[];
  handoffSummary: string | null;
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  situation: DeskSituationSnapshot;
  hasActiveRun: boolean;
  rollThresholdTokens: number;
}

export interface RawWorkerContextData {
  kind: "worker";
  threadId: string;
  name: string;
  sessionKind: "worker";
  topic: Topic;
  worker: WorkerSession;
  history: readonly Message[];
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  memoryIndex: readonly MemorySummaryItem[];
  recentCheckpoints: readonly RawCheckpointRelay[];
  hasActiveRun: boolean;
  isHumanTurn: boolean;
}

export type RawSessionContextData = RawDispatcherContextData | RawWorkerContextData;

export interface CollectedSessionContextData {
  current: RawSessionContextData;
  peers: RawSessionContextData[];
}
