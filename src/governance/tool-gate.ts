import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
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

const DENIAL_CODES = new Set<string>([
  "secretary_tool_forbidden",
  "worker_control_tool_forbidden",
  "capability_not_mounted",
  "cross_topic_denied",
  "scope_forbidden",
]);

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
  capabilityRegistry?: TopicCapabilityRegistry | undefined;
  resolveTargetTopicId?: ((toolName: string, args: unknown) => string | undefined) | undefined;
}

function extractTopicIdFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  if (typeof rec.topicId === "string" && rec.topicId.length > 0) return rec.topicId;
  if (typeof rec.topic_id === "string" && rec.topic_id.length > 0) return rec.topic_id;
  return undefined;
}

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
      hop: context.hop,
      idempotencyKey,
    };
  };

  return {
    trustLevel,
    evaluate(toolName: string, risk: ToolRisk, args: unknown): ToolGateDecision {
      const digest = createHash("sha256").update(stableJson(args)).digest("hex").slice(0, 16);
      const idempotencyKey = `${context.runId}:${toolName}:${digest}`;
      const sessionKind: SessionKind = context.sessionKind ?? "worker";

      if (sessionKind === "secretary" || sessionKind === "standalone") {
        if (!SECRETARY_TOOL_SET.has(toolName)) {
          return deny(toolName, risk, "secretary_tool_forbidden", idempotencyKey);
        }
      } else {
        if (SECRETARY_CONTROL_TOOL_SET.has(toolName)) {
          return deny(toolName, risk, "worker_control_tool_forbidden", idempotencyKey);
        }
        if (toolName === "memory_upsert" && args && typeof args === "object") {
          const rec = args as Record<string, unknown>;
          if (rec.scope === "global") {
            return deny(toolName, risk, "scope_forbidden", idempotencyKey, "global scope");
          }
          if (typeof rec.topicId === "string" && rec.topicId !== context.topicId) {
            return deny(toolName, risk, "scope_forbidden", idempotencyKey, `target ${rec.topicId}`);
          }
        }
        if (context.capabilityRegistry) {
          const requiredPack = context.capabilityRegistry.requiredPackForTool(toolName);
          const explicitTarget =
            context.resolveTargetTopicId?.(toolName, args) ?? extractTopicIdFromArgs(args);
          if (!context.topicId) {
            return deny(
              toolName,
              risk,
              "cross_topic_denied",
              idempotencyKey,
              "missing actor topicId",
            );
          }
          if (explicitTarget !== undefined && explicitTarget !== context.topicId) {
            return deny(
              toolName,
              risk,
              "cross_topic_denied",
              idempotencyKey,
              `actor=${context.topicId}, target=${explicitTarget}`,
            );
          }
          if (requiredPack) {
            const access = context.capabilityRegistry.assertAccess({
              actorTopicId: context.topicId,
              targetTopicId: explicitTarget ?? context.topicId,
              requiredPack,
            });
            if (!access.allowed) {
              return deny(toolName, risk, access.code, idempotencyKey, requiredPack);
            }
          }
        }
      }

      logDecision(toolName, risk, "allow");
      return { allowed: true, trustLevel, idempotencyKey };
    },
    recordSuccess(): void {},
  };
}

export function wrapToolsWithGate(
  tools: readonly AgentTool[],
  gate: ToolGate,
  riskOf: (toolName: string) => ToolRisk,
): AgentTool[] {
  return tools.map((tool) => ({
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
          content: [{ type: "text", text: JSON.stringify(payload) }],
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
  }));
}
