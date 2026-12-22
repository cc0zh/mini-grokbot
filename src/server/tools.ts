import type { RunPolicy } from "../shared/protocol.js";
import { collaborationTools } from "./collaboration/tools.js";
import { memoryTools } from "./memory/tools.js";
import { skillTools } from "./skills/tools.js";
import { corePrimitiveTools } from "./tools/registry.js";
import {
  createToolRegistry,
  type DecisionResolveContext,
  type DecisionResolveOutcome,
  type ErrorCircuitBreaker,
  type OpenAiToolSchema,
  type ToolCallResult,
  type ToolDeclaration,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolRegistry,
} from "./tools/types.js";

export { corePrimitiveTools };

export const defaultToolRegistry: ToolRegistry<ToolExecutionContext> = createToolRegistry([
  ...corePrimitiveTools,
  ...memoryTools,
  ...skillTools,
  ...collaborationTools,
]);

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
  type ExternalTapeResolver,
  evaluateToolPolicyGate,
  type GateCheckResult,
  type ScriptExecutionRecord,
  type ToolCallResult,
  type ToolDeclaration,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolHelpers,
  type WebSearchImpl,
  type WebSearchResultItem,
} from "./tools/types.js";
