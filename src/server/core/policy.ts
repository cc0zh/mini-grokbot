import type { DecisionBlock, DecisionOption, RunPolicy } from "../../shared/protocol.js";
import { intersectWritableGlobs, matchesWritableGlobs } from "../../shared/workspace-path.js";

export interface PolicyToolDeclaration {
  readonly name: string;
  readonly mutates?: boolean;
  readonly requiresNetwork?: boolean;
  readonly isDelegation?: boolean;
  readonly orchestratorOnly?: boolean;
  readonly requiresApproval?: boolean;
}

export interface GateCheckResult {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export type PolicyGateHook = (
  policy: RunPolicy,
  args: Record<string, unknown>,
) => GateCheckResult | null;

export type WritePathExtractor = (args: Record<string, unknown>) => string[];

/**
 * Parameter-aware approval verdict returned by an `ApprovalEvaluator`.
 * Returning `null` defers to subsequent evaluators or the default policy check.
 */
export type ApprovalVerdict =
  | { action: "allow" }
  | { action: "deny"; code?: string; reason: string }
  | {
      action: "ask";
      title?: string;
      blocks?: DecisionBlock[];
      options?: DecisionOption[];
      allowFreeText?: boolean;
      meta?: Record<string, unknown>;
    }
  | null;

/**
 * Pluggable parameter-aware approval evaluator run after the static policy gate.
 */
export interface ApprovalEvaluator<TContext = unknown> {
  evaluate(ctx: {
    tool: PolicyToolDeclaration;
    args: Record<string, unknown>;
    policy: RunPolicy;
    toolCtx: TContext;
  }): Promise<ApprovalVerdict> | ApprovalVerdict;
}

/**
 * Single authoritative monotonic policy intersection algorithm across the entire system.
 * Guarantees that `restrict` can ONLY tighten `base` and NEVER widen capabilities:
 * - readOnly: OR (once true, always true)
 * - network: AND (once false, always false)
 * - allowDelegation: AND (once false, always false)
 * - allowedTools: strict intersection (empty array stays [], never widens to undefined)
 * - deniedTools: union
 * - writableGlobs: monotonic intersection (disjoint patterns prune to [])
 * - maxTurns / timeoutMs: Math.min
 * - orchestrator: never escalates from falsy to true; stripped to false when `stripOrchestrator` is set
 */
export function intersectRunPolicy(
  base: RunPolicy,
  restrict?: RunPolicy,
  opts?: { readonly stripOrchestrator?: boolean },
): RunPolicy {
  const timeoutMs =
    base.timeoutMs !== undefined && restrict?.timeoutMs !== undefined
      ? Math.min(base.timeoutMs, restrict.timeoutMs)
      : (restrict?.timeoutMs ?? base.timeoutMs);

  const maxTurns =
    base.maxTurns !== undefined && restrict?.maxTurns !== undefined
      ? Math.min(base.maxTurns, restrict.maxTurns)
      : (restrict?.maxTurns ?? base.maxTurns);

  const readOnly =
    base.readOnly === true || restrict?.readOnly === true
      ? true
      : base.readOnly === false || restrict?.readOnly === false
        ? false
        : undefined;

  const network =
    base.network === false || restrict?.network === false
      ? false
      : base.network === true || restrict?.network === true
        ? true
        : undefined;

  const allowDelegation =
    base.allowDelegation === false || restrict?.allowDelegation === false
      ? false
      : base.allowDelegation === true || restrict?.allowDelegation === true
        ? true
        : undefined;

  let allowedTools: string[] | undefined;
  if (base.allowedTools !== undefined && restrict?.allowedTools !== undefined) {
    const reqSet = new Set(restrict.allowedTools);
    allowedTools = base.allowedTools.filter((t) => reqSet.has(t));
  } else if (base.allowedTools !== undefined) {
    allowedTools = [...base.allowedTools];
  } else if (restrict?.allowedTools !== undefined) {
    allowedTools = [...restrict.allowedTools];
  }

  let deniedTools: string[] | undefined;
  if (base.deniedTools !== undefined || restrict?.deniedTools !== undefined) {
    deniedTools = [...new Set([...(base.deniedTools ?? []), ...(restrict?.deniedTools ?? [])])];
  }

  let requireApprovalFor: string[] | undefined;
  if (base.requireApprovalFor !== undefined || restrict?.requireApprovalFor !== undefined) {
    requireApprovalFor = [
      ...new Set([...(base.requireApprovalFor ?? []), ...(restrict?.requireApprovalFor ?? [])]),
    ];
  }

  const writableGlobs = intersectWritableGlobs(base.writableGlobs, restrict?.writableGlobs);

  const orchestrator = opts?.stripOrchestrator
    ? false
    : base.orchestrator === true
      ? restrict?.orchestrator !== false
      : base.orchestrator === false || restrict?.orchestrator === false
        ? false
        : undefined;

  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(deniedTools !== undefined ? { deniedTools } : {}),
    ...(requireApprovalFor !== undefined ? { requireApprovalFor } : {}),
    ...(writableGlobs !== undefined ? { writableGlobs } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(allowDelegation !== undefined ? { allowDelegation } : {}),
    ...(orchestrator !== undefined ? { orchestrator } : {}),
  };
}

/**
 * Single-point enforcement of `RunPolicy` across direct calls, delegated/nested calls,
 * network tools, delegation tools, and `writableGlobs`.
 */
export function evaluateToolPolicyGate(
  tool: PolicyToolDeclaration,
  policy: RunPolicy,
  args?: Record<string, unknown>,
  policyGate?: PolicyGateHook,
  extractWritePaths?: WritePathExtractor,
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
  if (policy.network === false && tool.requiresNetwork) {
    return {
      allowed: false,
      code: "network_denied_by_policy",
      reason: `Tool "${tool.name}" requires network access and is blocked because RunPolicy.network is false.`,
    };
  }
  if (policy.allowDelegation === false && tool.isDelegation) {
    return {
      allowed: false,
      code: "delegation_denied_by_policy",
      reason: `Tool "${tool.name}" delegates work and is blocked because RunPolicy.allowDelegation is false.`,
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

/**
 * Determines whether invoking `tool` under `policy` must pause for explicit human approval
 * via a universal `DecisionCard` before executing.
 */
export function toolRequiresApproval(tool: PolicyToolDeclaration, policy: RunPolicy): boolean {
  return Boolean(tool.requiresApproval || policy.requireApprovalFor?.includes(tool.name));
}

/**
 * Filters tool declarations against static policy constraints (typically a thread's stable `defaultPolicy`)
 * so restricted roles do not even see forbidden tools in their model-visible schema list.
 */
export function filterToolDeclarationsForPolicy<T extends PolicyToolDeclaration>(
  declarations: readonly T[],
  policy?: RunPolicy,
): T[] {
  if (!policy) return [...declarations];
  return declarations.filter((decl) => evaluateToolPolicyGate(decl, policy).allowed);
}
