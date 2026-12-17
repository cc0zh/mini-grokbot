import type {
  AgentType,
  CapabilityPackId,
  SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import type { ScheduleKind } from "../../shared/schedule-protocol.js";
import type {
  DeskBlockedToolAttempt,
  Message,
  RawLlmUsage,
  TaskLifecycleMode,
  Topic,
  VerificationStatus,
  WorkerReceipt,
  WorkerSession,
  WorkerState,
} from "../../shared/session-protocol.js";
import type { WorkflowBlueprint, WorkflowPresetId } from "../../shared/workflow-protocol.js";
import type { DeskQueuedUpdate, MemorySummaryItem } from "../infra/prompt-xml.js";
import type { TurnTraceCollector } from "../infra/trace-store.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";
import type { MemoryCompactionCandidateInput } from "../memory/memory-types.js";
import type {
  EmpiricalTurnEvidence,
  FileWriteFreshnessCheckResult,
  InspectReceiptInput,
  ReplyWorkerAskInput,
  SpawnSubagentInput,
  StaleReadNotice,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
  WorkerAskInput,
} from "./receipt-schemas.js";
import type {
  ApprovalDispatchPayload,
  DeskToolActivityEvent,
  RawCheckpointRelay,
  SessionActivityEvent,
  SessionLoopTerminalStatus,
  TopicWorkflowSummaryItem,
} from "./session-types.js";
import type { ActivateSkillInput, DiscoveredSkillMeta } from "./skill-policy.js";
import type { TodoWriteInput } from "./todo-policy.js";

export type DispatchWorkerFailureCode =
  | "topic_not_found"
  | "worker_not_found"
  | "cross_topic_denied"
  | "worker_human_busy"
  | "worker_running"
  | "coworker_cap_exceeded"
  | "coworker_dismissed"
  | "callback_target_locked"
  | "stale_epoch";

export type DispatchWorkerResult =
  | { accepted: true; workerSessionId: string; workerState: "running"; dispatchedPrompt?: string }
  | { accepted: false; code: DispatchWorkerFailureCode; reason?: string }
  | { accepted: false; code: "approval_required"; attentionItemId: string };

export interface TopicSummaryView {
  id: string;
  title: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch: boolean;
  activeCoworkerCount?: number;
  maxActiveCoworkers?: number;
  workers: Array<{
    id: string;
    name: string;
    agentType?: AgentType;
    workerState: WorkerState;
    lastReceipt: WorkerReceipt | null;
  }>;
  workflows?: TopicWorkflowSummaryItem[];
}

export interface NormalizedDispatchWorkerInput {
  readonly topicId: string;
  readonly brief?: string | undefined;
  readonly prompt?: string | undefined;
  readonly task: string;
  readonly requiresApproval?: boolean | undefined;
  readonly workerSessionId?: string | undefined;
  readonly agentType?: AgentType | undefined;
  readonly lifecycleMode?: TaskLifecycleMode | undefined;
  readonly stage?: string | undefined;
  readonly originSessionId?: string | undefined;
  readonly originMessageId?: string | undefined;
  readonly originText?: string | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly attachments?: readonly string[] | undefined;
  readonly extraPayload?: Partial<ApprovalDispatchPayload> | undefined;
}

export interface NormalizedMemorySearchInput {
  readonly query: string;
  readonly scope?: "all" | "global" | "topic";
  readonly topicId?: string;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}

export interface ToolHandlerInputMap {
  readonly create_topic: {
    title: string;
    workspacePath?: string | undefined;
    autoDispatch?: boolean | undefined;
  };
  readonly dispatch_worker: NormalizedDispatchWorkerInput;
  readonly dispatch_workflow: {
    topicId?: string | undefined;
    baseSnapshotId?: string | undefined;
    presetId?: WorkflowPresetId | undefined;
    blueprint?: WorkflowBlueprint | undefined;
    title?: string | undefined;
    prompt?: string | undefined;
    verifyCommand?: string | undefined;
    branches?: string[] | undefined;
    maxBounces?: number | undefined;
    args?: Record<string, unknown> | undefined;
    skills?: string[] | undefined;
  };
  readonly cancel_workflow: { workflowRunId: string };
  readonly resume_workflow: { workflowRunId: string };
  readonly steer_worker: {
    workerSessionId: string;
    instruction: string;
    attachments?: string[] | undefined;
  };
  readonly stop_worker: { workerSessionId: string };
  readonly dismiss_coworker: { workerSessionId: string };
  readonly get_worker_receipt: { workerSessionId: string };
  readonly manage_schedule: {
    action: "create" | "pause" | "resume" | "delete" | "list";
    topicId?: string | undefined;
    scheduleId?: string | undefined;
    kind?: ScheduleKind | undefined;
    cronExpr?: string | undefined;
    runAt?: string | undefined;
    taskPrompt?: string | undefined;
    workflowPresetId?: WorkflowPresetId | undefined;
    workflowArgs?: Record<string, unknown> | undefined;
  };
  readonly list_topics: Record<string, never>;
  readonly memory_search: NormalizedMemorySearchInput;
  readonly memory_read: { id: string };
  readonly memory_rule_write: { summary: string; detail?: string | undefined };
  readonly web_search: { query: string };
  readonly web_fetch: { url: string };
  readonly inspect_receipt: InspectReceiptInput;
  readonly ask: WorkerAskInput;
  readonly spawn_subagent: SpawnSubagentInput;
  readonly session_stats: { threadId: string };
  readonly session_activity: { threadId: string; limit?: number | undefined };
  readonly session_read: {
    threadId: string;
    limit?: number | undefined;
    messageId?: string | undefined;
    offset?: number | undefined;
  };
  readonly reply_worker_ask: ReplyWorkerAskInput;
  readonly activate_skill: ActivateSkillInput;
  readonly todo_write: TodoWriteInput;
}

export type TypedToolHandlerMap = {
  readonly [K in keyof ToolHandlerInputMap]?: (
    input: ToolHandlerInputMap[K],
  ) => Promise<unknown> | unknown;
};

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
  historyStats: { historyTotal: number; historyIncluded: number; historyOmitted: number };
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
