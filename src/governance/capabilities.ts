import {
  CAPABILITY_PACK_CATALOG,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
  TOOL_CATALOG,
  type ToolCatalogEntry,
  WORKER_BUILTIN_TOOL_IDS,
  type WorkerToolId,
} from "../contracts/index.js";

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

export interface TopicCapabilityRegistry {
  listPacks(): readonly CapabilityPackDefinition[];
  getPack(packId: CapabilityPackId): CapabilityPackDefinition;
  requiredPackForTool(toolName: string): CapabilityPackId | undefined;
  resolveTopicPacks(topicId: string): readonly CapabilityPackId[];
  resolveAllowedWorkerTools(topicId: string): readonly WorkerToolId[];
  assertAccess(input: {
    actorTopicId: string;
    targetTopicId: string;
    requiredPack: CapabilityPackId;
  }): TopicAccessDecision;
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
    resolveAllowedWorkerTools(topicId) {
      const mounted = getTopicPackIds(topicId);
      const tools: WorkerToolId[] = [];
      for (const packId of mounted) {
        const pack = CAPABILITY_PACKS[packId];
        if (!pack) continue;
        for (const tool of pack.tools) {
          if (!tools.includes(tool)) tools.push(tool);
        }
      }
      for (const builtInTool of WORKER_BUILTIN_TOOL_IDS) {
        if (!tools.includes(builtInTool)) tools.push(builtInTool);
      }
      return tools;
    },
    assertAccess({ actorTopicId, targetTopicId, requiredPack }) {
      if (!actorTopicId || !targetTopicId || actorTopicId !== targetTopicId) {
        return { allowed: false, code: "cross_topic_denied" };
      }
      const mounted = getTopicPackIds(actorTopicId);
      if (!mounted.includes(requiredPack)) {
        return { allowed: false, code: "capability_not_mounted" };
      }
      return { allowed: true };
    },
  };
}
