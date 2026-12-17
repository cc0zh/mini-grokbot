import {
  type AgentType,
  CAPABILITY_PACK_CATALOG,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
} from "../contracts/agent-primitives.js";
import type { SessionKind } from "../contracts/session-state.js";
import {
  isToolAllowedAtDepth,
  TOOL_CATALOG,
  type ToolCatalogEntry,
  WORKER_BUILTIN_TOOL_IDS,
  type WorkerToolId,
} from "../contracts/tool-catalog.js";
import type { SnapshotSandboxMode } from "../contracts/workspace-schemas.js";

export interface CapabilityPackDefinition {
  readonly id: CapabilityPackId;
  readonly description: string;
  readonly tools: readonly WorkerToolId[];
  readonly topicScoped: true;
}

const catalogEntries = Object.values(TOOL_CATALOG) as readonly ToolCatalogEntry[];

export const CAPABILITY_PACKS: Readonly<Record<CapabilityPackId, CapabilityPackDefinition>> =
  Object.freeze(
    Object.fromEntries(
      CAPABILITY_PACK_IDS.map((packId) => {
        const meta = CAPABILITY_PACK_CATALOG[packId];
        const tools = Object.freeze(
          catalogEntries
            .filter((entry) => entry.capabilityPack === packId)
            .map((entry) => entry.id as WorkerToolId),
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

export const TOOL_CAPABILITY_PACK: Readonly<Partial<Record<WorkerToolId, CapabilityPackId>>> =
  Object.freeze(
    Object.fromEntries(
      catalogEntries
        .filter((entry) => entry.capabilityPack !== undefined)
        .map((entry) => [entry.id, entry.capabilityPack]),
    ) as Partial<Record<WorkerToolId, CapabilityPackId>>,
  );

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
  listPacks(): readonly CapabilityPackDefinition[];
  getPack(packId: CapabilityPackId): CapabilityPackDefinition;
  requiredPackForTool(toolName: string): CapabilityPackId | undefined;
  resolveTopicPacks(topicId: string): readonly CapabilityPackId[];
  resolveAllowedWorkerTools(
    topicId: string,
    options?: WorkerToolResolutionOptions,
  ): readonly WorkerToolId[];
  assertAccess(input: {
    actorTopicId: string;
    targetTopicId: string;
    requiredPack: CapabilityPackId;
    allowedPacks?: readonly CapabilityPackId[] | null | undefined;
  }): TopicAccessDecision;
}

function isToolPermittedByOptions(
  toolName: WorkerToolId,
  options?: WorkerToolResolutionOptions,
): boolean {
  const entry: ToolCatalogEntry = TOOL_CATALOG[toolName];
  if (
    entry.coworkerOnly === true &&
    options?.sessionKind !== undefined &&
    options.sessionKind !== "coworker"
  ) {
    return false;
  }
  if (options?.callerDepth !== undefined && !isToolAllowedAtDepth(toolName, options.callerDepth)) {
    return false;
  }
  if (options?.sandboxMode === "readonly_shared" && entry.risk === "write") {
    return false;
  }
  if (options?.workflowRunId && entry.forbidInWorkflowNode === true) {
    return false;
  }
  if (
    options?.agentType !== undefined &&
    entry.allowedAgentTypes !== undefined &&
    !entry.allowedAgentTypes.includes(options.agentType)
  ) {
    return false;
  }
  return true;
}

export function createTopicCapabilityRegistry(
  getTopicPackIds: (topicId: string) => readonly CapabilityPackId[],
): TopicCapabilityRegistry {
  return {
    listPacks: () => Object.values(CAPABILITY_PACKS),
    getPack: (packId) => CAPABILITY_PACKS[packId],
    requiredPackForTool: (toolName) =>
      Object.hasOwn(TOOL_CAPABILITY_PACK, toolName)
        ? TOOL_CAPABILITY_PACK[toolName as WorkerToolId]
        : undefined,
    resolveTopicPacks: (topicId) => getTopicPackIds(topicId),
    resolveAllowedWorkerTools(topicId, options) {
      const mounted = getTopicPackIds(topicId);
      const allowedSet =
        options?.allowedPacks != null ? new Set<CapabilityPackId>(options.allowedPacks) : null;
      const effectivePacks = allowedSet
        ? mounted.filter((packId) => allowedSet.has(packId))
        : mounted;
      const tools: WorkerToolId[] = [];
      for (const packId of effectivePacks) {
        const pack = CAPABILITY_PACKS[packId];
        if (!pack) continue;
        for (const tool of pack.tools) {
          if (!tools.includes(tool) && isToolPermittedByOptions(tool, options)) {
            tools.push(tool);
          }
        }
      }
      for (const builtInTool of WORKER_BUILTIN_TOOL_IDS) {
        if (!tools.includes(builtInTool) && isToolPermittedByOptions(builtInTool, options)) {
          tools.push(builtInTool);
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
