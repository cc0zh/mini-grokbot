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
        "Search summaries, read full topic/global experiences, and record active topic experiences.",
      tools: Object.freeze(["memory_search", "memory_read", "memory_upsert"] as const),
      topicScoped: true,
    }),
    web_search_fetch: Object.freeze({
      id: "web_search_fetch",
      description: "Search the web and fetch page contents within the topic's execution sandbox.",
      tools: Object.freeze(["web_search", "web_fetch"] as const),
      topicScoped: true,
    }),
    project_fs: Object.freeze({
      id: "project_fs",
      description:
        "List, find, search, read, edit, and write files inside the bound project folder (excluding .desk metadata).",
      tools: Object.freeze([
        "list_project_files",
        "read_project_file",
        "write_project_file",
        "edit_project_file",
        "grep_project_files",
        "find_project_files",
      ] as const),
      topicScoped: true,
    }),
    project_exec: Object.freeze({
      id: "project_exec",
      description: "Run data processing scripts inside the bound project folder.",
      tools: Object.freeze(["run_project_script"] as const),
      topicScoped: true,
    }),
  });

export const TOOL_CAPABILITY_PACK: Readonly<Partial<Record<WorkerToolId, CapabilityPackId>>> =
  Object.freeze({
    memory_search: "topic_memory",
    memory_read: "topic_memory",
    memory_upsert: "topic_memory",
    web_search: "web_search_fetch",
    web_fetch: "web_search_fetch",
    list_project_files: "project_fs",
    read_project_file: "project_fs",
    write_project_file: "project_fs",
    edit_project_file: "project_fs",
    grep_project_files: "project_fs",
    find_project_files: "project_fs",
    run_project_script: "project_exec",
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
      if (!tools.includes("update_task_progress")) {
        tools.push("update_task_progress");
      }
      if (!tools.includes("request_user_decision")) {
        tools.push("request_user_decision");
      }
      if (!tools.includes("escalate_to_secretary")) {
        tools.push("escalate_to_secretary");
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
