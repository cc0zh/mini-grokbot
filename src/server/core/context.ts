import type { Message, ModelOverride, RunPolicy, RunUsage } from "../../shared/protocol.js";
import type { KernelToolContext, ToolCallResult } from "./tools.js";

export interface SystemPromptFragment {
  readonly content: string;
  readonly fingerprint: string;
}

export interface ContextContributor {
  readonly id: string;
  readSystemFragment(ctx: { readonly workspacePath: string }): SystemPromptFragment;
  formatChangedNotice?(): string;
}

export interface TurnInputAugmenter {
  augment(ctx: {
    readonly threadId: string;
    readonly workspacePath: string;
    readonly inputText: string;
    readonly policy: RunPolicy;
  }): string[];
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

export interface CompactionStrategy {
  shouldCompact(ctx: CompactionContext): boolean;
  buildPrompt?(ctx: CompactionContext & { messagesToCompact: readonly Message[] }): string;
  keepRecentMessages?: number;
  modelOverride?: ModelOverride;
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
