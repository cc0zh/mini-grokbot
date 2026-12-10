import { createHash } from "node:crypto";
import {
  type BotId,
  SECRETARY_CONTROL_TOOL_SET,
  SECRETARY_TOOL_SET,
  type SessionKind,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "./capabilities.js";

export type ToolRisk = "read" | "control" | "write";
export type TrustLevel = "human" | "delegated";

export type ToolGateDenialCode =
  | "secretary_tool_forbidden"
  | "worker_control_tool_forbidden"
  | "capability_not_mounted"
  | "cross_topic_denied"
  | "scope_forbidden";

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

const DENIAL_CODES = new Set<string>([
  "secretary_tool_forbidden",
  "worker_control_tool_forbidden",
  "capability_not_mounted",
  "cross_topic_denied",
  "scope_forbidden",
]);

const STANDALONE_SWITCH_GUIDANCE = "switch to secretary for cross-topic actions";

export function formatToolGateDenialReason(
  code: ToolGateDenialCode,
  toolName: string,
  detail?: string,
): string {
  switch (code) {
    case "secretary_tool_forbidden":
      return `Secretary cannot execute "${toolName}" directly; dispatch a project Worker with dispatch_worker instead.`;
    case "worker_control_tool_forbidden":
      return `Worker cannot invoke control-plane tool "${toolName}"; use escalate_to_secretary or request_user_decision instead.`;
    case "capability_not_mounted":
      return `Tool "${toolName}" requires a capability pack that is not mounted on this project${detail ? ` (${detail})` : ""}.`;
    case "cross_topic_denied":
      return `Tool "${toolName}" attempted cross-project access outside the bound topic${detail ? ` (${detail})` : ""}.`;
    case "scope_forbidden":
      return `Tool "${toolName}" cannot write outside the current topic scope${detail ? ` (${detail})` : ""}.`;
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
  botId: BotId;
  hop: number;
  tainted?: boolean | undefined;
  sessionKind?: SessionKind | undefined;
  topicId?: string | undefined;
  actorTopicId?: string | null | undefined;
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
}

export interface RoleToolPolicyInput {
  sessionKind: SessionKind;
  toolName: string;
  args: unknown;
  actorTopicId?: string | null | undefined;
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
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

function evaluateStandaloneToolPolicy(
  toolName: string,
  args: unknown,
  actorTopicId: string | null,
  resolveTargetTopicId?: (toolName: string, args: unknown) => string | undefined,
): RoleToolPolicyDecision {
  if (!SECRETARY_TOOL_SET.has(toolName)) {
    return { allowed: false, code: "secretary_tool_forbidden" };
  }
  if (!actorTopicId) {
    return { allowed: true };
  }
  if (toolName === "list_topics") {
    return { allowed: true };
  }
  if (
    toolName === "create_topic" ||
    toolName === "dispatch_worker" ||
    toolName === "steer_worker" ||
    toolName === "stop_worker" ||
    toolName === "get_worker_receipt" ||
    toolName === "manage_schedule"
  ) {
    return {
      allowed: false,
      code: "cross_topic_denied",
      detail: `bound to topic=${actorTopicId}; ${STANDALONE_SWITCH_GUIDANCE}`,
    };
  }
  const explicitTarget = resolveTargetTopicId?.(toolName, args) ?? extractTopicIdFromArgs(args);
  if (toolName === "memory_search") {
    if (explicitTarget !== undefined && explicitTarget !== actorTopicId) {
      return {
        allowed: false,
        code: "cross_topic_denied",
        detail: `actor=${actorTopicId}, target=${explicitTarget}; ${STANDALONE_SWITCH_GUIDANCE}`,
      };
    }
    return { allowed: true };
  }
  if (toolName === "memory_upsert") {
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
): RoleToolPolicyDecision {
  if (SECRETARY_CONTROL_TOOL_SET.has(toolName)) {
    return { allowed: false, code: "worker_control_tool_forbidden" };
  }
  if (toolName === "memory_upsert") {
    const rec = asArgsRecord(args);
    if (rec?.scope === "global") {
      return { allowed: false, code: "scope_forbidden", detail: "global scope" };
    }
    if (typeof rec?.topicId === "string" && rec.topicId !== actorTopicId) {
      return { allowed: false, code: "scope_forbidden", detail: `target ${rec.topicId}` };
    }
  }
  if (!capabilityRegistry) {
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
    });
    if (!access.allowed) {
      return { allowed: false, code: access.code, detail: requiredPack };
    }
  }
  return { allowed: true };
}

export const RoleToolPolicy = Object.freeze({
  evaluate(input: RoleToolPolicyInput): RoleToolPolicyDecision {
    const actorTopicId = input.actorTopicId || null;
    if (input.sessionKind === "secretary") {
      return SECRETARY_TOOL_SET.has(input.toolName)
        ? { allowed: true }
        : { allowed: false, code: "secretary_tool_forbidden" };
    }
    if (input.sessionKind === "standalone") {
      return evaluateStandaloneToolPolicy(
        input.toolName,
        input.args,
        actorTopicId,
        input.resolveTargetTopicId,
      );
    }
    return evaluateWorkerToolPolicy(
      input.toolName,
      input.args,
      actorTopicId,
      input.capabilityRegistry,
      input.resolveTargetTopicId,
    );
  },
});

export type ToolGateDecision =
  | { allowed: true; trustLevel: TrustLevel; idempotencyKey: string }
  | {
      allowed: false;
      code: ToolGateDenialCode;
      reason: string;
      trustLevel: TrustLevel;
      hop: number;
      idempotencyKey: string;
    };

export interface ToolGate {
  readonly trustLevel: TrustLevel;
  evaluate(toolName: string, risk: ToolRisk, args: unknown): ToolGateDecision;
  recordSuccess(toolName: string, risk: ToolRisk, idempotencyKey: string): void;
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
  const trustLevel: TrustLevel = context.hop === 0 ? "human" : "delegated";
  const actorTopicId = context.actorTopicId ?? context.topicId ?? null;
  const sessionKind: SessionKind = context.sessionKind ?? "worker";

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
        botId: context.botId,
        hop: context.hop,
        trustLevel,
        toolName,
        risk,
        decision,
        ...(reason ? { reason } : {}),
      }),
    );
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
        actorTopicId,
        capabilityRegistry: context.capabilityRegistry,
        resolveTargetTopicId: context.resolveTargetTopicId,
      });

      if (!policyDecision.allowed) {
        logDecision(toolName, risk, "deny", policyDecision.code);
        return {
          allowed: false,
          code: policyDecision.code,
          reason: formatToolGateDenialReason(policyDecision.code, toolName, policyDecision.detail),
          trustLevel,
          hop: context.hop,
          idempotencyKey,
        };
      }

      logDecision(toolName, risk, "allow");
      return { allowed: true, trustLevel, idempotencyKey };
    },
    recordSuccess(): void {},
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
              hop: decision.hop,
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
