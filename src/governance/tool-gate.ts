import { createHash } from "node:crypto";
import {
  type CapabilityPackId,
  getToolCatalogEntry,
  isToolAllowedAtDepth,
  type SessionKind,
  type SnapshotSandboxMode,
  type ToolRiskKind,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "./capabilities.js";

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
  | "caller_depth_forbidden";

export interface GateableToolResult {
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
]);

const STANDALONE_SWITCH_GUIDANCE = "switch to secretary for cross-topic actions";

export function formatToolGateDenialReason(
  code: ToolGateDenialCode,
  toolName: string,
  detail?: string,
): string {
  const suffix = detail ? ` (${detail})` : "";
  switch (code) {
    case "secretary_tool_forbidden":
      return `Secretary cannot execute "${toolName}" directly; dispatch a project Worker with dispatch_worker instead.`;
    case "worker_control_tool_forbidden":
      return `Worker cannot invoke control-plane tool "${toolName}"; use ask instead.`;
    case "capability_not_mounted":
      return `Tool "${toolName}" requires a capability pack that is not mounted on this project${suffix}.`;
    case "cross_topic_denied":
      return `Tool "${toolName}" attempted cross-project access outside the bound topic${suffix}.`;
    case "scope_forbidden":
      return `Tool "${toolName}" cannot write outside the current topic scope${suffix}.`;
    case "delegated_trust_forbidden":
      return `Tool "${toolName}" requires direct human initiation and is blocked in delegated runs${suffix}.`;
    case "duplicate_mutation_blocked":
      return `Duplicate mutating invocation of "${toolName}" with identical arguments in the same run was blocked.`;
    case "mutation_budget_exceeded":
      return `Delegated run exceeded maximum mutating tool budget before invoking "${toolName}"${suffix}.`;
    case "readonly_sandbox_write_forbidden":
      return `Tool "${toolName}" performs writes and is blocked in readonly_shared sandbox mode${suffix}.`;
    case "caller_depth_forbidden":
      return `Tool "${toolName}" is forbidden at caller depth${suffix}.`;
  }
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
  topicId?: string | undefined;
  actorTopicId?: string | null | undefined;
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
  maxDelegatedMutations?: number | undefined;
  sandboxMode?: SnapshotSandboxMode | undefined;
  callerDepth?: number | undefined;
  allowedPacks?: readonly CapabilityPackId[] | null | undefined;
}

export interface RoleToolPolicyInput {
  sessionKind: SessionKind;
  toolName: string;
  args: unknown;
  trustLevel?: TrustLevel | undefined;
  actorTopicId?: string | null | undefined;
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
  sandboxMode?: SnapshotSandboxMode | undefined;
  callerDepth?: number | undefined;
  allowedPacks?: readonly CapabilityPackId[] | null | undefined;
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

function evaluateStandaloneToolPolicy(
  toolName: string,
  args: unknown,
  actorTopicId: string | null,
  resolveTargetTopicId?: (toolName: string, args: unknown) => string | undefined,
): RoleToolPolicyDecision {
  const meta = getToolCatalogEntry(toolName);
  if (!meta?.controlPlaneGroup) {
    return { allowed: false, code: "secretary_tool_forbidden" };
  }
  if (!actorTopicId || meta.standaloneBoundPolicy === "allow_global_read") {
    return { allowed: true };
  }
  if (meta.standaloneBoundPolicy === "forbid_when_bound") {
    return {
      allowed: false,
      code: "cross_topic_denied",
      detail: `bound to topic=${actorTopicId}; ${STANDALONE_SWITCH_GUIDANCE}`,
    };
  }
  const explicitTarget = resolveTargetTopicId?.(toolName, args) ?? extractTopicIdFromArgs(args);
  if (meta.standaloneBoundPolicy === "topic_scoped_write") {
    const rec = asArgsRecord(args);
    if (rec?.scope === "global") {
      return {
        allowed: false,
        code: "scope_forbidden",
        detail: `global scope forbidden in topic-bound standalone; ${STANDALONE_SWITCH_GUIDANCE}`,
      };
    }
    if (explicitTarget !== undefined && explicitTarget !== actorTopicId) {
      return {
        allowed: false,
        code: "scope_forbidden",
        detail: `target=${explicitTarget}, actor=${actorTopicId}; ${STANDALONE_SWITCH_GUIDANCE}`,
      };
    }
    return { allowed: true };
  }
  if (explicitTarget !== undefined && explicitTarget !== actorTopicId) {
    return {
      allowed: false,
      code: "cross_topic_denied",
      detail: `actor=${actorTopicId}, target=${explicitTarget}; ${STANDALONE_SWITCH_GUIDANCE}`,
    };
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
      return { allowed: false, code: "scope_forbidden", detail: "global scope" };
    }
    if (typeof rec?.topicId === "string" && rec.topicId !== actorTopicId) {
      return { allowed: false, code: "scope_forbidden", detail: `target ${rec.topicId}` };
    }
  }
  if (!capabilityRegistry) {
    if (
      allowedPacks != null &&
      meta?.capabilityPack &&
      !allowedPacks.includes(meta.capabilityPack)
    ) {
      return { allowed: false, code: "capability_not_mounted", detail: meta.capabilityPack };
    }
    return { allowed: true };
  }
  if (!actorTopicId) {
    return { allowed: false, code: "cross_topic_denied", detail: "missing actor topicId" };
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
        : input.sessionKind === "standalone"
          ? evaluateStandaloneToolPolicy(
              input.toolName,
              input.args,
              actorTopicId,
              input.resolveTargetTopicId,
            )
          : evaluateWorkerToolPolicy(
              input.toolName,
              input.args,
              actorTopicId,
              input.capabilityRegistry,
              input.resolveTargetTopicId,
              input.allowedPacks,
            );
    if (!baseDecision.allowed) return baseDecision;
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
  getRecordedMutationCount(): number;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`);
  return `{${entries.join(",")}}`;
}

export function createToolGate(context: ToolGateContext): ToolGate {
  const trustLevel: TrustLevel = context.trustLevel ?? "human";
  const actorTopicId = context.actorTopicId ?? context.topicId ?? null;
  const sessionKind: SessionKind = context.sessionKind ?? "worker";
  const maxDelegatedMutations = Math.max(
    1,
    context.maxDelegatedMutations ?? DEFAULT_MAX_DELEGATED_MUTATIONS_PER_RUN,
  );
  const succeededControlKeys = new Set<string>();
  let recordedMutationCount = 0;

  const logDecision = (
    toolName: string,
    risk: ToolRisk,
    decision: "allow" | "deny",
    reason?: ToolGateDenialCode,
  ) => {
    console.log(
      JSON.stringify({
        type: "tool_gate",
        runId: context.runId,
        threadId: context.threadId,
        sessionKind,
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
      if (context.sandboxMode === "readonly_shared" && risk === "write") {
        return deny(
          toolName,
          risk,
          "readonly_sandbox_write_forbidden",
          idempotencyKey,
          "readonly_shared",
        );
      }
      if (risk === "control" && succeededControlKeys.has(idempotencyKey)) {
        return deny(toolName, risk, "duplicate_mutation_blocked", idempotencyKey);
      }
      if (
        trustLevel === "delegated" &&
        (risk === "control" || risk === "write") &&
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
    recordSuccess(_toolName: string, risk: ToolRisk, idempotencyKey: string): void {
      if (risk === "control") {
        succeededControlKeys.add(idempotencyKey);
      }
      if (risk === "control" || risk === "write") {
        recordedMutationCount += 1;
      }
    },
    getRecordedMutationCount: () => recordedMutationCount,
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
          }
          return result;
        },
      }) as T,
  );
}
