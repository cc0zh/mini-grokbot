import type { Api, ProviderId } from "@earendil-works/pi-ai";
import type { z } from "zod";
import type {
  AgentType,
  CapabilityPackId,
  SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import type {
  approvalDispatchPayloadSchema,
  needDecisionPayloadSchema,
  readyForReviewPayloadSchema,
  stalledOrErrorPayloadSchema,
} from "../../shared/attention-protocol.js";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import type { ScheduleKind } from "../../shared/schedule-protocol.js";
import type {
  DeskBlockedToolAttempt,
  Message,
  RawLlmUsage,
  TaskLifecycleMode,
  TaskTodo,
  Topic,
  VerificationStatus,
  WorkerReceipt,
  WorkerSession,
  WorkerState,
} from "../../shared/session-protocol.js";
import type { WorkflowBlueprint, WorkflowPresetId } from "../../shared/workflow-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate, MemorySummaryItem } from "../infra/prompt-xml.js";
import type { TurnTraceCollector } from "../infra/trace-store.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";
import type { MemoryCompactionCandidateInput } from "../memory/memory-types.js";
import type { ActivateSkillInput, DiscoveredSkillMeta } from "./session-skills.js";

export const SESSION_ENV_KEYS = [
  "DESK_MAX_LLM_TURNS",
  "DESK_MAX_TOOL_CALLS",
  "DESK_MAX_AUTO_RETRIES",
  "DESK_VERIFICATION_RETRY_BUDGET",
  "DESK_GLOBAL_WORKFLOWS_DIR",
  "DESK_SANDBOX_ROOT",
  "DESK_MAX_CONCURRENT_WORKFLOW_TURNS",
  "DESK_MEMORY_COMPACTION_TURNS",
  "DESK_COMPACTION_TRANSIENT_BACKOFF_MS",
  "DESK_DISABLE_MEMORY_COMPACTION",
  "OPENAI_MODEL",
  "OPENAI_SUPPORTS_VISION",
  "OPENAI_CONTEXT_WINDOW",
  "SESSION_ROLL_TOKENS",
] as const;

export type SessionEnvironment = Partial<
  Record<(typeof SESSION_ENV_KEYS)[number], string | undefined>
>;

export interface TurnToolBindingTurnMeta {
  readonly threadId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly turnFence: EpochFenceToken;
  readonly inputText: string;
  readonly inputMessageId: string | null;
}

declare const OPAQUE_ROLE_BRAND: unique symbol;

export interface OpaqueRoleKind {
  readonly [OPAQUE_ROLE_BRAND]: unknown;
}

export interface PromptVisionLookup {
  readonly supportsVision: boolean;
  readonly attachmentCas?:
    | { get(sha256: string): { readonly mimeType: string; readonly bytes: Uint8Array } | null }
    | null
    | undefined;
}

export type HistoryModelMeta = { api: Api; provider: ProviderId; id: string };

export interface TodoWriteInput {
  todos: Array<{
    id?: string | undefined;
    text: string;
    status: "pending" | "in_progress" | "done" | "completed";
  }>;
}

export interface TodoWriteResult {
  readonly ok: boolean;
  readonly todos: readonly TaskTodo[];
  readonly summary: string;
  readonly code?: string | undefined;
  readonly error?: string | undefined;
}

export type SessionLoopTerminalStatus = "completed" | "truncated" | "aborted" | "error";

export type SessionActivityKind =
  | "turn_start"
  | "turn_end"
  | "tool_execution_start"
  | "tool_execution_update"
  | "tool_execution_end"
  | "text_start"
  | "text_delta"
  | "thinking_start"
  | "thinking_delta"
  | "toolcall_start"
  | "toolcall_delta"
  | "stream_keepalive";
export type SessionProgressCause = "model" | "text" | "tool";
export type SessionActivityType = SessionActivityKind;

export interface SessionActivityEvent {
  kind: SessionActivityKind;
  cause: SessionProgressCause;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  targetKey?: string;
  observationHash?: string;
  at: number;
}

export interface DeskToolActivityEvent {
  phase: "started" | "finished";
  toolName: string;
  phrase: string;
  detail: string | null;
  isError?: boolean;
  durationMs?: number;
}

type TopicWorkflowSummaryItem = {
  workflowRunId: string;
  title: string;
  presetId: string | null;
  status: string;
  stoppedByUser?: boolean | undefined;
  derivedFromSnapshotId?: string | null | undefined;
  derivedFromBranchKey?: string | null | undefined;
  branches?:
    | readonly {
        readonly branchKey: string;
        readonly label: string;
        readonly snapshotId: string;
        readonly status: string;
        readonly changedFiles: readonly string[];
      }[]
    | undefined;
};

type RawCheckpointRelay = {
  id: string;
  stage: string | null;
  kind: string;
  intentSummary: string;
  decisionNotes: string;
  files: string[];
  createdAt: string;
};

export type ApprovalDispatchPayload = z.infer<typeof approvalDispatchPayloadSchema>;
export type NeedDecisionPayload = z.infer<typeof needDecisionPayloadSchema>;
export type ReadyForReviewPayload = z.infer<typeof readyForReviewPayloadSchema>;
export type StalledOrErrorPayload = z.infer<typeof stalledOrErrorPayloadSchema>;

export interface AttentionPayloadMap {
  APPROVAL_DISPATCH: ApprovalDispatchPayload;
  NEED_DECISION: NeedDecisionPayload;
  READY_FOR_REVIEW: ReadyForReviewPayload;
  STALLED_OR_ERROR: StalledOrErrorPayload;
}

export interface DeskUpdateTaskMetaBody {
  stage?: string | null | undefined;
  bounce?: boolean | undefined;
  note?: string | undefined;
  todos?: TaskTodo[] | undefined;
  lifecycleMode?: TaskLifecycleMode | undefined;
}

export interface ToolReceiptReplayRow {
  readonly receiptId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly seq: number;
  readonly toolName: string;
  readonly argsSummary: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly byteLen: number;
  readonly lineCount: number;
  readonly outputBlobId: string;
  readonly targetPath: string;
  readonly fileSha256: string;
  readonly isReadTool: boolean;
  readonly createdAt: string;
  readonly inputMessageId?: string | null | undefined;
  readonly llmTurnIndex?: number | undefined;
  readonly toolCallId: string;
  readonly argsJson: string;
  readonly replayText: string;
  readonly folded: boolean;
}

export interface ToolExecutionCapture {
  readonly seq: number;
  readonly llmTurnIndex?: number | undefined;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly rawOutput: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly postExecTreeSha256?: string;
}

export interface StaleReadNotice {
  readonly receiptId: string;
  readonly path: string;
  readonly reason: "modified" | "deleted";
}

export interface InheritedFileReadBaseline {
  readonly path: string;
  readonly sha256: string;
  readonly receiptId: string;
  readonly sourceThreadId: string;
  readonly updatedAt: string;
}

export interface InheritedReadSlice {
  readonly receiptId: string;
  readonly path: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export type FileWriteFreshnessCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "stale_file_write_blocked";
      readonly path: string;
      readonly reason: "modified" | "deleted";
      readonly receiptId: string;
      readonly message: string;
    };

export interface DispatchedWorkerRecord {
  topicId: string;
  workerSessionId?: string;
  attentionItemId?: string;
  brief?: string;
  prompt: string;
  dispatchedPrompt?: string;
}

export interface ObservedFileMutation {
  readonly path: string;
  readonly seq: number;
}

export interface ObservedScriptRun {
  readonly command: string;
  readonly args?: readonly string[];
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly blockedCode?: string;
  readonly seq?: number;
  readonly postExecTreeSha256?: string;
}

export interface EmpiricalTurnEvidence {
  readonly dispatchedWorkers: readonly DispatchedWorkerRecord[];
  readonly changedFiles: readonly string[];
  readonly fileMutations?: readonly ObservedFileMutation[];
  readonly verificationNotes: readonly string[];
  readonly scriptRuns?: readonly ObservedScriptRun[];
  readonly currentTreeSha256?: string | null;
  readonly askRequest: {
    readonly question: string;
    readonly options: readonly string[];
    readonly receiptIds: readonly string[];
    readonly mustAskHuman: boolean;
    readonly recommendedIndex?: number | null;
    readonly askId?: string;
    readonly route?: "secretary_relay" | "human_attention";
  } | null;
}

export interface InspectReceiptInput {
  readonly receiptId: string;
  readonly offsetLine?: number;
  readonly limitLines?: number;
  readonly tailLines?: number;
  readonly grep?: string;
}

export interface WorkerAskInput {
  readonly question: string;
  readonly options?: readonly string[];
  readonly recommendedIndex?: number;
  readonly receiptIds?: readonly string[];
  readonly mustAskHuman?: boolean;
}

export interface ReplyWorkerAskInput {
  readonly workerSessionId: string;
  readonly askId?: string;
  readonly action: "answer" | "escalate_to_human";
  readonly answer?: string;
  readonly escalationNote?: string;
  readonly recommendedIndex?: number;
}

type SubagentMode = "scout" | "subworker";
export type AwaitedSubagentStatus = "completed" | "failed" | "cancelled";

export interface SpawnSubagentInput {
  readonly mode?: SubagentMode;
  readonly agentType?: AgentType;
  readonly brief: string;
  readonly prompt: string;
  readonly packs?: readonly CapabilityPackId[];
  readonly verifyCommand?: string;
  readonly writeScope?: readonly string[];
  readonly wait?: boolean;
}

export type SpawnSubagentResult =
  | {
      readonly accepted: true;
      readonly mode: SubagentMode;
      readonly agentType: Exclude<AgentType, "general">;
      readonly subagentSessionId: string;
      readonly snapshotId: string | null;
      readonly allowedPacks: readonly CapabilityPackId[];
      readonly waited?: boolean;
      readonly status?: AwaitedSubagentStatus;
      readonly report?: string;
      readonly verifiedFiles?: readonly string[];
    }
  | {
      readonly accepted: false;
      readonly code:
        | "unavailable"
        | "depth_limit_exceeded"
        | "capability_pack_escalation"
        | "invalid_command"
        | "desk_meta_forbidden"
        | "invalid_path"
        | "fanout_limit_reached"
        | "parent_not_found"
        | "snapshot_fork_failed"
        | "workflow_subagent_forbidden"
        | "agent_type_forbidden"
        | "readonly_sandbox_violation";
      readonly reason?: string;
    };

type DispatchWorkerFailureCode =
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

type NormalizedMemorySearchInput = {
  readonly query: string;
  readonly scope?: "all" | "global" | "topic";
  readonly topicId?: string;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
};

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

type DeskSituationTopic = {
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
};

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
