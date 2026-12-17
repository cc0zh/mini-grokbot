import { z } from "zod";

export const capabilityPackIdSchema = z.enum([
  "topic_memory",
  "web_search_fetch",
  "project_fs",
  "project_exec",
]);
export type CapabilityPackId = z.infer<typeof capabilityPackIdSchema>;
export const CAPABILITY_PACK_IDS = capabilityPackIdSchema.options;

export const agentTypeSchema = z.enum(["general", "scout", "worker", "reviewer", "tester"]);
export type AgentType = z.infer<typeof agentTypeSchema>;

export const snapshotSandboxModeSchema = z.enum(["readonly_shared", "cow_isolated"]);
export type SnapshotSandboxMode = z.infer<typeof snapshotSandboxModeSchema>;
