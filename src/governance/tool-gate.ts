import { createHash } from "node:crypto";
import {
  type AgentType,
  type CapabilityPackId,
  TESTER_DEFAULT_WRITE_SCOPE,
} from "../contracts/agent-primitives.js";
import type { SessionKind } from "../contracts/session-state.js";
import {
  getToolCatalogEntry,
  isToolAllowedAtDepth,
  type ToolCatalogEntry,
  type ToolRiskKind,
} from "../contracts/tool-catalog.js";
import type { SnapshotSandboxMode } from "../contracts/workspace-schemas.js";
import type { TopicCapabilityRegistry } from "./capabilities.js";
import { SnapshotMergePolicy } from "./snapshot-policy.js";

export type ToolRisk = ToolRiskKind;
export type TrustLevel = "human" | "delegated";

export type ToolGateDenialCode =
  | "secretary_tool_forbidden"
  | "worker_control_tool_forbidden"
  | "capability_not_mounted"
  | "cross_topic_denied"
  | "scope_forbidden"
  | "delegated_trust_forbidden"
  | "duplicate_mutation_blocked"
  | "mutation_budget_exceeded"
  | "readonly_sandbox_write_forbidden"
  | "caller_depth_forbidden"
  | "coworker_only_tool_forbidden"
  | "agent_type_tool_forbidden"
  | "write_scope_forbidden"
  | "workflow_nested_spawn_forbidden"
  | "repeated_identical_error_blocked";

interface GateableToolResult {
  content: unknown[];
  details: unknown;
  isError?: boolean | undefined;
}

export interface GateableTool<TArgs = unknown, TPartial = unknown> {
  name: string;
  execute(
    toolCallId: string,
    args: TArgs,
    signal?: AbortSignal,
    onUpdate?: (partialResult: TPartial) => void,
  ): Promise<GateableToolResult>;
}

const DEFAULT_MAX_DELEGATED_MUTATIONS_PER_RUN = 32;
const DEFAULT_MAX_IDENTICAL_ERROR_STREAK = 3;

const DENIAL_CODES = new Set<string>([
  "secretary_tool_forbidden",
  "worker_control_tool_forbidden",
  "capability_not_mounted",
  "cross_topic_denied",
  "scope_forbidden",
  "delegated_trust_forbidden",
  "duplicate_mutation_blocked",
  "mutation_budget_exceeded",
  "readonly_sandbox_write_forbidden",
  "caller_depth_forbidden",
  "coworker_only_tool_forbidden",
  "agent_type_tool_forbidden",
  "write_scope_forbidden",
  "workflow_nested_spawn_forbidden",
  "repeated_identical_error_blocked",
]);

const DENIAL_FORMATTERS: Readonly<
  Record<ToolGateDenialCode, (toolName: string, suffix: string) => string>
> = Object.freeze({
  secretary_tool_forbidden: (t) =>
    `Secretary cannot execute "${t}" directly; dispatch a project Coworker with dispatch_worker instead.`,
  worker_control_tool_forbidden: (t) =>
    `Coworker/Subagent cannot invoke control-plane tool "${t}"; use ask instead.`,
  capability_not_mounted: (t, s) =>
    `Tool "${t}" requires a capability pack that is not mounted on this project${s}.`,
  cross_topic_denied: (t, s) =>
    `Tool "${t}" attempted cross-project access outside the bound topic${s}.`,
  scope_forbidden: (t, s) => `Tool "${t}" cannot write outside the current topic scope${s}.`,
  delegated_trust_forbidden: (t, s) =>
    `Tool "${t}" requires direct human initiation and is blocked in delegated runs${s}.`,
  duplicate_mutation_blocked: (t) =>
    `Duplicate mutating invocation of "${t}" with identical arguments in the same run was blocked.`,
  mutation_budget_exceeded: (t, s) =>
    `Delegated run exceeded maximum mutating tool budget before invoking "${t}"${s}.`,
  readonly_sandbox_write_forbidden: (t, s) =>
    `Tool "${t}" performs writes and is blocked in readonly_shared sandbox mode${s}.`,
  caller_depth_forbidden: (t, s) => `Tool "${t}" is forbidden at caller depth${s}.`,
  coworker_only_tool_forbidden: (t, s) => `Tool "${t}" is restricted to resident coworkers${s}.`,
  agent_type_tool_forbidden: (t, s) => `Tool "${t}" is forbidden for agent_type${s}.`,
  write_scope_forbidden: (t, s) => `Tool "${t}" target path falls outside allowed writeScope${s}.`,
  workflow_nested_spawn_forbidden: (t, s) =>
    `Tool "${t}" is forbidden inside managed workflow node runs${s}.`,
  repeated_identical_error_blocked: (t, s) =>
    `Repeated identical failing invocation of "${t}" with unchanged error fingerprint was circuit-broken${s}.`,
});

export function formatToolGateDenialReason(
  code: ToolGateDenialCode,
  toolName: string,
  detail?: string,
): string {
  return DENIAL_FORMATTERS[code](toolName, detail ? ` (${detail})` : "");
}

export function extractToolGateDenialCode(result: unknown): ToolGateDenialCode | null {
  if (!result || typeof result !== "object") return null;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") return null;
  const rec = details as { accepted?: unknown; code?: unknown };
  if (rec.accepted !== false || typeof rec.code !== "string") return null;
  return DENIAL_CODES.has(rec.code) ? (rec.code as ToolGateDenialCode) : null;
}

export interface ToolGateContext {
  runId: string;
  threadId: string;
  trustLevel?: TrustLevel | undefined;
  sessionKind?: SessionKind | undefined;
  agentType?: AgentType | undefined;
  workflowRunId?: string | null | undefined;
  writeScope?: readonly string[] | null | undefined;
  topicId?: string | undefined;
  actorTopicId?: string | null | undefined;
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
  maxDelegatedMutations?: number | undefined;
  maxIdenticalErrorStreak?: number | undefined;
  sandboxMode?: SnapshotSandboxMode | undefined;
  callerDepth?: number | undefined;
  allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  onDecisionLog?: ((jsonLine: string) => void) | undefined;
}

export interface RoleToolPolicyInput {
  sessionKind: SessionKind;
  toolName: string;
  args: unknown;
  agentType?: AgentType | undefined;
  workflowRunId?: string | null | undefined;
  writeScope?: readonly string[] | null | undefined;
  trustLevel?: TrustLevel | undefined;
  actorTopicId?: string | null | undefined;
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
  sandboxMode?: SnapshotSandboxMode | undefined;
  callerDepth?: number | undefined;
  allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  onDecisionLog?: ((jsonLine: string) => void) | undefined;
}

export type RoleToolPolicyDecision =
  | { allowed: true }
  | { allowed: false; code: ToolGateDenialCode; detail?: string };

function extractTopicIdFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  if (typeof rec.topicId === "string" && rec.topicId.length > 0) return rec.topicId;
  if (typeof rec.topic_id === "string" && rec.topic_id.length > 0) return rec.topic_id;
  return undefined;
}

function asArgsRecord(args: unknown): Record<string, unknown> | null {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : null;
}

function evaluateAgentTypeAndWorkflowPolicy(
  meta: ToolCatalogEntry | undefined,
  args: unknown,
  agentType: AgentType | undefined,
  workflowRunId: string | null | undefined,
  writeScope: readonly string[] | null | undefined,
): RoleToolPolicyDecision {
  if (workflowRunId && meta?.forbidInWorkflowNode === true) {
    return {
      allowed: false,
      code: "workflow_nested_spawn_forbidden",
      detail: `workflowRunId=${workflowRunId}`,
    };
  }
  const effectiveAgentType: AgentType = agentType ?? "general";
  if (meta?.allowedAgentTypes && !meta.allowedAgentTypes.includes(effectiveAgentType)) {
    return {
      allowed: false,
      code: "agent_type_tool_forbidden",
      detail: `agentType=${effectiveAgentType}`,
    };
  }
  if (meta?.fileAccess === "write") {
    const requiresDefaultTesterScope = Boolean(
      meta.writeScopeGatedForAgentTypes?.includes(effectiveAgentType),
    );
    const effectiveScope =
      writeScope && writeScope.length > 0
        ? writeScope
        : requiresDefaultTesterScope
          ? TESTER_DEFAULT_WRITE_SCOPE
          : null;
    if (effectiveScope !== null) {
      const rec = asArgsRecord(args);
      const pathField = meta.detailField ?? "path";
      const rawTarget = rec?.[pathField];
      if (!SnapshotMergePolicy.matchesWriteScope(rawTarget, effectiveScope)) {
        return {
          allowed: false,
          code: "write_scope_forbidden",
          detail: `path=${String(rawTarget ?? "")}, scope=[${effectiveScope.join(", ")}]`,
        };
      }
    }
  }
  return { allowed: true };
}

function evaluateDelegatedTrustPolicy(
  sessionKind: SessionKind,
  toolName: string,
  args: unknown,
  actorTopicId: string | null,
): RoleToolPolicyDecision {
  const meta = getToolCatalogEntry(toolName);
  const policy = meta?.delegatedPolicy ?? "allow";
  if (policy === "forbid") {
    return {
      allowed: false,
      code: "delegated_trust_forbidden",
      detail: `${sessionKind} delegated run`,
    };
  }
  const rec = asArgsRecord(args);
  if (policy === "list_action_only" && rec?.action !== "list") {
    return {
      allowed: false,
      code: "delegated_trust_forbidden",
      detail: `schedule action=${String(rec?.action ?? "mutate")}`,
    };
  }
  if (policy === "topic_scope_only") {
    const targetTopic = extractTopicIdFromArgs(args) ?? actorTopicId;
    if (rec?.scope === "global" || (!rec?.scope && !targetTopic)) {
      return {
        allowed: false,
        code: "delegated_trust_forbidden",
        detail: "global memory mutation requires human trust",
      };
    }
  }
  return { allowed: true };
}

function evaluateWorkerToolPolicy(
  toolName: string,
  args: unknown,
  actorTopicId: string | null,
  capabilityRegistry?: TopicCapabilityRegistry,
  resolveTargetTopicId?: (toolName: string, args: unknown) => string | undefined,
  allowedPacks?: readonly CapabilityPackId[] | null,
): RoleToolPolicyDecision {
  const meta = getToolCatalogEntry(toolName);
  if (meta?.controlPlaneGroup === "control") {
    return { allowed: false, code: "worker_control_tool_forbidden" };
  }
  if (meta?.workerScopePolicy === "topic_only_write") {
    const rec = asArgsRecord(args);
    if (rec?.scope === "global") {
      return {
        allowed: false,
        code: "scope_forbidden",
        detail: "global scope",
      };
    }
    if (typeof rec?.topicId === "string" && rec.topicId !== actorTopicId) {
      return {
        allowed: false,
        code: "scope_forbidden",
        detail: `target ${rec.topicId}`,
      };
    }
  }
  if (!capabilityRegistry) {
    if (
      allowedPacks != null &&
      meta?.capabilityPack &&
      !allowedPacks.includes(meta.capabilityPack)
    ) {
      return {
        allowed: false,
        code: "capability_not_mounted",
        detail: meta.capabilityPack,
      };
    }
    return { allowed: true };
  }
  if (!actorTopicId) {
    return {
      allowed: false,
      code: "cross_topic_denied",
      detail: "missing actor topicId",
    };
  }
  const explicitTarget = resolveTargetTopicId?.(toolName, args) ?? extractTopicIdFromArgs(args);
  if (explicitTarget !== undefined && explicitTarget !== actorTopicId) {
    return {
      allowed: false,
      code: "cross_topic_denied",
      detail: `actor=${actorTopicId}, target=${explicitTarget}`,
    };
  }
  const requiredPack = capabilityRegistry.requiredPackForTool(toolName);
  if (requiredPack) {
    const access = capabilityRegistry.assertAccess({
      actorTopicId,
      targetTopicId: explicitTarget ?? actorTopicId,
      requiredPack,
      allowedPacks,
    });
    if (!access.allowed) {
      return { allowed: false, code: access.code, detail: requiredPack };
    }
  }
  return { allowed: true };
}

function evaluateSandboxAndDepthPolicy(
  toolName: string,
  sandboxMode: SnapshotSandboxMode | undefined,
  callerDepth: number | undefined,
): RoleToolPolicyDecision {
  if (callerDepth !== undefined && !isToolAllowedAtDepth(toolName, callerDepth)) {
    return {
      allowed: false,
      code: "caller_depth_forbidden",
      detail: `depth=${callerDepth}`,
    };
  }
  if (sandboxMode === "readonly_shared" && getToolCatalogEntry(toolName)?.risk === "write") {
    return {
      allowed: false,
      code: "readonly_sandbox_write_forbidden",
      detail: "readonly_shared",
    };
  }
  return { allowed: true };
}

export const RoleToolPolicy = Object.freeze({
  evaluate(input: RoleToolPolicyInput): RoleToolPolicyDecision {
    const actorTopicId = input.actorTopicId || null;
    const meta = getToolCatalogEntry(input.toolName);
    const baseDecision =
      input.sessionKind === "secretary"
        ? meta?.controlPlaneGroup !== undefined
          ? ({ allowed: true } as const)
          : ({ allowed: false, code: "secretary_tool_forbidden" } as const)
        : evaluateWorkerToolPolicy(
            input.toolName,
            input.args,
            actorTopicId,
            input.capabilityRegistry,
            input.resolveTargetTopicId,
            input.allowedPacks,
          );
    if (!baseDecision.allowed) return baseDecision;
    if (input.sessionKind !== "secretary") {
      if (meta?.coworkerOnly === true && input.sessionKind !== "coworker") {
        return {
          allowed: false,
          code: "coworker_only_tool_forbidden",
          detail: `sessionKind=${input.sessionKind}`,
        };
      }
      const roleDecision = evaluateAgentTypeAndWorkflowPolicy(
        meta,
        input.args,
        input.agentType,
        input.workflowRunId,
        input.writeScope,
      );
      if (!roleDecision.allowed) return roleDecision;
    }
    const constraintDecision = evaluateSandboxAndDepthPolicy(
      input.toolName,
      input.sandboxMode,
      input.callerDepth,
    );
    if (!constraintDecision.allowed) return constraintDecision;
    if (input.trustLevel === "delegated") {
      return evaluateDelegatedTrustPolicy(
        input.sessionKind,
        input.toolName,
        input.args,
        actorTopicId,
      );
    }
    return baseDecision;
  },
});

export type ToolGateDecision =
  | { allowed: true; trustLevel: TrustLevel; idempotencyKey: string }
  | {
      allowed: false;
      code: ToolGateDenialCode;
      reason: string;
      trustLevel: TrustLevel;
      idempotencyKey: string;
    };

export interface ToolGate {
  readonly trustLevel: TrustLevel;
  evaluate(toolName: string, risk: ToolRisk, args: unknown): ToolGateDecision;
  recordSuccess(toolName: string, risk: ToolRisk, idempotencyKey: string): void;
  recordFailure?(
    toolName: string,
    risk: ToolRisk,
    idempotencyKey: string,
    outcomeFingerprint: string,
  ): void;
  getRecordedMutationCount(): number;
  getConsecutiveErrorStreak?(): number;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`);
  return `{${entries.join(",")}}`;
}

export function computeToolErrorFingerprint(result: unknown): string {
  if (typeof result === "string") {
    return createHash("sha256").update(result.trim()).digest("hex").slice(0, 16);
  }
  const rawDetails =
    result && typeof result === "object" && "details" in result
      ? (result as { details?: unknown }).details
      : result;
  let normalized: unknown = rawDetails;
  if (rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)) {
    const {
      durationMs: _d,
      postExecTreeSha256: _sha,
      spilledOutputPath: _spill,
      ...stableFields
    } = rawDetails as Record<string, unknown>;
    normalized = stableFields;
  }
  return createHash("sha256").update(stableJson(normalized)).digest("hex").slice(0, 16);
}

function countsTowardMutationQuota(toolName: string, risk: ToolRisk): boolean {
  const meta = getToolCatalogEntry(toolName);
  if (meta?.idempotentSessionState === true || meta?.scriptExecution === true) return false;
  if (risk === "control") return true;
  if (risk === "write") {
    return meta ? meta.fileAccess === "write" : true;
  }
  return false;
}

export function createToolGate(context: ToolGateContext): ToolGate {
  const trustLevel: TrustLevel = context.trustLevel ?? "human";
  const actorTopicId = context.actorTopicId ?? context.topicId ?? null;
  const sessionKind: SessionKind = context.sessionKind ?? "coworker";
  const maxDelegatedMutations = Math.max(
    1,
    context.maxDelegatedMutations ?? DEFAULT_MAX_DELEGATED_MUTATIONS_PER_RUN,
  );
  const maxIdenticalErrorStreak = Math.max(
    2,
    context.maxIdenticalErrorStreak ?? DEFAULT_MAX_IDENTICAL_ERROR_STREAK,
  );
  const succeededControlKeys = new Set<string>();
  let recordedMutationCount = 0;
  let lastErrorTuple: {
    idempotencyKey: string;
    outcomeFingerprint: string;
    streak: number;
  } | null = null;

  const logDecision = (
    toolName: string,
    risk: ToolRisk,
    decision: "allow" | "deny",
    reason?: ToolGateDenialCode,
  ) => {
    if (!context.onDecisionLog) return;
    context.onDecisionLog(
      JSON.stringify({
        type: "tool_gate",
        runId: context.runId,
        threadId: context.threadId,
        sessionKind,
        agentType: context.agentType ?? "general",
        trustLevel,
        toolName,
        risk,
        decision,
        ...(reason ? { reason } : {}),
      }),
    );
  };

  const deny = (
    toolName: string,
    risk: ToolRisk,
    code: ToolGateDenialCode,
    idempotencyKey: string,
    detail?: string,
  ): ToolGateDecision => {
    logDecision(toolName, risk, "deny", code);
    return {
      allowed: false,
      code,
      reason: formatToolGateDenialReason(code, toolName, detail),
      trustLevel,
      idempotencyKey,
    };
  };

  return {
    trustLevel,
    evaluate(toolName: string, risk: ToolRisk, args: unknown): ToolGateDecision {
      const digest = createHash("sha256").update(stableJson(args)).digest("hex").slice(0, 16);
      const idempotencyKey = `${context.runId}:${toolName}:${digest}`;

      const policyDecision = RoleToolPolicy.evaluate({
        sessionKind,
        toolName,
        args,
        agentType: context.agentType,
        workflowRunId: context.workflowRunId,
        writeScope: context.writeScope,
        trustLevel,
        actorTopicId,
        capabilityRegistry: context.capabilityRegistry,
        resolveTargetTopicId: context.resolveTargetTopicId,
        sandboxMode: context.sandboxMode,
        callerDepth: context.callerDepth,
        allowedPacks: context.allowedPacks,
      });
      if (!policyDecision.allowed) {
        return deny(toolName, risk, policyDecision.code, idempotencyKey, policyDecision.detail);
      }
      const isIdempotentState = getToolCatalogEntry(toolName)?.idempotentSessionState === true;
      if (context.sandboxMode === "readonly_shared" && risk === "write") {
        return deny(
          toolName,
          risk,
          "readonly_sandbox_write_forbidden",
          idempotencyKey,
          "readonly_shared",
        );
      }
      if (
        lastErrorTuple &&
        lastErrorTuple.idempotencyKey === idempotencyKey &&
        lastErrorTuple.streak >= maxIdenticalErrorStreak
      ) {
        return deny(
          toolName,
          risk,
          "repeated_identical_error_blocked",
          idempotencyKey,
          `streak=${lastErrorTuple.streak}, fingerprint=${lastErrorTuple.outcomeFingerprint}`,
        );
      }
      if (!isIdempotentState && risk === "control" && succeededControlKeys.has(idempotencyKey)) {
        return deny(toolName, risk, "duplicate_mutation_blocked", idempotencyKey);
      }
      if (
        trustLevel === "delegated" &&
        countsTowardMutationQuota(toolName, risk) &&
        recordedMutationCount >= maxDelegatedMutations
      ) {
        return deny(
          toolName,
          risk,
          "mutation_budget_exceeded",
          idempotencyKey,
          `limit=${maxDelegatedMutations}`,
        );
      }

      logDecision(toolName, risk, "allow");
      return { allowed: true, trustLevel, idempotencyKey };
    },
    recordSuccess(toolName: string, risk: ToolRisk, idempotencyKey: string): void {
      lastErrorTuple = null;
      if (getToolCatalogEntry(toolName)?.idempotentSessionState === true) return;
      if (risk === "control") {
        succeededControlKeys.add(idempotencyKey);
      }
      if (countsTowardMutationQuota(toolName, risk)) {
        recordedMutationCount += 1;
      }
    },
    recordFailure(
      _toolName: string,
      _risk: ToolRisk,
      idempotencyKey: string,
      outcomeFingerprint: string,
    ): void {
      if (
        lastErrorTuple &&
        lastErrorTuple.idempotencyKey === idempotencyKey &&
        lastErrorTuple.outcomeFingerprint === outcomeFingerprint
      ) {
        lastErrorTuple = {
          idempotencyKey,
          outcomeFingerprint,
          streak: lastErrorTuple.streak + 1,
        };
        return;
      }
      lastErrorTuple = { idempotencyKey, outcomeFingerprint, streak: 1 };
    },
    getRecordedMutationCount: () => recordedMutationCount,
    getConsecutiveErrorStreak: () => lastErrorTuple?.streak ?? 0,
  };
}

export function wrapToolsWithGate<TArgs, TPartial, T extends GateableTool<TArgs, TPartial>>(
  tools: readonly T[],
  gate: ToolGate,
  riskOf: (toolName: string) => ToolRisk,
): T[] {
  return tools.map(
    (tool) =>
      ({
        ...tool,
        async execute(toolCallId, args, signal, onUpdate) {
          const risk = riskOf(tool.name);
          const decision = gate.evaluate(tool.name, risk, args);
          if (!decision.allowed) {
            const payload = {
              accepted: false,
              code: decision.code,
              reason: decision.reason,
              trustLevel: decision.trustLevel,
            };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(payload) }],
              details: payload,
              isError: true,
            };
          }
          const result = await tool.execute(toolCallId, args, signal, onUpdate);
          const accepted = (result.details as { accepted?: boolean } | undefined)?.accepted;
          if (!result.isError && accepted !== false) {
            gate.recordSuccess(tool.name, risk, decision.idempotencyKey);
          } else {
            gate.recordFailure?.(
              tool.name,
              risk,
              decision.idempotencyKey,
              computeToolErrorFingerprint(result),
            );
          }
          return result;
        },
      }) as T,
  );
}
