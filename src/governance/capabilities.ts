import {
  type AgentType,
  CAPABILITY_PACK_CATALOG,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
} from "../contracts/agent-primitives.js";
import type { SessionKind } from "../contracts/session-state.js";
import {
  EMPTY_TOOL_POLICY_VIEW,
  type ToolDescriptor,
  type ToolPolicyRegistryView,
} from "../contracts/tool-spec.js";
import type { SnapshotSandboxMode } from "../contracts/workspace-schemas.js";

export interface CapabilityPackDefinition {
  readonly id: CapabilityPackId;
  readonly description: string;
  readonly tools: readonly string[];
  readonly topicScoped: true;
}

export type TopicAccessDecision =
  | { allowed: true }
  | { allowed: false; code: "cross_topic_denied" | "capability_not_mounted" };

export interface WorkerToolResolutionOptions {
  readonly sessionKind?: SessionKind | undefined;
  readonly sandboxMode?: SnapshotSandboxMode | undefined;
  readonly callerDepth?: number | undefined;
  readonly allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  readonly agentType?: AgentType | undefined;
  readonly workflowRunId?: string | null | undefined;
}

export interface TopicCapabilityRegistry {
  readonly policyView: ToolPolicyRegistryView;
  listPacks(): readonly CapabilityPackDefinition[];
  getPack(packId: CapabilityPackId): CapabilityPackDefinition;
  requiredPackForTool(toolName: string): CapabilityPackId | undefined;
  resolveTopicPacks(topicId: string): readonly CapabilityPackId[];
  resolveAllowedWorkerTools(
    topicId: string,
    options?: WorkerToolResolutionOptions,
  ): readonly string[];
  assertAccess(input: {
    actorTopicId: string;
    targetTopicId: string;
    requiredPack: CapabilityPackId;
    allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  }): TopicAccessDecision;
}

function isToolPermittedByOptions(
  policyView: ToolPolicyRegistryView,
  entry: ToolDescriptor,
  opt?: WorkerToolResolutionOptions,
): boolean {
  if (entry.coworkerOnly && opt?.sessionKind !== undefined && opt.sessionKind !== "coworker")
    return false;
  if (opt?.callerDepth !== undefined && !policyView.isAllowedAtDepth(entry.id, opt.callerDepth))
    return false;
  if (opt?.sandboxMode === "readonly_shared" && entry.risk === "write") return false;
  if (opt?.workflowRunId && entry.forbidInWorkflowNode) return false;
  if (opt?.agentType && entry.allowedAgentTypes && !entry.allowedAgentTypes.includes(opt.agentType))
    return false;
  return true;
}

export function createTopicCapabilityRegistry(
  getTopicPackIds: (topicId: string) => readonly CapabilityPackId[],
  policyView: ToolPolicyRegistryView = EMPTY_TOOL_POLICY_VIEW,
): TopicCapabilityRegistry {
  const packs = Object.freeze(
    Object.fromEntries(
      CAPABILITY_PACK_IDS.map((packId) => {
        const meta = CAPABILITY_PACK_CATALOG[packId];
        const tools = Object.freeze(
          policyView.descriptors
            .filter((entry) => entry.capabilityPack === packId)
            .map((entry) => entry.id),
        );
        return [
          packId,
          Object.freeze({
            id: meta.id,
            description: meta.description,
            tools,
            topicScoped: true as const,
          }),
        ];
      }),
    ) as Record<CapabilityPackId, CapabilityPackDefinition>,
  );

  const toolPackMap = new Map<string, CapabilityPackId>();
  for (const entry of policyView.descriptors) {
    if (entry.capabilityPack !== undefined) {
      toolPackMap.set(entry.id, entry.capabilityPack);
    }
  }

  return {
    policyView,
    listPacks: () => Object.values(packs),
    getPack: (packId) => packs[packId],
    requiredPackForTool: (toolName) => toolPackMap.get(toolName),
    resolveTopicPacks: (topicId) => getTopicPackIds(topicId),
    resolveAllowedWorkerTools(topicId, options) {
      const mounted = getTopicPackIds(topicId);
      const allowedSet =
        options?.allowedPacks != null ? new Set<CapabilityPackId>(options.allowedPacks) : null;
      const effectivePacks = allowedSet ? mounted.filter((p) => allowedSet.has(p)) : mounted;
      const tools: string[] = [];
      for (const packId of effectivePacks) {
        const pack = packs[packId];
        if (!pack) continue;
        for (const toolId of pack.tools) {
          const entry = policyView.get(toolId);
          if (
            entry &&
            !tools.includes(toolId) &&
            isToolPermittedByOptions(policyView, entry, options)
          ) {
            tools.push(toolId);
          }
        }
      }
      for (const builtInId of policyView.workerBuiltInToolIds) {
        const entry = policyView.get(builtInId);
        if (
          entry &&
          !tools.includes(builtInId) &&
          isToolPermittedByOptions(policyView, entry, options)
        ) {
          tools.push(builtInId);
        }
      }
      return tools;
    },
    assertAccess({ actorTopicId, targetTopicId, requiredPack, allowedPacks }) {
      if (!actorTopicId || !targetTopicId || actorTopicId !== targetTopicId) {
        return { allowed: false, code: "cross_topic_denied" };
      }
      const mounted = getTopicPackIds(actorTopicId);
      if (!mounted.includes(requiredPack)) {
        return { allowed: false, code: "capability_not_mounted" };
      }
      if (allowedPacks != null && !allowedPacks.includes(requiredPack)) {
        return { allowed: false, code: "capability_not_mounted" };
      }
      return { allowed: true };
    },
  };
}
