import type {
  CoreSseEvent,
  ExecutionFailureCode,
  ExecutionOutcome,
  MessageAttachmentRef,
  ModelOverride,
  Run,
  RunPolicy,
  Thread,
} from "../../shared/core.js";
import type { DecisionCard } from "../../shared/decisions.js";
import type { ExecutionJob } from "../../shared/jobs.js";
import type { ThreadTools } from "./capabilities.js";

interface SpawnBase {
  readonly threadId: string;
  readonly inputText: string;
  readonly policy?: RunPolicy;
  readonly maxDepth?: number;
}

export interface SpawnScopedRequest extends SpawnBase {
  readonly mode: "scoped";
  readonly workspacePath?: string;
  readonly takeCheckpoint?: boolean;
  readonly signal?: AbortSignal;
  readonly traceId?: string;
  readonly parentRunId?: string;
  readonly parentSpanId?: string;
}

export interface SpawnDurableRequest extends SpawnBase {
  readonly mode: "durable";
  readonly idempotencyKey: string;
  readonly metadata?: Record<string, unknown>;
}

export interface SpawnScopedResult {
  readonly jobId: string;
  readonly executionId: string;
  readonly runId: string | null;
  readonly status: string;
  readonly decisionId: string | null;
  readonly replyText: string | null;
  readonly effectivePolicy: RunPolicy;
  readonly changedFiles: string[];
  readonly failureCode?: ExecutionFailureCode | null;
  readonly error?: string;
}

export interface SpawnDurableResult {
  readonly jobId: string | null;
  readonly deduplicated: boolean;
  readonly effectivePolicy: RunPolicy;
}

export interface SpawnTurnNursery {
  register(controller: AbortController): () => void;
  track<T>(promise: Promise<T>): Promise<T>;
  abortAll(reason?: string): void;
  settleAll(): Promise<void>;
}

export interface SpawnTurnCapability {
  readonly badge: string;
  (req: SpawnScopedRequest): Promise<SpawnScopedResult>;
  (req: SpawnDurableRequest): SpawnDurableResult;
  (req: SpawnScopedRequest | SpawnDurableRequest): Promise<SpawnScopedResult> | SpawnDurableResult;
  inspect(id: string): ExecutionJob | null;
  cancel(id: string): ExecutionJob | null;
  wait(id: string): Promise<void>;
  subscribe(listener: (job: ExecutionJob) => void): () => void;
}

export interface CoreRuntimeTracker<TExtraEvent extends { readonly type: string } = never> {
  readonly listeners: Set<(event: CoreSseEvent | TExtraEvent) => void>;
  readonly emit: (event: CoreSseEvent | TExtraEvent) => void;
  readonly registerThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly unregisterThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly abortThreadRuns: (threadId: string, reason: string) => number;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
  readonly abortAll: (reason?: string) => void;
  readonly drain: () => Promise<void>;
}

export interface KernelToolContext {
  readonly delegationDepth?: number;
  readonly db: ThreadTools;
  readonly threadId: string;
  readonly runId: string;
  readonly workspacePath: string;
  readonly policy: RunPolicy;
  readonly signal: AbortSignal;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly bypassApproval?: boolean;
  readonly spawnTurn?: SpawnTurnCapability;
  readonly onFileChanged?: (relPath: string) => void;
  readonly onDecisionRequested?: (card: DecisionCard) => void;
  readonly onThreadUpdated?: (thread: Thread) => void;
  readonly onBlockedAttempt?: (toolName: string, code: string) => void;
}

export interface ToolCallResult {
  readonly content: string;
  readonly isError: boolean;
  readonly blockedCode?: string;
  readonly decisionCard?: DecisionCard;
}

export interface TurnToolObserver {
  beforeTool?(ctx: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly workspacePath: string;
    readonly runId: string;
  }): Promise<unknown> | unknown;
  afterTool?(ctx: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly result: ToolCallResult;
    readonly workspacePath: string;
    readonly runId: string;
    readonly beforeToken: unknown;
  }): Promise<void> | void;
}

export type BeforeToolHookDecision =
  | { action: "allow"; injectReminders?: string[] }
  | { action: "rewrite"; args: Record<string, unknown>; injectReminders?: string[] }
  | { action: "block"; reason: string; code?: string; injectReminders?: string[] };

export interface TurnLifecycleHook {
  beforeLlmStep?(ctx: {
    threadId: string;
    runId: string;
    workspacePath: string;
    policy: RunPolicy;
    stepIndex: number;
    model: string;
  }):
    | Promise<{ injectReminders?: string[]; abortReason?: string } | undefined>
    | Promise<void>
    | { injectReminders?: string[]; abortReason?: string }
    | void;
  beforeTool?(ctx: {
    threadId: string;
    runId: string;
    toolName: string;
    args: Record<string, unknown>;
    workspacePath: string;
    policy: RunPolicy;
  }): Promise<BeforeToolHookDecision | undefined> | Promise<void> | BeforeToolHookDecision | void;
  afterTool?(ctx: {
    threadId: string;
    runId: string;
    toolName: string;
    args: Record<string, unknown>;
    result: ToolCallResult;
    workspacePath: string;
    policy: RunPolicy;
  }):
    | Promise<{ result?: ToolCallResult; injectReminders?: string[] } | undefined>
    | Promise<void>
    | { result?: ToolCallResult; injectReminders?: string[] }
    | void;
  afterTurn?(ctx: {
    threadId: string;
    runId: string;
    workspacePath: string;
    policy: RunPolicy;
    stopReason: string;
    llmTurnCount: number;
    toolCallCount: number;
  }): Promise<void> | void;
}

export type ToolContextEnhancer<TContext extends KernelToolContext = KernelToolContext> = (
  base: KernelToolContext,
  meta: {
    readonly threadId: string;
    readonly runId: string;
    readonly workspacePath: string;
    readonly policy: RunPolicy;
    readonly delegationDepth: number;
    readonly signal: AbortSignal;
    readonly traceId?: string;
    readonly spanId?: string;
  },
) => TContext;

export interface CoreRunTurnRequest {
  readonly threadId: string;
  readonly workspacePath: string;
  readonly inputText: string;
  readonly attachments?: MessageAttachmentRef[];
  readonly runId?: string;
  readonly policy?: RunPolicy;
  readonly modelOverride?: ModelOverride;
  readonly signal?: AbortSignal;
  readonly takeCheckpoint?: boolean;
  readonly delegationDepth?: number;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly observers?: readonly TurnToolObserver[];
  readonly lifecycleHooks?: readonly TurnLifecycleHook[];
  readonly enhanceToolContext?: ToolContextEnhancer<KernelToolContext>;
  readonly mintSpawnTurn?: (opts: {
    readonly callerPolicy: RunPolicy;
    readonly parentRunId: string;
    readonly parentSpanId: string;
    readonly traceId: string;
    readonly parentDepth: number;
    readonly parentSignal: AbortSignal;
    readonly nursery: SpawnTurnNursery;
  }) => SpawnTurnCapability;
}

export interface CoreRunTurnResult {
  readonly run: Run;
  readonly outcome: ExecutionOutcome;
  readonly replyText: string | null;
  readonly failureCode: ExecutionFailureCode | null;
  readonly stopReason: "stop" | "aborted" | "error";
  readonly livenessReason: string | null;
  readonly systemPromptHash: string;
  readonly changedFiles: string[];
  readonly blockedToolAttempts: Array<{ toolName: string; code: string }>;
  readonly llmTurnCount: number;
  readonly toolCallCount: number;
  readonly decisionCard: DecisionCard | null;
  readonly traceId?: string;
}
