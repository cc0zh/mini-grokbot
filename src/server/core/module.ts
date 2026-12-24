import type { Hono } from "hono";
import type { MessageAttachmentRef } from "../../shared/core.js";
import type {
  CompactionStrategy,
  ContextContributor,
  EphemeralReminderProvider,
  TurnInputAugmenter,
  TurnLifecycleHook,
  TurnToolObserver,
} from "./context.js";
import type { DecisionContinuationHandler } from "./decisions.js";
import type { JobHandler } from "./jobs.js";
import type { AttachmentDataUrlLoader } from "./session.js";
import type {
  ApprovalEvaluator,
  DecisionResolver,
  DynamicToolProvider,
  KernelToolContext,
  KernelToolDefinition,
} from "./tools.js";

export type { AttachmentDataUrlLoader, DecisionContinuationHandler, DecisionResolver };

export interface AttachmentValidationParams {
  readonly workspacePath: string;
  readonly rawAttachments: readonly unknown[];
  readonly supportsVision: boolean;
  readonly modelName: string;
  readonly topicId?: string;
}

export type AttachmentUrlResolver = (params: {
  readonly topicId: string;
  readonly attachment: MessageAttachmentRef;
}) => string | undefined;

export type AttachmentValidationResult =
  | { readonly ok: true; readonly attachments: MessageAttachmentRef[] }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly error: string;
      readonly message?: string;
    };

export type AttachmentValidator = (
  params: AttachmentValidationParams,
) => AttachmentValidationResult;

/**
 * Standard self-registration contract for vertically closed business modules.
 * Business modules compose ONLY the minimal execution kernel (Thread, Run, Message,
 * Decision, Policy, Workspace) and never require kernel edits to register.
 */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous module tool contexts are composed by the root
export interface BusinessModule<TContext extends KernelToolContext = any> {
  readonly id: string;
  readonly defaultThreadId?: string;
  readonly protectedThreadIds?: readonly string[];
  initDb?(): void;
  start?(): void;
  createJobHandlers?(): Readonly<Record<string, JobHandler>>;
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
  validateAttachments?: AttachmentValidator;
  loadAttachmentDataUrl?: AttachmentDataUrlLoader;
  resolveAttachmentUrl?: AttachmentUrlResolver;
  createRoutes?(): Hono;
  getExtraState?(): Record<string, unknown>;
  close?(): Promise<void> | void;
}
export function collectJobHandlers(modules: readonly BusinessModule[]) {
  const handlers: Record<string, JobHandler> = Object.create(null);
  for (const mod of modules) {
    for (const [kind, handler] of Object.entries(mod.createJobHandlers?.() ?? {})) {
      if (!kind.startsWith(mod.id + ".") || Object.hasOwn(handlers, kind))
        throw Error("Invalid or duplicate command: " + kind);
      handlers[kind] = handler;
    }
  }
  return handlers;
}
