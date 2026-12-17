import { z } from "zod";
import {
  agentTypeSchema,
  capabilityPackIdSchema,
  snapshotSandboxModeSchema,
} from "./agent-primitives.js";
import { skillNameListSchema } from "./skill-protocol.js";
import { checkpointFileChangeSchema, snapshotStatusSchema } from "./workspace-protocol.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));
const safeText = z.string().refine((text) => !text.includes("\0"));

export const MAX_WORKFLOW_NODES = 24;
export const MAX_FORK_BRANCHES = 6;
export const MAX_LOOP_BOUNCES = 5;
export const SESSION_SLOT_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const BRANCH_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
export const WORKFLOW_PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const workflowPresetIdSchema = z
  .string()
  .regex(WORKFLOW_PRESET_ID_RE, "presetId must match /^[a-z0-9][a-z0-9_-]{0,63}$/");

export const workflowTriggerSourceSchema = z.enum(["manual", "secretary", "schedule"]);
export const workflowPresetSourceSchema = z.enum(["builtin", "project", "global"]);

export const workflowRunStatusSchema = z.enum([
  "running",
  "waiting_human",
  "completed",
  "dropped",
  "failed",
  "cancelled",
]);

export const workflowNodeKindSchema = z.enum(["task", "verify_gate", "join"]);
export const workflowEdgeKindSchema = z.enum(["next", "fork", "loop"]);
export const workflowVerifyGateOnFailSchema = z.enum(["loop", "silent_drop", "escalate"]);
export const workflowJoinModeSchema = z.enum([
  "auto_disjoint_merge",
  "human_compare_pick",
  "single_review_promote",
  "silent_drop_if_unverified",
]);
export const workflowWaitPolicySchema = z.enum(["all_settled"]);
export const workflowLoopConditionSchema = z.enum(["gate_failed", "review_rejected"]);
export const workflowNodeStatusSchema = z.enum([
  "pending",
  "running",
  "passed",
  "failed",
  "waiting_human",
  "dropped",
  "skipped",
  "cancelled",
]);

export const workflowSessionSlotSchema = z
  .string()
  .regex(SESSION_SLOT_RE, "sessionSlot must match /^[a-z][a-z0-9_-]{0,31}$/");

export const workflowBranchKeySchema = z
  .string()
  .regex(BRANCH_KEY_RE, "branchKey must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/");

export const workflowNodeTitleSchema = z
  .string()
  .trim()
  .refine((text) => [...text].length >= 2 && [...text].length <= 16 && !text.includes("\0"), {
    message: "workflow node title must be 2 to 16 characters without NUL",
  });

export const workflowVerifyGatePredicateSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("script_exit_zero"),
    command: nonblankText,
    args: z.array(safeText).optional(),
    timeoutMs: z.int().min(1000).max(60_000).optional(),
  }),
  z.strictObject({
    kind: z.literal("files_exist"),
    paths: z.array(nonblankText).min(1).max(32),
  }),
  z.strictObject({
    kind: z.literal("receipt_status"),
  }),
]);

export const workflowTaskNodeSchema = z.strictObject({
  kind: z.literal("task"),
  nodeId: id,
  title: workflowNodeTitleSchema,
  agentType: agentTypeSchema.default("worker"),
  promptTemplate: nonblankText,
  capabilityPacks: z.array(capabilityPackIdSchema).optional(),
  sandboxMode: snapshotSandboxModeSchema.optional(),
  sessionSlot: workflowSessionSlotSchema.optional(),
  writeScope: z.array(nonblankText).max(32).optional(),
  skills: skillNameListSchema.optional(),
});

export const workflowVerifyGateNodeSchema = z.strictObject({
  kind: z.literal("verify_gate"),
  nodeId: id,
  title: workflowNodeTitleSchema,
  gate: workflowVerifyGatePredicateSchema,
  onFail: workflowVerifyGateOnFailSchema.default("escalate"),
});

export const workflowJoinNodeSchema = z.strictObject({
  kind: z.literal("join"),
  nodeId: id,
  title: workflowNodeTitleSchema,
  joinMode: workflowJoinModeSchema,
  waitPolicy: workflowWaitPolicySchema.default("all_settled"),
});

export const workflowNodeSchema = z.discriminatedUnion("kind", [
  workflowTaskNodeSchema,
  workflowVerifyGateNodeSchema,
  workflowJoinNodeSchema,
]);

export const workflowForkBranchSchema = z.strictObject({
  branchKey: workflowBranchKeySchema,
  label: workflowNodeTitleSchema,
  targetNodeId: id,
  promptOverride: safeText.optional(),
});

export const workflowNextEdgeSchema = z.strictObject({
  kind: z.literal("next"),
  edgeId: id,
  fromNodeId: id,
  toNodeId: id,
});

export const workflowForkEdgeSchema = z.strictObject({
  kind: z.literal("fork"),
  edgeId: id,
  fromNodeId: id,
  branches: z.array(workflowForkBranchSchema).min(2).max(MAX_FORK_BRANCHES),
});

export const workflowLoopEdgeSchema = z.strictObject({
  kind: z.literal("loop"),
  edgeId: id,
  fromNodeId: id,
  toNodeId: id,
  maxBounces: z.int().min(1).max(MAX_LOOP_BOUNCES),
  onCondition: workflowLoopConditionSchema.optional(),
});

export const workflowEdgeSchema = z.discriminatedUnion("kind", [
  workflowNextEdgeSchema,
  workflowForkEdgeSchema,
  workflowLoopEdgeSchema,
]);

export const workflowBlueprintSchema = z.strictObject({
  id: id.optional(),
  title: nonblankText.refine((text) => [...text].length <= 80, {
    message: "workflow blueprint title must be at most 80 characters",
  }),
  entryNodeId: id,
  autoPromoteOnVerify: z.boolean().default(false),
  nodes: z.array(workflowNodeSchema).min(1).max(MAX_WORKFLOW_NODES),
  edges: z.array(workflowEdgeSchema),
});

export const workflowNodeRuntimeStateSchema = z.strictObject({
  nodeId: id,
  branchKey: nonblankText.default("main"),
  status: workflowNodeStatusSchema,
  snapshotId: id.nullable().default(null),
  workerSessionId: id.nullable().default(null),
  verifyReceiptId: id.nullable().default(null),
  verifySummary: safeText.default(""),
  verifyStdout: safeText.default(""),
  verifyStderr: safeText.default(""),
  errorMessage: safeText.nullable().default(null),
  bounceCount: z.int().nonnegative().default(0),
  subagentCount: z.int().nonnegative().default(0),
  startedAt: timestamp.nullable().default(null),
  endedAt: timestamp.nullable().default(null),
  updatedAt: timestamp,
});

export const workflowBranchCompareItemSchema = z.strictObject({
  branchKey: nonblankText,
  label: nonblankText,
  snapshotId: id,
  status: snapshotStatusSchema,
  verifyStatus: z.enum(["pending", "passed", "failed", "skipped"]).default("pending"),
  verifyReceiptId: id.nullable().default(null),
  verifySummary: safeText.default(""),
  changedFilesCount: z.int().nonnegative().default(0),
  linesAdded: z.int().nonnegative().default(0),
  linesDeleted: z.int().nonnegative().default(0),
  durationMs: z.int().nonnegative().default(0),
  writeSet: z.array(checkpointFileChangeSchema).default([]),
});

export const workflowDerivedFromSchema = z.strictObject({
  snapshotId: id,
  branchKey: nonblankText,
  workflowRunId: id.nullable().default(null),
});

export const workflowRunSummarySchema = z.strictObject({
  id,
  topicId: id,
  rootSnapshotId: id,
  derivedFrom: workflowDerivedFromSchema.nullable().default(null),
  presetId: workflowPresetIdSchema.nullable().default(null),
  presetSource: workflowPresetSourceSchema.default("builtin"),
  triggerSource: workflowTriggerSourceSchema.default("manual"),
  scheduleId: id.nullable().default(null),
  stoppedByUser: z.boolean().default(false),
  title: nonblankText,
  status: workflowRunStatusSchema,
  blueprint: workflowBlueprintSchema,
  nodeStates: z.record(z.string().min(1), workflowNodeRuntimeStateSchema).default({}),
  edgeBounces: z.record(z.string().min(1), z.int().nonnegative()).default({}),
  branches: z.array(workflowBranchCompareItemSchema).default([]),
  mergedCheckpointId: id.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const deskListWorkflowsResponseSchema = z.strictObject({
  workflowRuns: z.array(workflowRunSummarySchema),
});

export const deskWorkflowActionResponseSchema = z.strictObject({
  workflowRun: workflowRunSummarySchema,
  checkpointId: id.nullable().optional(),
  backupCheckpointId: id.nullable().optional(),
});

export type WorkflowDerivedFrom = z.infer<typeof workflowDerivedFromSchema>;
export type WorkflowPresetId = z.infer<typeof workflowPresetIdSchema>;
export type WorkflowTriggerSource = z.infer<typeof workflowTriggerSourceSchema>;
export type WorkflowPresetSource = z.infer<typeof workflowPresetSourceSchema>;
export type WorkflowRunStatus = z.infer<typeof workflowRunStatusSchema>;
export type WorkflowNodeKind = z.infer<typeof workflowNodeKindSchema>;
export type WorkflowEdgeKind = z.infer<typeof workflowEdgeKindSchema>;
export type WorkflowVerifyGateOnFail = z.infer<typeof workflowVerifyGateOnFailSchema>;
export type WorkflowJoinMode = z.infer<typeof workflowJoinModeSchema>;
export type WorkflowWaitPolicy = z.infer<typeof workflowWaitPolicySchema>;
export type WorkflowLoopCondition = z.infer<typeof workflowLoopConditionSchema>;
export type WorkflowNodeStatus = z.infer<typeof workflowNodeStatusSchema>;
export type WorkflowVerifyGatePredicate = z.infer<typeof workflowVerifyGatePredicateSchema>;
export type WorkflowTaskNode = z.infer<typeof workflowTaskNodeSchema>;
export type WorkflowVerifyGateNode = z.infer<typeof workflowVerifyGateNodeSchema>;
export type WorkflowJoinNode = z.infer<typeof workflowJoinNodeSchema>;
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;
export type WorkflowForkBranch = z.infer<typeof workflowForkBranchSchema>;
export type WorkflowNextEdge = z.infer<typeof workflowNextEdgeSchema>;
export type WorkflowForkEdge = z.infer<typeof workflowForkEdgeSchema>;
export type WorkflowLoopEdge = z.infer<typeof workflowLoopEdgeSchema>;
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;
export type WorkflowBlueprint = z.infer<typeof workflowBlueprintSchema>;
export type WorkflowNodeRuntimeState = z.infer<typeof workflowNodeRuntimeStateSchema>;
export type WorkflowBranchCompareItem = z.infer<typeof workflowBranchCompareItemSchema>;
export type WorkflowRunSummary = z.infer<typeof workflowRunSummarySchema>;
export type DeskListWorkflowsResponse = z.infer<typeof deskListWorkflowsResponseSchema>;
export type DeskWorkflowActionResponse = z.infer<typeof deskWorkflowActionResponseSchema>;
