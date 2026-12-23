import { randomUUID } from "node:crypto";
import type {
  DecisionCard,
  DecisionRecord,
  Run,
  RunPolicy,
  Thread,
} from "../../shared/protocol.js";
import type { ThreadTools } from "./capabilities.js";
import {
  type ApprovalEvaluator,
  type ApprovalVerdict,
  evaluateToolPolicyGate,
  filterToolDeclarationsForPolicy,
  type PolicyGateHook,
  type PolicyToolDeclaration,
  toolRequiresApproval,
  type WritePathExtractor,
} from "./policy.js";

export type { ApprovalEvaluator, ApprovalVerdict };

export interface ToolDeclaration extends PolicyToolDeclaration {
  readonly description: string;
  readonly parameters: Record<string, unknown>;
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

export interface DecisionResolveContext {
  readonly run: Run | null;
  readonly decisionRecord?: DecisionRecord | null;
  readonly decision: DecisionCard;
  readonly optionId?: string;
  readonly text?: string;
  readonly answeredBy?: string;
  readonly now: number;
  readonly deferApproval?: boolean;
  readonly executeApprovedTool?: (params: {
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<ToolCallResult>;
}

export interface RunBoundDecisionResolveContext extends DecisionResolveContext {
  readonly run: Run;
}

export interface DecisionResolver {
  canResolve(meta: Record<string, unknown> | undefined): boolean;
  resolve(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome>;
}

export type DecisionResolveOutcome =
  | {
      readonly kind: "settled";
      readonly decisionStatus: "resolved" | "canceled";
      readonly applyResult?: Record<string, unknown> | null;
    }
  | {
      readonly kind: "conflict";
      readonly status: 409;
      readonly error: string;
      readonly conflicts: string[];
    }
  | {
      readonly kind: "continue_turn";
      readonly decisionStatus: "resolved" | "canceled";
      readonly approvedTool?: boolean;
      readonly inputText: string;
      readonly applyResult?: Record<string, unknown> | null;
    };

export interface ToolHelpers {
  fail(content: string, blockedCode?: string): ToolCallResult;
}

export interface KernelToolDefinition<TContext extends KernelToolContext = KernelToolContext> {
  readonly declaration: ToolDeclaration;
  readonly extractWritePaths?: WritePathExtractor;
  readonly policyGate?: PolicyGateHook;
  execute(
    args: Record<string, unknown>,
    ctx: TContext,
    helpers: ToolHelpers,
  ): Promise<ToolCallResult>;
  canResolveDecision?(meta: Record<string, unknown> | undefined): boolean;
  resolveDecision?(ctx: RunBoundDecisionResolveContext): Promise<DecisionResolveOutcome>;
}

export class ErrorCircuitBreaker {
  private readonly counts = new Map<string, number>();
  constructor(private readonly maxIdenticalErrors = 3) {}

  record(toolName: string, args: Record<string, unknown>, errorText: string): boolean {
    const key = `${toolName}\0${JSON.stringify(args)}\0${errorText.slice(0, 200)}`;
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return next >= this.maxIdenticalErrors;
  }
}

export interface OpenAiToolSchema {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export function formatDecisionAnswerText(
  decision: DecisionCard,
  optionId?: string,
  text?: string,
): string {
  const chosenOpt = optionId ? decision.options.find((o) => o.id === optionId) : undefined;
  const answerParts = [
    chosenOpt
      ? `Selected option: ${chosenOpt.label} (${chosenOpt.id})`
      : optionId
        ? `Selected option: ${optionId}`
        : "",
    text ? text.trim() : "",
  ].filter(Boolean);
  return answerParts.join("\n") || "Proceed.";
}

export interface ToolResolutionScope {
  readonly threadId?: string;
  readonly workspacePath?: string;
  readonly policy?: RunPolicy;
}

/**
 * Supplies runtime-resolved tool definitions for a given resolution scope.
 * Static definitions registered directly on the registry always take precedence
 * over dynamically provided definitions with the same tool name.
 */
export interface DynamicToolProvider<TContext extends KernelToolContext = KernelToolContext> {
  readonly id: string;
  listTools(scope: ToolResolutionScope): readonly KernelToolDefinition<TContext>[];
}

export interface ToolRegistryOptions<TContext extends KernelToolContext = KernelToolContext> {
  readonly toolProviders?: readonly DynamicToolProvider<TContext>[];
  readonly approvalEvaluators?: readonly ApprovalEvaluator<TContext>[];
}

export interface ToolRegistry<TContext extends KernelToolContext = KernelToolContext> {
  getSortedDeclarations(
    policy?: RunPolicy,
    scope?: ToolResolutionScope,
  ): readonly ToolDeclaration[];
  getOpenAiToolSchemas(policy?: RunPolicy, scope?: ToolResolutionScope): OpenAiToolSchema[];
  get(toolName: string, scope?: ToolResolutionScope): KernelToolDefinition<TContext> | undefined;
  execute(
    ctx: TContext,
    toolName: string,
    args: Record<string, unknown>,
    breaker?: ErrorCircuitBreaker,
  ): Promise<ToolCallResult>;
  resolveDecision(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome>;
  addToolProvider?(provider: DynamicToolProvider<TContext>): void;
}

/**
 * Creates a tool registry combining static definitions, optional dynamic tool providers,
 * decision resolvers, and parameter-aware approval evaluators.
 *
 * Precedence on tool name collisions is static-first: static definitions always win over
 * provider definitions, and earlier providers take precedence over later providers.
 */
export function createToolRegistry<TContext extends KernelToolContext = KernelToolContext>(
  definitions: readonly KernelToolDefinition<TContext>[],
  decisionResolvers: readonly DecisionResolver[] = [],
  options?: ToolRegistryOptions<TContext>,
): ToolRegistry<TContext> {
  const byName = new Map<string, KernelToolDefinition<TContext>>(
    definitions.map((def) => [def.declaration.name, def]),
  );
  const toolProviders: DynamicToolProvider<TContext>[] = [...(options?.toolProviders ?? [])];
  const approvalEvaluators: readonly ApprovalEvaluator<TContext>[] = [
    ...(options?.approvalEvaluators ?? []),
  ];

  const resolveScope = (policy?: RunPolicy, scope?: ToolResolutionScope): ToolResolutionScope => {
    if (scope) {
      return policy !== undefined && scope.policy === undefined ? { ...scope, policy } : scope;
    }
    return policy !== undefined ? { policy } : {};
  };

  const resolveAllDefinitions = (
    policy?: RunPolicy,
    scope?: ToolResolutionScope,
  ): readonly KernelToolDefinition<TContext>[] => {
    if (toolProviders.length === 0) {
      return definitions;
    }
    const merged = new Map<string, KernelToolDefinition<TContext>>(byName);
    const effectiveScope = resolveScope(policy, scope);
    for (const provider of toolProviders) {
      for (const def of provider.listTools(effectiveScope)) {
        if (!merged.has(def.declaration.name)) {
          merged.set(def.declaration.name, def);
        }
      }
    }
    return [...merged.values()];
  };

  const get = (
    toolName: string,
    scope?: ToolResolutionScope,
  ): KernelToolDefinition<TContext> | undefined => {
    const staticDef = byName.get(toolName);
    if (staticDef) return staticDef;
    if (toolProviders.length === 0) return undefined;
    const effectiveScope = scope ?? {};
    for (const provider of toolProviders) {
      for (const def of provider.listTools(effectiveScope)) {
        if (def.declaration.name === toolName) {
          return def;
        }
      }
    }
    return undefined;
  };

  const getSortedDeclarations = (
    policy?: RunPolicy,
    scope?: ToolResolutionScope,
  ): readonly ToolDeclaration[] => {
    const all = resolveAllDefinitions(policy, scope)
      .map((d) => d.declaration)
      .sort((a, b) => a.name.localeCompare(b.name));
    return policy ? filterToolDeclarationsForPolicy(all, policy) : all;
  };

  return {
    getSortedDeclarations,
    getOpenAiToolSchemas(policy?: RunPolicy, scope?: ToolResolutionScope): OpenAiToolSchema[] {
      return getSortedDeclarations(policy, scope).map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    },
    get,
    addToolProvider(provider: DynamicToolProvider<TContext>): void {
      toolProviders.push(provider);
    },
    async execute(ctx, toolName, args, breaker) {
      const def = get(toolName, {
        threadId: ctx.threadId,
        workspacePath: ctx.workspacePath,
        policy: ctx.policy,
      });
      if (!def) {
        return { content: `Unknown tool: ${toolName}`, isError: true, blockedCode: "unknown_tool" };
      }

      const gate = evaluateToolPolicyGate(
        def.declaration,
        ctx.policy,
        args,
        def.policyGate,
        def.extractWritePaths,
      );
      if (!gate.allowed) {
        ctx.onBlockedAttempt?.(toolName, gate.code ?? "blocked");
        return {
          content: `BLOCKED (${gate.code}): ${gate.reason}`,
          isError: true,
          ...(gate.code ? { blockedCode: gate.code } : {}),
        };
      }

      if (!ctx.bypassApproval) {
        let verdict: ApprovalVerdict = null;
        for (const evaluator of approvalEvaluators) {
          const candidate = await evaluator.evaluate({
            tool: def.declaration,
            args,
            policy: ctx.policy,
            toolCtx: ctx,
          });
          if (candidate !== null) {
            verdict = candidate;
            break;
          }
        }

        if (verdict?.action === "deny") {
          const code = verdict.code ?? "approval_denied";
          ctx.onBlockedAttempt?.(toolName, code);
          return {
            content: `BLOCKED (${code}): ${verdict.reason}`,
            isError: true,
            blockedCode: code,
          };
        }

        const shouldAsk =
          verdict?.action === "ask" ||
          (verdict === null && toolRequiresApproval(def.declaration, ctx.policy));

        if (shouldAsk) {
          const askVerdict = verdict?.action === "ask" ? verdict : undefined;
          const card: DecisionCard = {
            id: `dec_approve_${randomUUID().slice(0, 8)}`,
            title: askVerdict?.title ?? `Approve tool execution: ${toolName}`,
            blocks: askVerdict?.blocks ?? [
              {
                kind: "markdown",
                text: `Tool \`${toolName}\` requires human approval before execution.\n\n\`\`\`json\n${JSON.stringify(args, null, 2)}\n\`\`\``,
              },
            ],
            options: askVerdict?.options ?? [
              { id: "approve", label: "Approve", tone: "primary" },
              { id: "reject", label: "Reject", tone: "danger" },
            ],
            allowFreeText: askVerdict?.allowFreeText ?? true,
            status: "pending",
            meta: {
              ...askVerdict?.meta,
              kind: "tool_approval",
              toolName,
              args,
            },
          };
          ctx.onDecisionRequested?.(card);
          return {
            content: JSON.stringify({
              waitingDecision: true,
              decisionId: card.id,
              requiresApproval: true,
              toolName,
            }),
            isError: false,
            decisionCard: card,
          };
        }
      }

      const fail = (content: string, blockedCode?: string): ToolCallResult => {
        if (blockedCode) ctx.onBlockedAttempt?.(toolName, blockedCode);
        const tripped = breaker?.record(toolName, args, content) ?? false;
        const suffix = tripped
          ? "\n[CIRCUIT BREAKER: identical error repeated; stop retrying the same call and change strategy.]"
          : "";
        return {
          content: `${content}${suffix}`,
          isError: true,
          ...(blockedCode ? { blockedCode } : {}),
        };
      };

      try {
        return await def.execute(args, ctx, { fail });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (ctx.signal.aborted) {
          return {
            content: `Tool "${toolName}" aborted: ${message}`,
            isError: true,
          };
        }
        return fail(`Tool "${toolName}" execution error: ${message}`);
      }
    },
    async resolveDecision(ctx) {
      for (const resolver of decisionResolvers) {
        if (resolver.canResolve(ctx.decision.meta)) {
          return await resolver.resolve(ctx);
        }
      }
      if (ctx.decision.meta?.kind === "tool_approval") {
        const toolName = String(ctx.decision.meta.toolName ?? "");
        const rawArgs = ctx.decision.meta.args;
        const args =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        if (ctx.optionId !== "approve") {
          return {
            kind: "settled",
            decisionStatus: "canceled",
            applyResult: { approved: false, toolName },
          };
        }
        if (ctx.deferApproval) {
          return {
            kind: "continue_turn",
            decisionStatus: "resolved",
            approvedTool: true,
            inputText: ctx.text?.trim() ?? "",
            applyResult: { approved: true, toolName },
          };
        }
        if (ctx.executeApprovedTool) {
          const toolResult = await ctx.executeApprovedTool({ toolName, args });
          const note = ctx.text?.trim() ? `\nUser note: ${ctx.text.trim()}` : "";
          return {
            kind: "continue_turn",
            decisionStatus: "resolved",
            inputText: `Approved tool "${toolName}" executed.\nResult:\n${toolResult.content}${note}`,
            applyResult: {
              approved: true,
              toolName,
              isError: toolResult.isError,
              content: toolResult.content,
            },
          };
        }
        return {
          kind: "continue_turn",
          decisionStatus: "resolved",
          inputText: formatDecisionAnswerText(ctx.decision, ctx.optionId, ctx.text),
          applyResult: { approved: true, toolName },
        };
      }
      if (ctx.run !== null) {
        const runBoundCtx: RunBoundDecisionResolveContext = { ...ctx, run: ctx.run };
        const allDefs = resolveAllDefinitions(ctx.run.policy, {
          threadId: ctx.run.threadId,
          policy: ctx.run.policy,
        });
        for (const def of allDefs) {
          if (
            def.canResolveDecision &&
            def.resolveDecision &&
            def.canResolveDecision(ctx.decision.meta)
          ) {
            return await def.resolveDecision(runBoundCtx);
          }
        }
        return {
          kind: "continue_turn",
          decisionStatus: "resolved",
          inputText: formatDecisionAnswerText(ctx.decision, ctx.optionId, ctx.text),
          applyResult: null,
        };
      }
      return {
        kind: "settled",
        decisionStatus:
          ctx.optionId === "cancel" || ctx.optionId === "reject" ? "canceled" : "resolved",
        applyResult: null,
      };
    },
  };
}
