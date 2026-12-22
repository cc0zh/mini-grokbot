import type { Message, ModelOverride, RunPolicy, RunUsage } from "../../shared/protocol.js";
import type { KernelToolContext, ToolCallResult } from "./tools.js";

/**
 * Business-agnostic context contribution frozen into a thread's system prompt prefix.
 */
export interface SystemPromptFragment {
  readonly content: string;
  readonly fingerprint: string;
}

export interface ContextContributor {
  readonly id: string;
  readSystemFragment(ctx: { readonly workspacePath: string }): SystemPromptFragment;
  formatChangedNotice?(): string;
}

/**
 * Business-agnostic per-turn input augmenter (e.g. slash-command expansion).
 */
export interface TurnInputAugmenter {
  augment(ctx: {
    readonly threadId: string;
    readonly workspacePath: string;
    readonly inputText: string;
    readonly policy: RunPolicy;
  }): string[];
}

/**
 * Business-agnostic hook invoked around each tool execution in a run.
 */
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

/**
 * Decision returned by `TurnLifecycleHook.beforeTool` to allow, rewrite arguments,
 * or block a tool invocation, optionally injecting ephemeral tail reminders.
 */
export type BeforeToolHookDecision =
  | { action: "allow"; injectReminders?: string[] }
  | { action: "rewrite"; args: Record<string, unknown>; injectReminders?: string[] }
  | { action: "block"; reason: string; code?: string; injectReminders?: string[] };

/**
 * Business-agnostic intercepting lifecycle hook invoked around LLM steps,
 * tool executions, and turn completion.
 */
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

/**
 * Provider of transient per-step reminders appended to the tail of the prompt
 * without mutating the byte-frozen system prompt prefix.
 */
export interface EphemeralReminderProvider {
  readonly id: string;
  collectReminders(ctx: {
    threadId: string;
    runId: string;
    workspacePath: string;
    policy: RunPolicy;
    stepIndex: number;
  }): Promise<readonly string[]> | readonly string[];
}

/**
 * Snapshot passed to a `CompactionStrategy` to decide whether and how to compact
 * thread history.
 */
export interface CompactionContext {
  threadId: string;
  workspacePath: string;
  model: string;
  contextWindow: number;
  messages: readonly Message[];
  existingSummary: string | null;
  lastUsage: RunUsage | null;
  estimatedChars: number;
}

/**
 * Pluggable history compaction policy and prompt builder.
 */
export interface CompactionStrategy {
  shouldCompact(ctx: CompactionContext): boolean;
  buildPrompt?(ctx: CompactionContext & { messagesToCompact: readonly Message[] }): string;
  keepRecentMessages?: number;
  modelOverride?: ModelOverride;
}

/**
 * Allows the composition layer to attach extra domain context to `KernelToolContext`
 * without leaking business concepts into `src/server/core/`.
 */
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
