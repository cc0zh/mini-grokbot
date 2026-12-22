import type { DecisionCard } from "../../shared/protocol.js";
import type { KernelToolContext, KernelToolDefinition } from "../core/tools.js";
import type { WebFetchDnsLookup, WebFetchFn } from "../infra/web-fetch-guard.js";

export interface SkillContextOptions {
  readonly workspacePath?: string | null;
  readonly globalSkillsDir?: string | null;
  readonly builtinSkillsDir?: string | null;
}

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

export interface ExternalTapeResolver {
  resolveProjectScript?(input: { command: string; args: string[]; cwd?: string }): unknown;
  resolveWebFetch?(url: string): unknown;
}

export interface ScriptExecutionRecord {
  readonly command: string;
  readonly args: string[];
  readonly result: {
    readonly ok: boolean;
    readonly exitCode?: number;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly timedOut?: boolean;
    readonly outputTruncated?: boolean;
    readonly spilledOutputPath?: string;
    readonly postExecTreeSha256?: string;
    readonly code?: string;
  };
}

export interface ToolExecutionContext extends KernelToolContext {
  readonly globalDataDir?: string | null;
  readonly skills?: SkillContextOptions;
  readonly externalTape?: ExternalTapeResolver;
  readonly webSearch?: WebSearchImpl;
  readonly webFetchImpl?: WebFetchFn;
  readonly webLookupImpl?: WebFetchDnsLookup;
  readonly delegationDepth?: number;
  readonly onDelegateTask?: (args: {
    title: string;
    prompt: string;
    readOnly?: boolean;
    timeoutMs?: number;
    isolatedWorktree?: boolean;
  }) => Promise<{ content: string; isError: boolean }>;
  readonly onCompareCandidates?: (args: {
    title: string;
    candidates: Array<{ id: string; label: string; prompt: string }>;
    verifyCommand?: string[];
    timeoutMs?: number;
  }) => Promise<{ content: string; isError: boolean; decisionCard?: DecisionCard }>;
  readonly onDeriveCandidate?: (args: {
    snapshotRef: string;
    title: string;
    prompt?: string;
    readOnly?: boolean;
    timeoutMs?: number;
    isolatedWorktree?: boolean;
  }) => Promise<{ content: string; isError: boolean }>;
  readonly onScriptExecuted?: (record: ScriptExecutionRecord) => void;
}

export type ToolDefinition = KernelToolDefinition<ToolExecutionContext>;
