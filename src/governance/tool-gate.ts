import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { BotId } from "../contracts/index.js";
import type { ToolId } from "../runtime/tools.js";

export type ToolRisk = "read" | "handoff" | "write";
export type TrustLevel = "human" | "delegated";

export type ToolGateDenialCode =
  | "tool_denied_by_policy"
  | "delegated_hop_denied"
  | "tainted_context_denied"
  | "duplicate_tool_call"
  | "approval_required";

export interface ToolGatePolicy {
  deniedTools?: readonly ToolId[];
  deniedToolsByBot?: Readonly<Record<string, readonly ToolId[]>>;
  blockWritesOnDelegatedHop?: boolean;
  delegatedWriteAllowlist?: readonly BotId[];
  maxWriteHop?: number;
  dedupeSideEffects?: boolean;
  isTainted?: (input: {
    threadId: string;
    runId: string;
    botId: BotId;
    hop: number;
    inputText: string;
  }) => boolean;
  requiresApproval?: (input: {
    toolId: ToolId;
    risk: ToolRisk;
    botId: BotId;
    hop: number;
    trustLevel: TrustLevel;
  }) => boolean;
}

export interface ToolGateContext {
  runId: string;
  threadId: string;
  botId: BotId;
  hop: number;
  tainted: boolean;
  policy?: ToolGatePolicy | undefined;
}

export type ToolGateDecision =
  | { allowed: true; trustLevel: TrustLevel; idempotencyKey: string }
  | {
      allowed: false;
      code: ToolGateDenialCode;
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
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
  return `{${entries.join(",")}}`;
}

function computeIdempotencyKey(runId: string, toolName: string, args: unknown): string {
  const digest = createHash("sha256").update(stableJson(args)).digest("hex").slice(0, 16);
  return `${runId}:${toolName}:${digest}`;
}

export function createToolGate(context: ToolGateContext): ToolGate {
  const trustLevel: TrustLevel = context.hop === 0 ? "human" : "delegated";
  const seenKeys = new Set<string>();
  const policy = context.policy;
  const dedupe = Boolean(policy?.dedupeSideEffects);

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
  ): ToolGateDecision => {
    logDecision(toolName, risk, "deny", code);
    return { allowed: false, code, trustLevel, hop: context.hop, idempotencyKey };
  };

  return {
    trustLevel,
    evaluate(toolName: string, risk: ToolRisk, args: unknown): ToolGateDecision {
      const idempotencyKey = computeIdempotencyKey(context.runId, toolName, args);
      const toolId = toolName as ToolId;

      if (
        policy?.deniedTools?.includes(toolId) ||
        policy?.deniedToolsByBot?.[context.botId]?.includes(toolId)
      ) {
        return deny(toolName, risk, "tool_denied_by_policy", idempotencyKey);
      }

      if (context.tainted && risk === "write") {
        return deny(toolName, risk, "tainted_context_denied", idempotencyKey);
      }

      if (risk === "write" && context.hop > 0) {
        const allowlisted = policy?.delegatedWriteAllowlist?.includes(context.botId) ?? false;
        const blockedByDelegatedRule = Boolean(policy?.blockWritesOnDelegatedHop) && !allowlisted;
        const blockedByMaxHop =
          policy?.maxWriteHop !== undefined && context.hop > policy.maxWriteHop && !allowlisted;
        if (blockedByDelegatedRule || blockedByMaxHop) {
          return deny(toolName, risk, "delegated_hop_denied", idempotencyKey);
        }
      }

      if (
        policy?.requiresApproval?.({
          toolId,
          risk,
          botId: context.botId,
          hop: context.hop,
          trustLevel,
        })
      ) {
        return deny(toolName, risk, "approval_required", idempotencyKey);
      }

      if (dedupe && risk !== "read" && seenKeys.has(idempotencyKey)) {
        return deny(toolName, risk, "duplicate_tool_call", idempotencyKey);
      }

      logDecision(toolName, risk, "allow");
      return { allowed: true, trustLevel, idempotencyKey };
    },
    recordSuccess(_toolName: string, risk: ToolRisk, idempotencyKey: string): void {
      if (dedupe && risk !== "read") seenKeys.add(idempotencyKey);
    },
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
