import type { KernelToolContext, KernelToolDefinition } from "../core/tools.js";
import type { WebFetchDnsLookup, WebFetchFn } from "../infra/web-fetch-guard.js";

export {
  evaluateToolPolicyGate,
  filterToolDeclarationsForPolicy,
  type GateCheckResult,
  intersectRunPolicy,
} from "../core/policy.js";
export {
  createToolRegistry,
  type DecisionResolveContext,
  type DecisionResolveOutcome,
  ErrorCircuitBreaker,
  formatDecisionAnswerText,
  type KernelToolContext,
  type KernelToolDefinition,
  type OpenAiToolSchema,
  type ToolCallResult,
  type ToolDeclaration,
  type ToolHelpers,
  type ToolRegistry,
} from "../core/tools.js";

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export type WebSearchImpl = (
  query: string,
  numResults: number,
  signal: AbortSignal,
) => Promise<
  | {
      readonly ok: true;
      readonly results: readonly WebSearchResultItem[];
      readonly source?: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
      readonly fallbackHint?: string;
    }
>;

export interface ToolExecutionContext extends KernelToolContext {
  readonly webSearch?: WebSearchImpl;
  readonly webFetchImpl?: WebFetchFn;
  readonly webLookupImpl?: WebFetchDnsLookup;
  readonly delegationDepth?: number;
}

export type ToolDefinition = KernelToolDefinition<ToolExecutionContext>;
