import type { Hono } from "hono";
import type { KernelDb } from "../db.js";
import type {
  CompactionStrategy,
  ContextContributor,
  EphemeralReminderProvider,
  TurnInputAugmenter,
  TurnLifecycleHook,
  TurnToolObserver,
} from "./context.js";
import type { DecisionContinuationHandler } from "./decisions.js";
import type {
  ApprovalEvaluator,
  DecisionResolver,
  DynamicToolProvider,
  KernelToolContext,
  KernelToolDefinition,
} from "./tools.js";

export type { DecisionContinuationHandler, DecisionResolver };

/**
 * Standard self-registration contract for vertically closed business modules.
 * Business modules compose ONLY the minimal execution kernel (Thread, Run, Message,
 * Decision, Policy, Workspace) and never require kernel edits to register.
 */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous module tool contexts are composed by the root
export interface BusinessModule<TContext extends KernelToolContext = any> {
  readonly id: string;
  readonly protectedThreadIds?: readonly string[];
  initDb?(db: KernelDb): void;
  start?(): void;
  createTools?(): readonly KernelToolDefinition<TContext>[];
  createToolProviders?(): readonly DynamicToolProvider<TContext>[];
  createDecisionResolvers?(): readonly DecisionResolver[];
  createDecisionContinuationHandlers?(): readonly DecisionContinuationHandler[];
  createContextContributors?(): readonly ContextContributor[];
  createInputAugmenters?(): readonly TurnInputAugmenter[];
  createToolObservers?(): readonly TurnToolObserver[];
  createLifecycleHooks?(): readonly TurnLifecycleHook[];
  createApprovalEvaluators?(): readonly ApprovalEvaluator<TContext>[];
  createReminderProviders?(): readonly EphemeralReminderProvider[];
  createCompactionStrategy?(): CompactionStrategy | null;
  createRoutes?(): Hono;
  getExtraState?(): Record<string, unknown>;
  close?(): Promise<void> | void;
}
