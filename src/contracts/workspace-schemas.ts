import { z } from "zod";
import { agentTypeSchema, type CapabilityPackId } from "./agent-primitives.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));
const safeText = z.string().refine((text) => !text.includes("\0"));

export const taskLifecycleModeSchema = z.enum(["ephemeral", "long_running"]);
export const taskTodoStatusSchema = z.enum(["pending", "in_progress", "done"]);

export const taskTodoSchema = z.strictObject({
  id,
  text: nonblankText,
  status: taskTodoStatusSchema,
});

export const todoWriteInputStatusSchema = z.enum(["pending", "in_progress", "done", "completed"]);

export const todoWriteInputItemSchema = z.strictObject({
  id: z.string().optional(),
  text: z.string(),
  status: todoWriteInputStatusSchema,
});

export const todoWriteInputSchema = z.strictObject({
  todos: z.array(todoWriteInputItemSchema),
});
export type TodoWriteInput = z.infer<typeof todoWriteInputSchema>;

export interface TodoWriteResult {
  readonly ok: boolean;
  readonly todos: readonly z.infer<typeof taskTodoSchema>[];
  readonly summary: string;
  readonly code?: string | undefined;
}

export const taskStageVisitStatusSchema = z.enum(["active", "passed", "bounced", "done"]);

export const taskStageVisitSchema = z.strictObject({
  stage: nonblankText,
  enteredAt: timestamp,
  status: taskStageVisitStatusSchema,
  checkpointId: id.nullable().default(null),
  note: safeText.max(300).optional(),
});

export const taskRewoundMessageGroupSchema = z.strictObject({
  checkpointId: id,
  anchorMessageId: id.nullable().default(null),
  excludedMessageIds: z.array(id),
});

export const rewindThreadCutSchema = z.strictObject({
  threadId: id,
  anchorMessageId: id.nullable(),
  keptMessageIds: z.array(id),
  excludedMessageIds: z.array(id),
  snippets: z.array(z.string()),
});

export const taskMetaSchema = z.strictObject({
  taskId: id,
  lifecycleMode: taskLifecycleModeSchema,
  stage: nonblankText.nullable(),
  stageHistory: z.array(taskStageVisitSchema),
  bounceCount: z.int().nonnegative(),
  todos: z.array(taskTodoSchema),
  originSessionId: id.nullable(),
  originMessageId: id.nullable(),
  originText: safeText,
  activeExecCount: z.int().nonnegative(),
  lastHeartbeatAt: timestamp,
  undeliveredCompletion: z.boolean(),
  rewoundMessageGroups: z.array(taskRewoundMessageGroupSchema).default([]),
  updatedAt: timestamp,
});

export const rewindCheckpointModeSchema = z.enum(["files_only", "files_and_context", "full"]);

export const checkpointKindSchema = z.enum(["task_complete", "manual", "rewind_backup", "rewind"]);

export const checkpointFileChangeKindSchema = z.enum(["added", "modified", "deleted"]);

export const checkpointFileChangeSchema = z.strictObject({
  path: nonblankText,
  change: checkpointFileChangeKindSchema,
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
  sizeBytes: z.int().nonnegative(),
});

export const checkpointSchema = z.strictObject({
  id,
  topicId: id,
  taskId: id.nullable(),
  parentSessionId: id.nullable(),
  originMessageId: id.nullable(),
  stage: nonblankText.nullable(),
  kind: checkpointKindSchema,
  intentSummary: nonblankText,
  decisionNotes: safeText,
  files: z.array(checkpointFileChangeSchema),
  transcriptRelPath: z.string().nullable(),
  createdAt: timestamp,
});

export const fileExplainEntrySchema = z.strictObject({
  checkpointId: id,
  createdAt: timestamp,
  stage: nonblankText.nullable(),
  kind: checkpointKindSchema,
  taskId: id.nullable(),
  parentSessionId: id.nullable(),
  originMessageId: id.nullable(),
  originText: safeText,
  intentSummary: nonblankText,
  decisionNotes: safeText,
  change: checkpointFileChangeKindSchema,
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
});

export const workspaceEntrySchema = z.strictObject({
  path: nonblankText,
  name: nonblankText,
  kind: z.enum(["file", "dir"]),
  size: z.int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  ext: z.string(),
});

export const workspacePreviewSchema = z.discriminatedUnion("previewKind", [
  z.strictObject({
    previewKind: z.literal("markdown"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("text"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("json"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("csv"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    rows: z.array(z.array(z.string())),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("image"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    rawUrl: nonblankText,
  }),
  z.strictObject({
    previewKind: z.literal("html"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    rawUrl: nonblankText,
  }),
  z.strictObject({
    previewKind: z.literal("binary"),
    path: nonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
  }),
]);

export const stageLoopStatusBucketSchema = z.enum([
  "waiting_user",
  "in_progress",
  "bounced",
  "done",
]);

export const stageLoopNodeNoteSchema = z.strictObject({
  at: timestamp,
  status: taskStageVisitStatusSchema,
  note: z.string(),
});

export const stageLoopReviewStateSchema = z.enum([
  "none",
  "pending_review",
  "approved",
  "rejected",
]);

export const stageLoopNodeSchema = z.strictObject({
  stage: nonblankText,
  status: z.enum(["passed", "active", "bounced", "done"]),
  visitedCount: z.int().positive(),
  bounceCount: z.int().nonnegative(),
  lastEnteredAt: timestamp,
  checkpointId: id.nullable(),
  intentSummary: z.string().nullable(),
  decisionNotes: z.string().nullable(),
  linkedFiles: z.array(z.string()),
  notes: z.array(stageLoopNodeNoteSchema).default([]),
});

export const stageSubagentModeSchema = z.enum(["scout", "subworker"]);

export const deskTurnToolReceiptSchema = z.strictObject({
  receiptId: id,
  runId: id,
  seq: z.int().positive(),
  toolName: nonblankText,
  argsSummary: safeText,
  argsJson: safeText,
  ok: z.boolean(),
  durationMs: z.int().nonnegative(),
  byteLen: z.int().nonnegative(),
  lineCount: z.int().nonnegative(),
  targetPath: safeText,
  isReadTool: z.boolean(),
  outputPreview: safeText,
  createdAt: timestamp,
});

export const stageSubagentSummarySchema = z.strictObject({
  threadId: id,
  name: nonblankText,
  agentType: agentTypeSchema.default("worker"),
  mode: stageSubagentModeSchema,
  status: z.string(),
  snapshotId: id.nullable().default(null),
  summary: z.string().default(""),
  blocker: z.string().nullable().default(null),
  thinkingText: safeText.nullable().default(null),
  receiptIds: z.array(id).default([]),
  toolReceipts: z.array(deskTurnToolReceiptSchema).default([]),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const stageLoopItemSchema = z.strictObject({
  taskId: id,
  topicId: id.optional(),
  topicTitle: z.string().optional(),
  title: nonblankText,
  lifecycleMode: taskLifecycleModeSchema,
  workerState: z.string(),
  bucket: stageLoopStatusBucketSchema,
  reviewState: stageLoopReviewStateSchema.default("none"),
  pendingReviewAttentionId: id.nullable().default(null),
  staleHours: z.number().nonnegative().default(0),
  currentStage: nonblankText.nullable(),
  bounceCount: z.int().nonnegative(),
  summary: z.string(),
  originSessionId: id.nullable(),
  originMessageId: id.nullable(),
  originText: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  nodes: z.array(stageLoopNodeSchema),
  linkedFiles: z.array(z.string()),
  checkpoints: z.array(checkpointSchema),
  subagents: z.array(stageSubagentSummarySchema).default([]),
});

export const stageLoopCountsSchema = z.strictObject({
  waitingUser: z.int().nonnegative(),
  pendingReview: z.int().nonnegative().default(0),
  inProgress: z.int().nonnegative(),
  bounced: z.int().nonnegative(),
  done: z.int().nonnegative(),
  total: z.int().nonnegative(),
});

export const stageLoopViewSchema = z.strictObject({
  projectId: id,
  projectTitle: nonblankText,
  workspacePath: z.string().nullable(),
  stages: z.array(nonblankText),
  counts: stageLoopCountsSchema,
  stageCounts: z.record(z.string(), z.int().nonnegative()),
  items: z.array(stageLoopItemSchema),
});

export const sessionHandoffResultSchema = z.strictObject({
  rolled: z.boolean(),
  previousSessionId: id,
  activeSessionId: id,
  handoffSummary: z.string().nullable(),
  estimatedTokens: z.int().nonnegative(),
});

export const contextSegmentIdSchema = z.enum([
  "messages",
  "system_prompt",
  "system_tools",
  "capability_tools",
  "rules",
  "memory_context",
  "subagents",
]);

export const contextSegmentDetailSchema = z.strictObject({
  id,
  label: nonblankText,
  meta: safeText.optional(),
  tokens: z.int().nonnegative(),
});

export const contextSegmentSchema = z.strictObject({
  id: contextSegmentIdSchema,
  label: nonblankText,
  tokens: z.int().nonnegative(),
  details: z.array(contextSegmentDetailSchema).default([]),
});

export const contextPeerSessionSchema = z.strictObject({
  threadId: id,
  name: nonblankText,
  sessionKind: z.enum(["secretary", "coworker", "subagent"]),
  roleTag: z.enum(["调度", "执行"]),
  topicId: id.nullable(),
  topicTitle: safeText.nullable(),
  workerState: z.string().nullable(),
  isCurrent: z.boolean(),
  usedTokens: z.int().nonnegative(),
  contextWindow: z.int().positive(),
});

export const snapshotSandboxModeSchema = z.enum(["readonly_shared", "cow_isolated"]);

export const snapshotStatusSchema = z.enum([
  "active",
  "verified",
  "promoted",
  "dropped",
  "conflicted",
]);

export const workspaceManifestEntrySchema = z.strictObject({
  sha256: z.string().min(1),
  size: z.int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
});

export const workspaceManifestSchema = z.record(z.string().min(1), workspaceManifestEntrySchema);

export const snapshotReadSetSchema = z.record(z.string().min(1), z.string());

export const snapshotConflictReasonSchema = z.enum([
  "write_write_conflict",
  "read_write_conflict",
  "live_workspace_drift",
]);

export const snapshotConflictEntrySchema = z.strictObject({
  path: nonblankText,
  reason: snapshotConflictReasonSchema,
  snapshotIds: z.array(id).default([]),
});

export const snapshotRecordSchema = z.strictObject({
  id,
  topicId: id,
  parentSnapshotId: id.nullable().default(null),
  ownerThreadId: id.nullable().default(null),
  workflowRunId: id.nullable().default(null),
  branchKey: nonblankText.default("main"),
  sandboxMode: snapshotSandboxModeSchema,
  status: snapshotStatusSchema,
  sandboxRelDir: safeText.nullable().default(null),
  baseManifest: workspaceManifestSchema.default({}),
  headManifest: workspaceManifestSchema.default({}),
  readSet: snapshotReadSetSchema.default({}),
  writeSet: z.array(checkpointFileChangeSchema).default([]),
  verifyReceiptId: id.nullable().default(null),
  verifySummary: safeText.default(""),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const snapshotDiffChangeKindSchema = z.enum(["added", "modified", "deleted", "unchanged"]);

export const snapshotVerifyReceiptExcerptSchema = z.strictObject({
  receiptId: id,
  toolName: nonblankText,
  ok: z.boolean(),
  content: safeText,
});

export const deskSnapshotFileDiffResponseSchema = z.strictObject({
  snapshotId: id,
  branchKey: nonblankText,
  path: nonblankText,
  change: snapshotDiffChangeKindSchema,
  baseText: safeText.nullable(),
  branchText: safeText.nullable(),
  unifiedDiff: safeText,
  linesAdded: z.int().nonnegative(),
  linesDeleted: z.int().nonnegative(),
  isBinary: z.boolean(),
  verifyReceiptExcerpt: snapshotVerifyReceiptExcerptSchema.nullable(),
});

export const deskContextTelemetrySchema = z.strictObject({
  modelId: z.string().nullable(),
  roleLabel: nonblankText,
  contextWindow: z.int().positive(),
  outputReserveTokens: z.int().nonnegative(),
  usedTokens: z.int().nonnegative(),
  remainingTokens: z.int().nonnegative(),
  cachedPrefixTokens: z.int().nonnegative(),
  newInputTokens: z.int().nonnegative(),
  historyIncluded: z.int().nonnegative(),
  historyOmitted: z.int().nonnegative(),
  rollThresholdTokens: z.int().positive().nullable(),
  segments: z.array(contextSegmentSchema),
  peerSessions: z.array(contextPeerSessionSchema),
});

export type TaskLifecycleMode = z.infer<typeof taskLifecycleModeSchema>;
export type TaskTodoStatus = z.infer<typeof taskTodoStatusSchema>;
export type TaskTodo = z.infer<typeof taskTodoSchema>;
export type TaskStageVisitStatus = z.infer<typeof taskStageVisitStatusSchema>;
export type TaskStageVisit = z.infer<typeof taskStageVisitSchema>;
export type TaskRewoundMessageGroup = z.infer<typeof taskRewoundMessageGroupSchema>;
export type RewindThreadCut = z.infer<typeof rewindThreadCutSchema>;
export type RewindCheckpointMode = z.infer<typeof rewindCheckpointModeSchema>;
export type TaskMeta = z.infer<typeof taskMetaSchema>;
export type CheckpointKind = z.infer<typeof checkpointKindSchema>;
export type CheckpointFileChangeKind = z.infer<typeof checkpointFileChangeKindSchema>;
export type CheckpointFileChange = z.infer<typeof checkpointFileChangeSchema>;
export type Checkpoint = z.infer<typeof checkpointSchema>;
export type FileExplainEntry = z.infer<typeof fileExplainEntrySchema>;
export type WorkspaceEntry = z.infer<typeof workspaceEntrySchema>;
export type WorkspacePreview = z.infer<typeof workspacePreviewSchema>;
export type StageLoopStatusBucket = z.infer<typeof stageLoopStatusBucketSchema>;
export type StageSubagentMode = z.infer<typeof stageSubagentModeSchema>;
export type DeskTurnToolReceipt = z.infer<typeof deskTurnToolReceiptSchema>;
export type StageSubagentSummary = z.infer<typeof stageSubagentSummarySchema>;
export type StageLoopNode = z.infer<typeof stageLoopNodeSchema>;
export type StageLoopItem = z.infer<typeof stageLoopItemSchema>;
export type StageLoopCounts = z.infer<typeof stageLoopCountsSchema>;
export type StageLoopView = z.infer<typeof stageLoopViewSchema>;
export type SessionHandoffResult = z.infer<typeof sessionHandoffResultSchema>;
export type ContextSegmentId = z.infer<typeof contextSegmentIdSchema>;
export type ContextSegmentDetail = z.infer<typeof contextSegmentDetailSchema>;
export type ContextSegment = z.infer<typeof contextSegmentSchema>;
export type ContextPeerSession = z.infer<typeof contextPeerSessionSchema>;
export type DeskContextTelemetry = z.infer<typeof deskContextTelemetrySchema>;
export type SnapshotSandboxMode = z.infer<typeof snapshotSandboxModeSchema>;

export interface CowReadonlyMount {
  readonly name: string;
  readonly mountPath: string;
  readonly targetRealPath: string;
}

export interface CowSandboxInfo {
  readonly sandboxDir: string;
  readonly linkedDeps: string[];
  readonly skippedDeps: string[];
  readonly readonlyMounts: readonly CowReadonlyMount[];
}
export type SnapshotStatus = z.infer<typeof snapshotStatusSchema>;
export type WorkspaceManifestEntry = z.infer<typeof workspaceManifestEntrySchema>;
export type WorkspaceManifest = z.infer<typeof workspaceManifestSchema>;
export type SnapshotReadSet = z.infer<typeof snapshotReadSetSchema>;
export type SnapshotConflictReason = z.infer<typeof snapshotConflictReasonSchema>;
export type SnapshotConflictEntry = z.infer<typeof snapshotConflictEntrySchema>;
export type SnapshotRecord = z.infer<typeof snapshotRecordSchema>;
export type SnapshotDiffChangeKind = z.infer<typeof snapshotDiffChangeKindSchema>;
export type SnapshotVerifyReceiptExcerpt = z.infer<typeof snapshotVerifyReceiptExcerptSchema>;
export type DeskSnapshotFileDiffResponse = z.infer<typeof deskSnapshotFileDiffResponseSchema>;

export interface SnapshotMergeBranchInput {
  readonly snapshotId: string;
  readonly baseManifest?: Readonly<WorkspaceManifest>;
  readonly headManifest: Readonly<WorkspaceManifest>;
  readonly readSet: Readonly<SnapshotReadSet>;
  readonly writeSet?: readonly CheckpointFileChange[];
}

export type SnapshotPromotionCheckResult =
  | {
      readonly conflictFree: true;
      readonly targetManifest: WorkspaceManifest;
      readonly writeSet: readonly CheckpointFileChange[];
      readonly conflicts: readonly [];
    }
  | {
      readonly conflictFree: false;
      readonly reason: SnapshotConflictReason;
      readonly conflictingPaths: readonly string[];
      readonly conflicts: readonly SnapshotConflictEntry[];
    };

export type SnapshotDisjointMergeResult =
  | {
      readonly conflictFree: true;
      readonly mergedManifest: WorkspaceManifest;
      readonly mergedWriteSet: readonly CheckpointFileChange[];
      readonly mergedReadSet: SnapshotReadSet;
      readonly conflicts: readonly [];
    }
  | {
      readonly conflictFree: false;
      readonly reason: SnapshotConflictReason;
      readonly conflictingPaths: readonly string[];
      readonly conflicts: readonly SnapshotConflictEntry[];
    };

export type ChildCapabilityValidationResult =
  | {
      readonly ok: true;
      readonly allowedPacks: readonly CapabilityPackId[];
    }
  | {
      readonly ok: false;
      readonly code: "depth_limit_exceeded" | "capability_pack_escalation";
      readonly reason: string;
    };

/**
 * Computes the canonical sorted file-level diff between two workspace manifests.
 * Equality is content-addressed (`sha256`), so identical content with different `mtimeMs`
 * produces no change entry; deletions emit `sizeBytes: 0` and `afterHash: null`.
 */
export function diffManifests(
  before: Readonly<WorkspaceManifest>,
  after: Readonly<WorkspaceManifest>,
): CheckpointFileChange[] {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changes: CheckpointFileChange[] = [];
  for (const relPath of paths) {
    const prev = before[relPath];
    const next = after[relPath];
    if (!prev && next) {
      changes.push({
        path: relPath,
        change: "added",
        beforeHash: null,
        afterHash: next.sha256,
        sizeBytes: next.size,
      });
    } else if (prev && !next) {
      changes.push({
        path: relPath,
        change: "deleted",
        beforeHash: prev.sha256,
        afterHash: null,
        sizeBytes: 0,
      });
    } else if (prev && next && prev.sha256 !== next.sha256) {
      changes.push({
        path: relPath,
        change: "modified",
        beforeHash: prev.sha256,
        afterHash: next.sha256,
        sizeBytes: next.size,
      });
    }
  }
  return changes;
}
