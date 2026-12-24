import type { Message, ModelOverride, RunPolicy, RunUsage } from "../../shared/protocol.js";
import type {
  BeforeToolHookDecision,
  ToolContextEnhancer,
  TurnLifecycleHook,
  TurnToolObserver,
} from "./types.js";

export type { BeforeToolHookDecision, ToolContextEnhancer, TurnLifecycleHook, TurnToolObserver };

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
