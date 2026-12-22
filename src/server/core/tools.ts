import { randomUUID } from "node:crypto";
import type {
  DecisionCard,
  DecisionRecord,
  Run,
  RunPolicy,
  Thread,
} from "../../shared/protocol.js";
import type { KernelDb } from "../db.js";
import {
  evaluateToolPolicyGate,
  filterToolDeclarationsForPolicy,
  type PolicyGateHook,
  type PolicyToolDeclaration,
  toolRequiresApproval,
  type WritePathExtractor,
} from "./policy.js";

export interface ToolDeclaration extends PolicyToolDeclaration {
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface KernelToolContext {
  readonly db: KernelDb;
  readonly threadId: string;
  readonly runId: string;
  readonly workspacePath: string;
  readonly policy: RunPolicy;
  readonly signal: AbortSignal;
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

export interface ToolRegistry<TContext extends KernelToolContext = KernelToolContext> {
  getSortedDeclarations(policy?: RunPolicy): readonly ToolDeclaration[];
  getOpenAiToolSchemas(policy?: RunPolicy): OpenAiToolSchema[];
  get(toolName: string): KernelToolDefinition<TContext> | undefined;
  execute(
    ctx: TContext,
    toolName: string,
    args: Record<string, unknown>,
    breaker?: ErrorCircuitBreaker,
  ): Promise<ToolCallResult>;
  resolveDecision(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome>;
}

export function createToolRegistry<TContext extends KernelToolContext = KernelToolContext>(
  definitions: readonly KernelToolDefinition<TContext>[],
  decisionResolvers: readonly DecisionResolver[] = [],
): ToolRegistry<TContext> {
  const byName = new Map<string, KernelToolDefinition<TContext>>(
    definitions.map((def) => [def.declaration.name, def]),
  );

  const getSortedDeclarations = (policy?: RunPolicy): readonly ToolDeclaration[] => {
    const all = definitions.map((d) => d.declaration).sort((a, b) => a.name.localeCompare(b.name));
    return policy ? filterToolDeclarationsForPolicy(all, policy) : all;
  };

  return {
    getSortedDeclarations,
    getOpenAiToolSchemas(policy?: RunPolicy): OpenAiToolSchema[] {
      return getSortedDeclarations(policy).map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    },
    get(toolName: string) {
      return byName.get(toolName);
    },
    async execute(ctx, toolName, args, breaker) {
      const def = byName.get(toolName);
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

      if (!ctx.bypassApproval && toolRequiresApproval(def.declaration, ctx.policy)) {
        const card: DecisionCard = {
          id: `dec_approve_${randomUUID().slice(0, 8)}`,
          title: `Approve tool execution: ${toolName}`,
          blocks: [
            {
              kind: "markdown",
              text: `Tool \`${toolName}\` requires human approval before execution.\n\n\`\`\`json\n${JSON.stringify(args, null, 2)}\n\`\`\``,
            },
          ],
          options: [
            { id: "approve", label: "Approve", tone: "primary" },
            { id: "reject", label: "Reject", tone: "danger" },
          ],
          allowFreeText: true,
          status: "pending",
          meta: {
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

      return await def.execute(args, ctx, { fail });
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
        for (const def of definitions) {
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
