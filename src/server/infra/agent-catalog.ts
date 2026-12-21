import {
  type AgentType,
  agentTypeSchema,
  type CapabilityPackId,
} from "../../shared/agent-primitives.js";

export const AGENT_TYPE_IDS = agentTypeSchema.options;
export const MAX_ACTIVE_COWORKERS = 5;
export const MAX_CALLER_DEPTH = 2;

export function isReadOnlyAgentType(agentType: AgentType | undefined) {
  return agentType === "scout" || agentType === "reviewer";
}

export function resolveSubagentRole(input: {
  agentType?: AgentType | undefined;
  mode?: "scout" | "subworker" | undefined;
  wait?: boolean | undefined;
}) {
  const raw = input.agentType ?? (input.mode === "subworker" ? "worker" : "scout");
  const agentType = raw === "general" ? "worker" : raw;
  const readOnly = isReadOnlyAgentType(agentType);
  return {
    agentType,
    mode: input.mode ?? (readOnly ? "scout" : "subworker"),
    wait: input.wait ?? readOnly,
  } as const;
}

export const TESTER_DEFAULT_WRITE_SCOPE = Object.freeze([
  "**/*.test.*",
  "**/*.spec.*",
  "test/**",
  "tests/**",
  "scripts/verify/**",
] as const);

interface CapabilityPackCatalogEntry {
  readonly id: CapabilityPackId;
  readonly label: string;
  readonly description: string;
  readonly topicScoped: true;
}

export const CAPABILITY_PACK_CATALOG: Readonly<
  Record<CapabilityPackId, CapabilityPackCatalogEntry>
> = Object.freeze({
  topic_memory: Object.freeze({
    id: "topic_memory",
    label: "记忆能力包",
    description:
      "Search summaries, read full topic/global experiences, and record active topic experiences.",
    topicScoped: true,
  }),
  web_search_fetch: Object.freeze({
    id: "web_search_fetch",
    label: "联网检索",
    description: "Search the web and fetch page contents within the topic's execution sandbox.",
    topicScoped: true,
  }),
  project_fs: Object.freeze({
    id: "project_fs",
    label: "项目文件",
    description:
      "List, find, search, read, edit, and write files inside the bound project folder (excluding .desk metadata).",
    topicScoped: true,
  }),
  project_exec: Object.freeze({
    id: "project_exec",
    label: "脚本执行",
    description:
      "Run commands inside the bound project folder with shell: false (direct argv; shell operators | & ; < > $() and cmd/powershell/bash are forbidden). Supports optional workspace-relative cwd.",
    topicScoped: true,
  }),
});
