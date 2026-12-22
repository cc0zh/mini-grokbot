import type { RunPolicy } from "../../shared/protocol.js";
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
  },
) => TContext;
