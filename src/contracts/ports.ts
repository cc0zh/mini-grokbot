import type { DeskAttachmentMeta, RasterImageMimeType } from "./attachment-schemas.js";
import type {
  AgentType,
  ApprovalDispatchPayload,
  CapabilityPackId,
  Message,
  RawLlmUsage,
  Schedule,
  SessionActivityEvent,
  SessionLoopTerminalStatus,
  ToolId,
  Topic,
  VerificationStatus,
  WorkerReceipt,
  WorkerSession,
  WorkerState,
} from "./domain.js";
import type { DeskBlockedToolAttempt } from "./http-types.js";
import type {
  MemoryCompactionCandidateInput,
  MemoryItem,
  MemorySummaryItem,
} from "./memory-schemas.js";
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
import type {
  ActivateSkillInput,
  ActivateSkillResult,
  DiscoveredSkillMeta,
  FrozenSkillCatalog,
  PublicSkillMeta,
} from "./skill-schemas.js";
import type { TurnTraceCollector } from "./trace-schemas.js";
import type { WorkflowBlueprint, WorkflowPresetId } from "./workflow-schemas.js";
import type {
  CowReadonlyMount,
  SnapshotSandboxMode,
  TaskLifecycleMode,
  TodoWriteInput,
  TodoWriteResult,
} from "./workspace-schemas.js";

export function escapePromptData(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeXmlAttr(value: string): string {
  return escapePromptData(value).replaceAll('"', "&quot;");
}

export function wrapUntrustedContent(source: string, content: string): string {
  return `<untrusted-content source="${escapeXmlAttr(source)}">${escapePromptData(content)}</untrusted-content>`;
}

export interface TopicWorkflowBranchBrief {
  readonly branchKey: string;
  readonly label: string;
  readonly snapshotId: string;
  readonly status: string;
  readonly changedFiles: readonly string[];
}

export interface TopicWorkflowSummaryItem {
  workflowRunId: string;
  title: string;
  presetId: string | null;
  status: string;
  stoppedByUser?: boolean | undefined;
  derivedFromSnapshotId?: string | null | undefined;
  derivedFromBranchKey?: string | null | undefined;
  branches?: readonly TopicWorkflowBranchBrief[] | undefined;
}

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

export type DeskQueuedUpdateKind =
  | "worker_done"
  | "worker_waiting_user"
  | "worker_ask"
  | "worker_stalled"
  | "worker_error"
  | "worker_interrupted"
  | "dispatch_canceled"
  | "workflow_waiting_human"
  | "workflow_completed"
  | "workflow_failed";

export interface DeskQueuedUpdate {
  kind: DeskQueuedUpdateKind;
  wakeSecretary: boolean;
  targetSessionId?: string | null;
  topicId: string;
  topicTitle: string;
  workerSessionId: string | null;
  workerName: string | null;
  workflowRunId?: string | null;
  summary: string;
  report?: string;
  blocker: string | null;
  reason?: string | null;
  needsUserInput?: string | null;
  decisionOptions?: readonly string[];
  recommendedIndex?: number | null;
  askId?: string | null;
  receiptIds?: readonly string[];
  retryBudget?: number;
  checkpointId?: string | null;
  originalTask?: string;
  changedFiles?: readonly string[];
  verification?: string | null;
  verificationStatus?: VerificationStatus;
  treeVerified?: boolean;
  verifiedTreeSha256?: string | null;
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
  | {
      accepted: true;
      workerSessionId: string;
      workerState: "running";
      dispatchedPrompt?: string;
    }
  | {
      accepted: false;
      code:
        | "topic_not_found"
        | "worker_not_found"
        | "cross_topic_denied"
        | "worker_human_busy"
        | "worker_running"
        | "coworker_cap_exceeded"
        | "coworker_dismissed"
        | "callback_target_locked"
        | "stale_epoch";
      reason?: string;
    }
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

export interface DispatchedWorkerRecord {
  topicId: string;
  workerSessionId?: string;
  attentionItemId?: string;
  brief?: string;
  prompt: string;
  dispatchedPrompt?: string;
}

export interface AttachmentCasRecord {
  readonly sha256: string;
  readonly mimeType: RasterImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}

export interface AttachmentCasPort {
  putVerifiedImage(input: {
    readonly bytes: Uint8Array;
    readonly mimeType: RasterImageMimeType;
    readonly width: number;
    readonly height: number;
  }): DeskAttachmentMeta;
  get(sha256: string): AttachmentCasRecord | null;
  has(sha256: string): boolean;
}

export interface VisionHydrationOptions {
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasPort | undefined;
}

export interface SkillRuntimePort {
  resolveControlPlaneCatalog(input: {
    workspaceRoots: readonly string[];
    budgetTokens?: number;
  }): FrozenSkillCatalog;
  resolveDataPlaneCatalog(input: {
    workspaceRoot: string | null;
    assignedSkills?: readonly string[];
    budgetTokens?: number;
  }): FrozenSkillCatalog;
  activateSkill(input: {
    catalog: FrozenSkillCatalog;
    name: string;
    resourcePath?: string;
    activatedGlobalSkillDirs: Set<string>;
  }): ActivateSkillResult;
  listSessionSkills?(input: {
    plane: "control" | "data";
    workspaceRoot: string | null;
  }): readonly PublicSkillMeta[];
}

export interface ControlPlaneToolHandlers {
  createTopic(input: { title: string; workspacePath?: string; autoDispatch?: boolean }): unknown;
  dispatchWorker(input: {
    topicId: string;
    brief?: string;
    prompt?: string;
    task: string;
    requiresApproval?: boolean;
    workerSessionId?: string;
    agentType?: AgentType;
    lifecycleMode?: TaskLifecycleMode;
    stage?: string;
    originSessionId?: string;
    originMessageId?: string;
    originText?: string;
    skills?: readonly string[];
    attachments?: readonly string[];
    extraPayload?: Partial<ApprovalDispatchPayload>;
  }): DispatchWorkerResult;
  stopWorker(input: { workerSessionId: string; dismiss?: boolean }): unknown;
  dismissCoworker?(input: { workerSessionId: string }): unknown;
  steerWorker?(input: {
    workerSessionId: string;
    instruction: string;
    attachments?: readonly string[];
  }): unknown;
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
    workflowPresetId?: WorkflowPresetId;
    workflowArgs?: Record<string, unknown>;
  }): unknown;
  listTopics(): TopicSummaryView[];
  memorySearch?(input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  }): unknown;
  dispatchWorkflow?(input: {
    topicId: string;
    baseSnapshotId?: string | undefined;
    presetId?: WorkflowPresetId | undefined;
    blueprint?: WorkflowBlueprint | undefined;
    title?: string | undefined;
    prompt?: string | undefined;
    verifyCommand?: string | undefined;
    branches?: string[] | undefined;
    maxBounces?: number | undefined;
    args?: Record<string, unknown> | undefined;
    skills?: readonly string[] | undefined;
  }): unknown;
  cancelWorkflow?(input: { workflowRunId: string }): unknown;
  resumeWorkflow?(input: { workflowRunId: string }): unknown;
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
  memoryRuleWrite?(input: { summary: string; detail?: string | undefined }): unknown;
  inspectReceipt?(input: InspectReceiptInput): unknown;
  activateSkill?(input: ActivateSkillInput): ActivateSkillResult;
  todoWrite?(input: TodoWriteInput): TodoWriteResult;
  ask?(input: WorkerAskInput): {
    accepted: boolean;
    route: "secretary_relay" | "human_attention";
    askId?: string;
    attentionItemId?: string;
    code?: string;
  };
  spawnSubagent?(input: SpawnSubagentInput): Promise<SpawnSubagentResult> | SpawnSubagentResult;
  listSnapshotFiles?(snapshotId: string): unknown;
  readSnapshotFile?(input: {
    readonly snapshotId: string;
    readonly path: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  }): unknown;
  onExecStart?(): void;
  onExecEnd?(): void;
  resolveTargetTopicId(toolName: string, args: unknown): string | undefined;
  checkFileWriteFreshness?(relPath: string): FileWriteFreshnessCheckResult;
  capturePreScriptReadState?(): unknown;
  reconcilePostScriptReadState?(preState: unknown): readonly string[];
}

export interface ProjectFileEditHunk {
  readonly oldText: string;
  readonly newText: string;
  readonly replaceAll?: boolean | undefined;
}

export interface EditProjectFileInput {
  readonly path: string;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly replaceAll?: boolean | undefined;
  readonly edits?: readonly ProjectFileEditHunk[] | undefined;
}

export interface WorkspaceToolHooks {
  listProjectFiles(topicId: string, workspacePath: string | null): unknown;
  readProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    options?: { offset?: number; limit?: number; supportsVision?: boolean },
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
    input: EditProjectFileInput,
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
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      executionRootDir?: string | null;
      readonlyMounts?: readonly CowReadonlyMount[];
      maxConcurrentExecs?: number;
      activatedGlobalSkillDirs?: readonly string[];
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

export type TurnToolBindingSpec =
  | {
      plane: "control";
      sessionKind: "secretary";
      actorTopicId: string | null;
      toolHandlers: ToolHandlerMap;
      handlers: ControlPlaneToolHandlers;
    }
  | {
      plane: "data";
      sessionKind?: "coworker" | "subagent";
      agentType?: AgentType;
      workflowRunId?: string | null;
      workflowNodeId?: string | null;
      writeScope?: readonly string[];
      topic: Topic;
      toolHandlers: ToolHandlerMap;
      executionRootDir?: string | null;
      readonlyMounts?: readonly CowReadonlyMount[];
      sandboxMode?: SnapshotSandboxMode;
      callerDepth?: number;
      allowedPacks?: readonly CapabilityPackId[] | null;
      activatedGlobalSkillDirs?: Set<string>;
      onExecStart?(): void;
      onExecEnd?(): void;
      resolveTargetTopicId?(toolName: string, args: unknown): string | undefined;
      checkFileWriteFreshness?(relPath: string): FileWriteFreshnessCheckResult;
      capturePreScriptReadState?(): unknown;
      reconcilePostScriptReadState?(preState: unknown): readonly string[];
      handlers: DataPlaneToolHandlers;
    };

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

export type ScheduleExternalDigests = Readonly<Record<string, string | null | undefined>>;

export interface ScheduleExternalProbeInput {
  readonly schedule: Schedule;
  readonly topic: Topic | null;
  readonly signal?: AbortSignal;
}

export interface ScheduleExternalProbePort {
  probe(
    input: ScheduleExternalProbeInput,
  ):
    | Promise<ScheduleExternalDigests | null | undefined>
    | ScheduleExternalDigests
    | null
    | undefined;
}
