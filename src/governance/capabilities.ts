import type { CapabilityPackId, WorkerToolId } from "../contracts/index.js";

export interface CapabilityPackDefinition {
  readonly id: CapabilityPackId;
  readonly description: string;
  readonly tools: readonly WorkerToolId[];
  readonly topicScoped: true;
}

export const V1_CAPABILITY_PACKS: Readonly<Record<CapabilityPackId, CapabilityPackDefinition>> =
  Object.freeze({
    topic_memory: Object.freeze({
      id: "topic_memory",
      description:
        "Read and write the active topic's isolated memory document and private bot memory.",
      tools: Object.freeze(["read_topic_memory", "write_memory"] as const),
      topicScoped: true,
    }),
    web_search_fetch: Object.freeze({
      id: "web_search_fetch",
      description: "Search the web and fetch page contents within the topic's execution sandbox.",
      tools: Object.freeze(["web_search", "web_fetch"] as const),
      topicScoped: true,
    }),
    topic_page_rw: Object.freeze({
      id: "topic_page_rw",
      description:
        "Read and perform block-level in-place updates on pages owned by the active topic.",
      tools: Object.freeze(["read_page", "write_page"] as const),
      topicScoped: true,
    }),
  });

export const TOOL_CAPABILITY_PACK: Readonly<Partial<Record<WorkerToolId, CapabilityPackId>>> =
  Object.freeze({
    read_topic_memory: "topic_memory",
    write_memory: "topic_memory",
    web_search: "web_search_fetch",
    web_fetch: "web_search_fetch",
    read_page: "topic_page_rw",
    write_page: "topic_page_rw",
  });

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

/**
 * Creates a topic-scoped capability registry backed by a caller-supplied pack lookup.
 * Enforces topic isolation first, then checks whether the required capability pack is mounted.
 */
export function createTopicCapabilityRegistry(
  getTopicPackIds: (topicId: string) => readonly CapabilityPackId[],
): TopicCapabilityRegistry {
  return {
    listPacks: () => Object.values(V1_CAPABILITY_PACKS),
    getPack: (packId) => V1_CAPABILITY_PACKS[packId],
    requiredPackForTool: (toolName) =>
      Object.hasOwn(TOOL_CAPABILITY_PACK, toolName)
        ? TOOL_CAPABILITY_PACK[toolName as WorkerToolId]
        : undefined,
    resolveTopicPacks: (topicId) => getTopicPackIds(topicId),
    resolveAllowedWorkerTools(topicId) {
      const mounted = getTopicPackIds(topicId);
      const tools: WorkerToolId[] = [];
      for (const packId of mounted) {
        const pack = V1_CAPABILITY_PACKS[packId];
        if (!pack) continue;
        for (const tool of pack.tools) {
          if (!tools.includes(tool)) tools.push(tool);
        }
      }
      if (!tools.includes("request_user_decision")) {
        tools.push("request_user_decision");
      }
      if (!tools.includes("escalate_to_secretary")) {
        tools.push("escalate_to_secretary");
      }
      for (const surfaceTool of [
        "record_topic_decision",
        "upsert_topic_track",
        "upsert_topic_claim",
      ] as const) {
        if (!tools.includes(surfaceTool)) {
          tools.push(surfaceTool);
        }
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
