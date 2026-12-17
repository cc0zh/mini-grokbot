import type { AgentType } from "../../shared/agent-primitives.js";
import type {
  DeskBlockedToolAttempt,
  DeskQueuedUpdate,
  Message,
  RawLlmUsage,
  Topic,
  WorkerReceipt,
} from "../../shared/domain.js";
import type { MemoryItem } from "../../shared/memory-schemas.js";
import type {
  RunFailure,
  RunOwnerKind,
  SessionKind,
  WorkerState,
} from "../../shared/session-state.js";
import type { TaskMeta } from "../../shared/workspace-schemas.js";

export interface TraceWorkspaceManifestEntry {
  sha256: string;
  size: number;
  mtimeMs: number;
}

export type TraceOutcomeStatus =
  | "done"
  | "waiting_user"
  | "error"
  | "aborted"
  | "truncated"
  | "stalled";

export interface TraceMeta {
  traceVersion: 1;
  runId: string;
  threadId: string;
  sessionKind: SessionKind;
  topicId: string | null;
  epoch: number;
  ownerKind: RunOwnerKind;
  recordedAt: string;
  inputText: string;
  durationMs: number;
}

export interface TraceRecordedOutcome {
  status: TraceOutcomeStatus;
  failureCode: RunFailure | null;
  stopReason: string | null;
  livenessReason: string | null;
  errorMessage: string | null;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  receipt: WorkerReceipt | null;
  checkpointId: string | null;
  replyText: string | null;
  changedFiles: string[];
  llmTurnCount: number;
  toolCallCount: number;
}

export interface TraceSeedThread {
  id: string;
  name: string;
  sessionKind: SessionKind;
  agentType?: AgentType;
  workflowRunId?: string | null;
  workflowNodeId?: string | null;
  dismissedAt?: number | null;
  topicId: string | null;
  parentThreadId: string | null;
  workerState: WorkerState | null;
  lastReceipt: WorkerReceipt | null;
  handoffSummary: string | null;
  handoffBoundaryMsgId: string | null;
  metaJson: string;
  taskMeta: TaskMeta | null;
  autoRetryCount: number;
  runEpoch: number;
  createdAt: string;
  updatedAt: string;
}

export interface TraceSeedState {
  thread: TraceSeedThread | null;
  messages: Message[];
  handoffSummary: string | null;
  topic: Topic | null;
  hardRules: {
    global: MemoryItem[];
    topic: MemoryItem[];
  };
  memoryItems: MemoryItem[];
  claimedNotices: DeskQueuedUpdate[];
  silentUpdates: DeskQueuedUpdate[];
  baselineManifest: Record<string, TraceWorkspaceManifestEntry> | null;
  sourceBlobsDir: string | null;
  inlineBlobs?: Record<string, string>;
}

export interface TraceRawToolCall {
  id: string;
  name: string;
  rawArguments: string;
}

export interface TraceLlmFrame {
  turnIndex: number;
  systemPromptHash: string;
  historyStats: {
    historyTotal: number;
    historyIncluded: number;
    historyOmitted: number;
  };
  textChunks: string[];
  toolCalls: TraceRawToolCall[];
  stopReason: string | null;
  errorMessage: string | null;
  elapsedMs: number;
  usage?: RawLlmUsage;
}

export interface TraceWebSearchRecord {
  query: string;
  result: unknown;
  elapsedMs: number;
}

export interface TraceWebFetchRecord {
  url: string;
  result: unknown;
  elapsedMs: number;
}

export interface TraceProjectScriptRecord {
  command: string;
  args?: string[];
  timeoutMs?: number;
  result: unknown;
  elapsedMs: number;
}

export type TraceExternalSignal =
  | {
      kind: "steer";
      text: string;
      afterToolCalls: number;
      afterLlmTurns: number;
      atOffsetMs: number;
    }
  | {
      kind: "abort" | "watchdog";
      reason: string;
      afterToolCalls: number;
      afterLlmTurns: number;
      atOffsetMs: number;
    };

export interface TraceExternalTape {
  webSearches: TraceWebSearchRecord[];
  webFetches: TraceWebFetchRecord[];
  projectScripts: TraceProjectScriptRecord[];
  signals: TraceExternalSignal[];
}

export interface TurnTraceBundle {
  meta: TraceMeta;
  recordedOutcome: TraceRecordedOutcome;
  seedState: TraceSeedState;
  llmFrames: TraceLlmFrame[];
  externalTape: TraceExternalTape;
}

export interface TurnTraceCollector {
  recordLlmFrame(frame: TraceLlmFrame): void;
  recordWebSearch(entry: TraceWebSearchRecord): void;
  recordWebFetch(entry: TraceWebFetchRecord): void;
  recordProjectScript(entry: TraceProjectScriptRecord): void;
  recordSignal(signal: TraceExternalSignal): void;
}

export interface ExternalTapeResolver {
  resolveWebSearch?(query: string): Promise<unknown> | unknown;
  resolveWebFetch?(url: string): Promise<unknown> | unknown;
  resolveProjectScript?(input: {
    command: string;
    args?: string[];
    timeoutMs?: number;
  }): Promise<unknown> | unknown;
}
