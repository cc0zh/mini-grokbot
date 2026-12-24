import type { RunPolicy } from "../shared/protocol.js";
import { loadAttachmentDataUrl } from "./attachments/module.js";
import type {
  CompactionStrategy,
  EphemeralReminderProvider,
  TurnLifecycleHook,
} from "./core/context.js";
import type { ExecuteApprovedToolParams } from "./core/decisions.js";
import type { BusinessModule, DecisionResolver } from "./core/module.js";
import {
  type AttachmentDataUrlLoader,
  type CoreRunTurnRequest,
  type CoreRunTurnResult,
  type CoreSessionConfig,
  CoreSessionEngine,
  findSafeCompactionCutoff,
  type SideQueryRequest,
  type SideQueryResult,
} from "./core/session.js";
import {
  type ApprovalEvaluator,
  createToolRegistry,
  type DecisionResolveContext,
  type DecisionResolveOutcome,
  type DynamicToolProvider,
  type ToolCallResult,
  type ToolRegistry,
} from "./core/tools.js";
import type { WebFetchDnsLookup, WebFetchFn } from "./infra/web-fetch-guard.js";
import type { ToolDefinition, ToolExecutionContext, WebSearchImpl } from "./tools/types.js";
import { corePrimitiveTools, defaultToolRegistry } from "./tools.js";

export { findSafeCompactionCutoff, type SideQueryRequest, type SideQueryResult };

export interface SessionConfig
  extends Omit<
    CoreSessionConfig<ToolExecutionContext>,
    | "toolRegistry"
    | "contextContributors"
    | "inputAugmenters"
    | "toolObservers"
    | "enhanceToolContext"
    | "loadAttachmentDataUrl"
  > {
  readonly modules?: readonly BusinessModule<ToolExecutionContext>[];
  readonly loadAttachmentDataUrl?: AttachmentDataUrlLoader;
  readonly webSearch?: WebSearchImpl;
  readonly webFetchImpl?: WebFetchFn;
  readonly webLookupImpl?: WebFetchDnsLookup;
}

export type RunTurnRequest = Omit<CoreRunTurnRequest, "observers" | "enhanceToolContext">;

export type RunTurnResult = CoreRunTurnResult;

/**
 * Default composed SessionEngine assembling the business-agnostic `CoreSessionEngine`
 * from core primitive tools + registered `BusinessModule`s (or legacy defaults when
 * `modules` is omitted), plus attachment data-URL injection.
 */
export class SessionEngine {
  private readonly core: CoreSessionEngine<ToolExecutionContext>;
  readonly toolRegistry: ToolRegistry<ToolExecutionContext>;
  readonly decisionResolvers: readonly DecisionResolver[];

  constructor(private readonly cfg: SessionConfig) {
    const modules = cfg.modules;
    if (modules) {
      const moduleTools: ToolDefinition[] = [];
      const toolProviders: DynamicToolProvider<ToolExecutionContext>[] = [];
      const approvalEvaluators: ApprovalEvaluator<ToolExecutionContext>[] = [];
      const resolvers: DecisionResolver[] = [];
      const contextContributors = [];
      const inputAugmenters = [];
      const toolObservers = [];
      const lifecycleHooks: TurnLifecycleHook[] = [];
      const reminderProviders: EphemeralReminderProvider[] = [];
      let compactionStrategy: CompactionStrategy | undefined;
      let attachmentDataUrlLoader: AttachmentDataUrlLoader | undefined;

      for (const mod of modules) {
        if (mod.createTools) moduleTools.push(...mod.createTools());
        if (mod.createToolProviders) toolProviders.push(...mod.createToolProviders());
        if (mod.createApprovalEvaluators) {
          approvalEvaluators.push(...mod.createApprovalEvaluators());
        }
        if (mod.createDecisionResolvers) resolvers.push(...mod.createDecisionResolvers());
        if (mod.createContextContributors) {
          contextContributors.push(...mod.createContextContributors());
        }
        if (mod.createInputAugmenters) inputAugmenters.push(...mod.createInputAugmenters());
        if (mod.createToolObservers) toolObservers.push(...mod.createToolObservers());
        if (mod.createLifecycleHooks) lifecycleHooks.push(...mod.createLifecycleHooks());
        if (mod.createReminderProviders) reminderProviders.push(...mod.createReminderProviders());
        if (!compactionStrategy && mod.createCompactionStrategy) {
          const candidate = mod.createCompactionStrategy();
          if (candidate) compactionStrategy = candidate;
        }
        if (!attachmentDataUrlLoader && mod.loadAttachmentDataUrl) {
          attachmentDataUrlLoader = mod.loadAttachmentDataUrl;
        }
      }

      if (cfg.lifecycleHooks) lifecycleHooks.push(...cfg.lifecycleHooks);
      if (cfg.reminderProviders) reminderProviders.push(...cfg.reminderProviders);
      const effectiveCompactionStrategy = cfg.compactionStrategy ?? compactionStrategy;
      const effectiveLoadAttachmentDataUrl = cfg.loadAttachmentDataUrl ?? attachmentDataUrlLoader;

      this.decisionResolvers = resolvers;
      this.toolRegistry = createToolRegistry<ToolExecutionContext>(
        [...corePrimitiveTools, ...moduleTools],
        resolvers,
        { toolProviders, approvalEvaluators },
      );
      this.core = new CoreSessionEngine<ToolExecutionContext>({
        ...cfg,
        toolRegistry: this.toolRegistry,
        contextContributors,
        inputAugmenters,
        toolObservers,
        lifecycleHooks,
        reminderProviders,
        ...(effectiveCompactionStrategy ? { compactionStrategy: effectiveCompactionStrategy } : {}),
        ...(effectiveLoadAttachmentDataUrl
          ? { loadAttachmentDataUrl: effectiveLoadAttachmentDataUrl }
          : {}),
        enhanceToolContext: (base, meta) => this.buildToolContext(base, meta),
      });
    } else {
      this.decisionResolvers = [];
      this.toolRegistry = defaultToolRegistry;
      this.core = new CoreSessionEngine<ToolExecutionContext>({
        ...cfg,
        toolRegistry: this.toolRegistry,
        loadAttachmentDataUrl: cfg.loadAttachmentDataUrl ?? loadAttachmentDataUrl,
        enhanceToolContext: (base, meta) => this.buildToolContext(base, meta),
      });
    }
  }

  private buildToolContext(
    base: ToolExecutionContext,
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
  ): ToolExecutionContext {
    const { cfg } = this;
    return {
      ...base,
      delegationDepth: meta.delegationDepth,
      ...(cfg.webSearch ? { webSearch: cfg.webSearch } : {}),
      ...(cfg.webFetchImpl ? { webFetchImpl: cfg.webFetchImpl } : {}),
      ...(cfg.webLookupImpl ? { webLookupImpl: cfg.webLookupImpl } : {}),
    };
  }

  runWithThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    return this.core.runWithThreadLock(threadId, fn);
  }

  resetThreadPrefix(threadId: string): void {
    this.core.resetThreadPrefix(threadId);
  }

  injectMessage(threadId: string, text: string): boolean {
    return this.core.injectMessage(threadId, text);
  }

  hasActiveRun(threadId: string): boolean {
    return this.core.hasActiveRun(threadId);
  }

  executeApprovedTool(params: ExecuteApprovedToolParams): Promise<ToolCallResult> {
    return this.core.executeApprovedTool(params);
  }

  resolveDecision(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome> {
    return this.toolRegistry.resolveDecision(ctx);
  }

  invokeLlmSideQuery(req: SideQueryRequest): Promise<SideQueryResult> {
    return this.core.invokeLlmSideQuery(req);
  }

  runTurn(req: RunTurnRequest): Promise<RunTurnResult> {
    return this.core.runTurn(req);
  }
}
