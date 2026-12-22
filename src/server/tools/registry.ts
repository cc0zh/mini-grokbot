import { delegationTools } from "./delegation-tools.js";
import { execTools } from "./exec-tools.js";
import { formatDecisionAnswerText, interactionTools } from "./interaction-tools.js";
import { memorySkillTools } from "./memory-skill-tools.js";
import {
  type DecisionResolveContext,
  type DecisionResolveOutcome,
  type ErrorCircuitBreaker,
  evaluateToolPolicyGate,
  type ToolCallResult,
  type ToolDeclaration,
  type ToolDefinition,
  type ToolExecutionContext,
} from "./types.js";
import { webTools } from "./web-tools.js";
import { workspaceTools } from "./workspace-tools.js";

const ALL_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  ...workspaceTools,
  ...execTools,
  ...memorySkillTools,
  ...webTools,
  ...delegationTools,
  ...interactionTools,
];

const TOOLS_BY_NAME = new Map<string, ToolDefinition>(
  ALL_TOOL_DEFINITIONS.map((def) => [def.declaration.name, def]),
);

/**
 * Always returns tool declarations sorted deterministically by name so the Prompt Cache
 * prefix never jitters when single-turn policies (like `readOnly`) change.
 */
export function getSortedToolDeclarations(): readonly ToolDeclaration[] {
  return [...ALL_TOOL_DEFINITIONS]
    .map((d) => d.declaration)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function getOpenAiToolSchemas(): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return getSortedToolDeclarations().map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

export function getToolDefinition(toolName: string): ToolDefinition | undefined {
  return TOOLS_BY_NAME.get(toolName);
}

export async function executeToolCall(
  ctx: ToolExecutionContext,
  toolName: string,
  args: Record<string, unknown>,
  breaker?: ErrorCircuitBreaker,
): Promise<ToolCallResult> {
  const def = TOOLS_BY_NAME.get(toolName);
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
}

/**
 * Pluggable decision recovery dispatcher.
 * Automatically matches the registered tool whose `canResolveDecision(decision.meta)` returns true.
 */
export async function resolveToolDecision(
  ctx: DecisionResolveContext,
): Promise<DecisionResolveOutcome> {
  for (const def of ALL_TOOL_DEFINITIONS) {
    if (
      def.canResolveDecision &&
      def.resolveDecision &&
      def.canResolveDecision(ctx.decision.meta)
    ) {
      return await def.resolveDecision(ctx);
    }
  }
  return {
    kind: "continue_turn",
    decisionStatus: "resolved",
    inputText: formatDecisionAnswerText(ctx.decision, ctx.optionId, ctx.text),
    applyResult: null,
  };
}
