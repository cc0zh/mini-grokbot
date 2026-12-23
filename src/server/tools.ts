import type { RunPolicy } from "../shared/protocol.js";
import { corePrimitiveTools, coreToolRegistry } from "./tools/registry.js";
import type {
  DecisionResolveContext,
  DecisionResolveOutcome,
  ErrorCircuitBreaker,
  OpenAiToolSchema,
  ToolCallResult,
  ToolDeclaration,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
} from "./tools/types.js";

export { corePrimitiveTools };

export const defaultToolRegistry: ToolRegistry<ToolExecutionContext> = coreToolRegistry;

export function getSortedToolDeclarations(policy?: RunPolicy): readonly ToolDeclaration[] {
  return defaultToolRegistry.getSortedDeclarations(policy);
}

export function getOpenAiToolSchemas(policy?: RunPolicy): OpenAiToolSchema[] {
  return defaultToolRegistry.getOpenAiToolSchemas(policy);
}

export function getToolDefinition(toolName: string): ToolDefinition | undefined {
  return defaultToolRegistry.get(toolName);
}

export async function executeToolCall(
  ctx: ToolExecutionContext,
  toolName: string,
  args: Record<string, unknown>,
  breaker?: ErrorCircuitBreaker,
): Promise<ToolCallResult> {
  return await defaultToolRegistry.execute(ctx, toolName, args, breaker);
}

export async function resolveToolDecision(
  ctx: DecisionResolveContext,
): Promise<DecisionResolveOutcome> {
  return await defaultToolRegistry.resolveDecision(ctx);
}

export {
  type DecisionResolveContext,
  type DecisionResolveOutcome,
  ErrorCircuitBreaker,
  evaluateToolPolicyGate,
  type GateCheckResult,
  type ToolCallResult,
  type ToolDeclaration,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolHelpers,
  type WebSearchImpl,
  type WebSearchResultItem,
} from "./tools/types.js";
