import type { AgentType, CapabilityPackId } from "./agent-primitives.js";
import type {
  DeskBlockedToolAttempt,
  DeskQueuedUpdate,
  DeskToolActivityEvent,
  Message,
  RawCheckpointRelay,
  RawLlmUsage,
  SessionActivityEvent,
  Topic,
  TopicWorkflowSummaryItem,
  WorkerSession,
} from "./domain.js";
import type {
  MemoryCompactionCandidateInput,
  MemoryItem,
  MemorySummaryItem,
} from "./memory-schemas.js";
import type {
  EmpiricalTurnEvidence,
  FileWriteFreshnessCheckResult,
  StaleReadNotice,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
} from "./receipt-schemas.js";
import type { SessionLoopTerminalStatus, VerificationStatus } from "./session-state.js";
import type { DiscoveredSkillMeta } from "./skill-schemas.js";
import type { TypedToolHandlerMap } from "./tool-handler-ports.js";
import type { TurnTraceCollector } from "./trace-schemas.js";
import type { CowReadonlyMount, SnapshotSandboxMode } from "./workspace-schemas.js";

export interface DeskSituationTopic {
  topicId: string;
  title: string;
  openAttentionCount: number;
  activeCoworkerCount?: number;
  maxActiveCoworkers?: number;
  workers: Array<{
    workerSessionId: string;
    name: string;
    agentType?: AgentType;
    state: string;
    verificationStatus?: VerificationStatus;
    treeVerified?: boolean;
    latestReceiptOneLiner: string | null;
  }>;
  workflows?: TopicWorkflowSummaryItem[];
}

export interface DeskSituationSnapshot {
  openAttentionCount: number;
  topics: DeskSituationTopic[];
}

export interface DataTurnRuntimeHooks {
  listSnapshotFiles?(snapshotId: string): unknown;
  readSnapshotFile?(input: {
    readonly snapshotId: string;
    readonly path: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  }): unknown;
  onExecStart?(): void;
  onExecEnd?(): void;
  resolveTargetTopicId?(toolName: string, args: unknown): string | undefined;
  checkFileWriteFreshness?(relPath: string): FileWriteFreshnessCheckResult;
  capturePreScriptReadState?(): unknown;
  reconcilePostScriptReadState?(preState: unknown): readonly string[];
}

export type TurnToolBindingSpec =
  | {
      plane: "control";
      sessionKind: "secretary";
      actorTopicId: string | null;
      toolHandlers: TypedToolHandlerMap;
    }
  | ({
      plane: "data";
      sessionKind?: "coworker" | "subagent";
      agentType?: AgentType;
      workflowRunId?: string | null;
      workflowNodeId?: string | null;
      writeScope?: readonly string[];
      topic: Topic;
      toolHandlers: TypedToolHandlerMap;
      executionRootDir?: string | null;
      readonlyMounts?: readonly CowReadonlyMount[];
      sandboxMode?: SnapshotSandboxMode;
      callerDepth?: number;
      allowedPacks?: readonly CapabilityPackId[] | null;
      activatedGlobalSkillDirs?: Set<string>;
    } & DataTurnRuntimeHooks);

export type TurnPromptContextSpec =
  | {
      plane: "control";
      sessionKind: "secretary";
      actorTopicId: string | null;
      situation: DeskSituationSnapshot;
      silentUpdates: readonly DeskQueuedUpdate[];
      isUpdatesTurn: boolean;
      inputText: string;
      availableSkillsXml?: string;
      loadedSkills?: readonly DiscoveredSkillMeta[];
    }
  | {
      plane: "data";
      sessionKind?: "coworker" | "subagent";
      agentType?: AgentType;
      topic: Topic;
      workerName: string;
      isHumanTurn: boolean;
      memoryIndex: readonly MemorySummaryItem[];
      l2RemainingCount?: number;
      recentCheckpoints: readonly RawCheckpointRelay[];
      staleReads?: readonly StaleReadNotice[];
      inputText: string;
      availableSkillsXml?: string;
      loadedSkills?: readonly DiscoveredSkillMeta[];
      activatedGlobalSkillDirs?: Set<string>;
    };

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
  onThinkingDelta?: (delta: string, meta?: { readonly reset?: boolean }) => void;
  onTextDelta?: (delta: string, meta?: { readonly reset?: boolean }) => void;
  onToolActivity?: (event: DeskToolActivityEvent) => void;
  onToolExecution?: ((capture: ToolExecutionCapture) => void) | undefined;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  traceCollector?: TurnTraceCollector | undefined;
}

export interface AgentTurnExecutionResult {
  status: SessionLoopTerminalStatus;
  finalTurnText: string;
  lastAnyTurnText: string;
  thinkingText?: string | null;
  thinkingDurationMs?: number;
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
  usage?: RawLlmUsage | undefined;
  toolExecutions?: readonly ToolExecutionCapture[];
}

export interface MemoryCompactionTurnDigest {
  readonly turnIndex: number;
  readonly threadId: string;
  readonly userText: string;
  readonly assistantText: string;
  readonly touchedFiles: readonly string[];
  readonly originMessageId: string | null;
}

export interface MemoryCompactionDistillRequest {
  readonly topicId: string;
  readonly topicTitle: string;
  readonly turns: readonly MemoryCompactionTurnDigest[];
  readonly existingExperiences: ReadonlyArray<{
    readonly id: string;
    readonly summary: string;
    readonly detail: string;
    readonly keywords: string;
    readonly relPath: string | null;
    readonly dirtyReason: string | null;
  }>;
  readonly dirtyFiles: ReadonlyArray<{
    readonly memoryId: string;
    readonly relPath: string;
    readonly exists: boolean;
    readonly excerpt: string | null;
  }>;
  readonly retryFeedback?: string | null;
  readonly signal: AbortSignal;
}

export type MemoryCompactionDistillResult =
  | {
      readonly ok: true;
      readonly rawText: string;
      readonly noop: boolean;
      readonly candidates: readonly MemoryCompactionCandidateInput[];
    }
  | {
      readonly ok: false;
      readonly errorKind?: "invalid_output" | "transient_network" | "fatal";
      readonly errorMessage: string;
      readonly rawText?: string;
    };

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
  distillTopicMemory?(
    request: MemoryCompactionDistillRequest,
  ): Promise<MemoryCompactionDistillResult>;
}

export interface RawDispatcherContextData {
  kind: "dispatcher";
  threadId: string;
  name: string;
  sessionKind: "secretary";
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
  sessionKind: "coworker" | "subagent";
  agentType: AgentType;
  topic: Topic;
  worker: WorkerSession;
  history: readonly Message[];
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  memoryIndex: readonly MemorySummaryItem[];
  l2RemainingCount?: number;
  recentCheckpoints: readonly RawCheckpointRelay[];
  hasActiveRun: boolean;
  isHumanTurn: boolean;
}

export type RawSessionContextData = RawDispatcherContextData | RawWorkerContextData;

export interface CollectedSessionContextData {
  current: RawSessionContextData;
  peers: RawSessionContextData[];
}
