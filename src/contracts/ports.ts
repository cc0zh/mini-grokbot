import type {
  ApprovalDispatchPayload,
  CapabilityPackId,
  Message,
  SessionActivityEvent,
  SessionLoopTerminalStatus,
  ToolId,
  Topic,
  WorkerReceipt,
  WorkerSession,
  WorkerState,
} from "./domain.js";
import type { DeskBlockedToolAttempt } from "./http-types.js";
import type { MemoryItem, MemorySummaryItem } from "./memory-schemas.js";
import type {
  InspectReceiptInput,
  ReplyWorkerAskInput,
  SpawnSubagentInput,
  SpawnSubagentResult,
  StaleReadNotice,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
  WorkerAskInput,
} from "./receipt-schemas.js";
import type { TurnTraceCollector } from "./trace-schemas.js";
import type { WorkflowBlueprint, WorkflowPresetId } from "./workflow-schemas.js";
import type { SnapshotSandboxMode, TaskLifecycleMode, TaskTodo } from "./workspace-schemas.js";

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
  | "worker_ask"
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
  askId?: string | null;
  receiptIds?: readonly string[];
  retryBudget?: number;
  checkpointId?: string | null;
  originalTask?: string;
  changedFiles?: readonly string[];
  verification?: string | null;
  unverified?: string | null;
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
        | "worker_running"
        | "stale_epoch";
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

export interface DispatchedWorkerRecord {
  topicId: string;
  workerSessionId?: string;
  attentionItemId?: string;
  brief?: string;
  prompt: string;
}

export interface ControlPlaneToolHandlers {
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
    extraPayload?: Partial<ApprovalDispatchPayload>;
  }): DispatchWorkerResult;
  stopWorker(input: { workerSessionId: string }): unknown;
  steerWorker?(input: { workerSessionId: string; instruction: string }): unknown;
  getWorkerReceipt(input: { workerSessionId: string }): unknown;
  sessionStats?(input: { threadId: string }): unknown;
  sessionActivity?(input: { threadId: string; limit?: number }): unknown;
  sessionRead?(input: {
    threadId: string;
    limit?: number;
    messageId?: string;
    offset?: number;
  }): unknown;
  inspectReceipt?(input: InspectReceiptInput): unknown;
  replyWorkerAsk?(input: ReplyWorkerAskInput): unknown;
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
  dispatchWorkflow?(input: {
    topicId: string;
    presetId?: WorkflowPresetId;
    blueprint?: WorkflowBlueprint;
    title?: string;
    prompt?: string;
    verifyCommand?: string;
    branches?: string[];
    maxBounces?: number;
    args?: Record<string, unknown>;
  }): unknown;
}

export interface DataPlaneToolHandlers {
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
  inspectReceipt?(input: InspectReceiptInput): unknown;
  ask?(input: WorkerAskInput): {
    accepted: boolean;
    route: "secretary_relay" | "human_attention";
    askId?: string;
    attentionItemId?: string;
    code?: string;
  };
  spawnSubagent?(input: SpawnSubagentInput): Promise<SpawnSubagentResult> | SpawnSubagentResult;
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

export interface WorkspaceToolHooks {
  listProjectFiles(topicId: string, workspacePath: string | null): unknown;
  readProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    options?: { offset?: number; limit?: number },
  ): unknown;
  writeProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    content: string,
  ): unknown;
  editProjectFile?(
    topicId: string,
    workspacePath: string | null,
    input: { path: string; oldText: string; newText: string; replaceAll?: boolean },
  ): unknown;
  grepProjectFiles?(
    topicId: string,
    workspacePath: string | null,
    input: {
      pattern: string;
      path?: string;
      glob?: string;
      caseSensitive?: boolean;
      maxResults?: number;
    },
  ): unknown;
  findProjectFiles?(
    topicId: string,
    workspacePath: string | null,
    input: { pattern?: string; path?: string; maxResults?: number },
  ): unknown;
  runProjectScript(
    workspacePath: string | null,
    input: {
      command: string;
      args?: string[];
      timeoutMs?: number;
      signal?: AbortSignal;
      executionRootDir?: string | null;
      maxConcurrentExecs?: number;
    },
  ): Promise<unknown> | unknown;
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

export type ToolInvokeHandler<TInput = never, TResult = unknown> = (
  input: TInput,
) => Promise<TResult> | TResult;

export type ToolHandlerMap = Readonly<Partial<Record<ToolId, (input: unknown) => unknown>>>;

export type TurnToolBindingSpec =
  | {
      plane: "control";
      sessionKind: "secretary" | "standalone";
      actorTopicId: string | null;
      toolHandlers: ToolHandlerMap;
      handlers: ControlPlaneToolHandlers;
    }
  | {
      plane: "data";
      topic: Topic;
      toolHandlers: ToolHandlerMap;
      executionRootDir?: string | null;
      sandboxMode?: SnapshotSandboxMode;
      callerDepth?: number;
      allowedPacks?: readonly CapabilityPackId[] | null;
      onExecStart?(): void;
      onExecEnd?(): void;
      resolveTargetTopicId?(toolName: string, args: unknown): string | undefined;
      handlers: DataPlaneToolHandlers;
    };

export type TurnPromptContextSpec =
  | {
      plane: "control";
      sessionKind: "secretary" | "standalone";
      actorTopicId: string | null;
      situation: DeskSituationSnapshot;
      silentUpdates: readonly DeskQueuedUpdate[];
      isUpdatesTurn: boolean;
      inputText: string;
    }
  | {
      plane: "data";
      topic: Topic;
      workerName: string;
      isHumanTurn: boolean;
      memoryIndex: readonly MemorySummaryItem[];
      recentCheckpoints: readonly RawCheckpointRelay[];
      staleReads?: readonly StaleReadNotice[];
      inputText: string;
    };

export interface EmpiricalTurnEvidence {
  readonly dispatchedWorkers: readonly DispatchedWorkerRecord[];
  readonly changedFiles: readonly string[];
  readonly verificationNotes: readonly string[];
  readonly askRequest: {
    readonly question: string;
    readonly options: readonly string[];
    readonly receiptIds: readonly string[];
    readonly mustAskHuman: boolean;
    readonly askId?: string;
    readonly route?: "secretary_relay" | "human_attention";
  } | null;
}

export interface AgentTurnExecutionRequest {
  runId: string;
  threadId: string;
  trustLevel: "human" | "delegated";
  history: readonly Message[];
  replayReceipts?: readonly ToolReceiptReplayRow[];
  handoffSummary: string | null;
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  promptSpec: TurnPromptContextSpec;
  toolSpec: TurnToolBindingSpec;
  signal: AbortSignal;
  livenessCheck?: () => boolean;
  maxLlmTurns?: number;
  maxToolCalls?: number;
  onActivity?: (event: SessionActivityEvent) => void;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (event: DeskToolActivityEvent) => void;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  traceCollector?: TurnTraceCollector;
}

export interface AgentTurnExecutionResult {
  status: SessionLoopTerminalStatus;
  finalTurnText: string;
  lastAnyTurnText: string;
  stopReason: string | null;
  errorMessage: string | null;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  llmTurnCount: number;
  toolCallCount: number;
  historyStats: {
    historyTotal: number;
    historyIncluded: number;
    historyOmitted: number;
  };
  evidence: EmpiricalTurnEvidence;
  toolExecutions?: readonly ToolExecutionCapture[];
}

export interface AgentTurnDriver {
  getPaidLlmCallCount(): number;
  formatDeskUpdates(updates: readonly DeskQueuedUpdate[]): string;
  formatDeskDispatch(info: {
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    brief: string;
    prompt: string;
  }): string;
  executeTurn(request: AgentTurnExecutionRequest): Promise<AgentTurnExecutionResult>;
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
