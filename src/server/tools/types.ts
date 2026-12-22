import type { DecisionCard, Run, RunPolicy, Thread } from "../../shared/protocol.js";
import { matchesWritableGlobs } from "../../shared/workspace-path.js";
import type { KernelDb } from "../db.js";
import type { WebFetchDnsLookup, WebFetchFn } from "../infra/web-fetch-guard.js";
import type { SkillScanOptions } from "../skills.js";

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

export interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly mutates?: boolean;
  readonly orchestratorOnly?: boolean;
}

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

export interface ToolExecutionContext {
  readonly db: KernelDb;
  readonly threadId: string;
  readonly runId: string;
  readonly workspacePath: string;
  readonly globalDataDir?: string | null;
  readonly policy: RunPolicy;
  readonly signal: AbortSignal;
  readonly skills?: SkillScanOptions;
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
  readonly onFileChanged?: (relPath: string) => void;
  readonly onScriptExecuted?: (record: ScriptExecutionRecord) => void;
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

export interface GateCheckResult {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface DecisionResolveContext {
  readonly run: Run;
  readonly decision: DecisionCard;
  readonly optionId?: string;
  readonly text?: string;
  readonly now: number;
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

export interface ToolDefinition {
  readonly declaration: ToolDeclaration;
  /** Optional write-path extractor for tools that mutate workspace files, enforced against `RunPolicy.writableGlobs`. */
  readonly extractWritePaths?: (args: Record<string, unknown>) => string[];
  /** Optional policy hook for dynamic argument-dependent policy enforcement. */
  readonly policyGate?: (
    policy: RunPolicy,
    args: Record<string, unknown>,
  ) => GateCheckResult | null;
  execute(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    helpers: ToolHelpers,
  ): Promise<ToolCallResult>;
  /** Optional matcher for pluggable decision recovery dispatch via `decision.meta`. */
  canResolveDecision?(meta: Record<string, unknown> | undefined): boolean;
  /** Optional pluggable decision recovery handler. */
  resolveDecision?(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome>;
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

/**
 * Single-point enforcement of `RunPolicy` (`readOnly`, `allowedTools`, `deniedTools`, `writableGlobs`, `orchestrator`).
 * `Session` never branches on policy fields directly — everything funnels through here.
 */
export function evaluateToolPolicyGate(
  tool: ToolDeclaration,
  policy: RunPolicy,
  args?: Record<string, unknown>,
  policyGate?: ToolDefinition["policyGate"],
  extractWritePaths?: ToolDefinition["extractWritePaths"],
): GateCheckResult {
  if (policy.deniedTools?.includes(tool.name)) {
    return {
      allowed: false,
      code: "tool_denied_by_policy",
      reason: `Tool "${tool.name}" is explicitly denied by RunPolicy.`,
    };
  }
  if (policy.allowedTools && !policy.allowedTools.includes(tool.name)) {
    return {
      allowed: false,
      code: "tool_not_allowed_by_policy",
      reason: `Tool "${tool.name}" is not in RunPolicy.allowedTools.`,
    };
  }
  if (policy.readOnly && tool.mutates) {
    return {
      allowed: false,
      code: "read_only_policy",
      reason: `Tool "${tool.name}" mutates state and is blocked because RunPolicy.readOnly is true.`,
    };
  }
  if (tool.orchestratorOnly && !policy.orchestrator) {
    return {
      allowed: false,
      code: "orchestrator_only",
      reason: `Tool "${tool.name}" requires RunPolicy.orchestrator.`,
    };
  }
  if (policy.writableGlobs !== undefined && extractWritePaths && args) {
    const writePaths = extractWritePaths(args);
    for (const targetPath of writePaths) {
      if (!matchesWritableGlobs(targetPath, policy.writableGlobs)) {
        return {
          allowed: false,
          code: "write_scope_forbidden",
          reason: `Write path "${targetPath}" is forbidden by RunPolicy.writableGlobs.`,
        };
      }
    }
  }
  if (policyGate && args) {
    const custom = policyGate(policy, args);
    if (custom) return custom;
  }
  return { allowed: true };
}
