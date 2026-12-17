import { z } from "zod";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);
const safeNonblankText = z
  .string()
  .refine((text) => text.trim().length > 0 && !text.includes("\0"));
const safeText = z.string().refine((text) => !text.includes("\0"));

export const rewindCheckpointModeSchema = z.enum(["files_only", "files_and_context", "full"]);
export type RewindCheckpointMode = z.infer<typeof rewindCheckpointModeSchema>;

export const forkPromoteStrategySchema = z.enum(["adopt_branch_tree", "strict_patch"]);
export type ForkPromoteStrategy = z.infer<typeof forkPromoteStrategySchema>;

export const checkpointKindSchema = z.enum(["task_complete", "manual", "rewind_backup", "rewind"]);
export type CheckpointKind = z.infer<typeof checkpointKindSchema>;

export const checkpointFileChangeKindSchema = z.enum(["added", "modified", "deleted"]);

export const checkpointFileChangeSchema = z.strictObject({
  path: safeNonblankText,
  change: checkpointFileChangeKindSchema,
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
  sizeBytes: z.int().nonnegative(),
});
export type CheckpointFileChange = z.infer<typeof checkpointFileChangeSchema>;

export const checkpointSchema = z.strictObject({
  id,
  topicId: id,
  taskId: id.nullable(),
  parentSessionId: id.nullable(),
  originMessageId: id.nullable(),
  stage: safeNonblankText.nullable(),
  kind: checkpointKindSchema,
  intentSummary: safeNonblankText,
  decisionNotes: safeText,
  files: z.array(checkpointFileChangeSchema),
  transcriptRelPath: z.string().nullable(),
  createdAt: timestamp,
});
export type Checkpoint = z.infer<typeof checkpointSchema>;

export const fileExplainEntrySchema = z.strictObject({
  checkpointId: id,
  createdAt: timestamp,
  stage: safeNonblankText.nullable(),
  kind: checkpointKindSchema,
  taskId: id.nullable(),
  parentSessionId: id.nullable(),
  originMessageId: id.nullable(),
  originText: safeText,
  intentSummary: safeNonblankText,
  decisionNotes: safeText,
  change: checkpointFileChangeKindSchema,
  beforeHash: z.string().nullable(),
  afterHash: z.string().nullable(),
});
export type FileExplainEntry = z.infer<typeof fileExplainEntrySchema>;

export const workspaceEntrySchema = z.strictObject({
  path: safeNonblankText,
  name: safeNonblankText,
  kind: z.enum(["file", "dir"]),
  size: z.int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  ext: z.string(),
});
export type WorkspaceEntry = z.infer<typeof workspaceEntrySchema>;

export const workspacePreviewSchema = z.discriminatedUnion("previewKind", [
  z.strictObject({
    previewKind: z.literal("markdown"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("text"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("json"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("csv"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    content: z.string(),
    rows: z.array(z.array(z.string())),
    truncated: z.boolean(),
  }),
  z.strictObject({
    previewKind: z.literal("image"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    rawUrl: safeNonblankText,
  }),
  z.strictObject({
    previewKind: z.literal("html"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
    rawUrl: safeNonblankText,
  }),
  z.strictObject({
    previewKind: z.literal("binary"),
    path: safeNonblankText,
    size: z.int().nonnegative(),
    mtimeMs: z.number().nonnegative(),
  }),
]);
export type WorkspacePreview = z.infer<typeof workspacePreviewSchema>;

export const snapshotStatusSchema = z.enum([
  "active",
  "verified",
  "promoted",
  "dropped",
  "conflicted",
]);
export type SnapshotStatus = z.infer<typeof snapshotStatusSchema>;

export const snapshotDiffChangeKindSchema = z.enum(["added", "modified", "deleted", "unchanged"]);
export type SnapshotDiffChangeKind = z.infer<typeof snapshotDiffChangeKindSchema>;

export const snapshotVerifyReceiptExcerptSchema = z.strictObject({
  receiptId: id,
  toolName: safeNonblankText,
  ok: z.boolean(),
  content: safeText,
});
export type SnapshotVerifyReceiptExcerpt = z.infer<typeof snapshotVerifyReceiptExcerptSchema>;

export const deskSnapshotFileDiffResponseSchema = z.strictObject({
  snapshotId: id,
  branchKey: safeNonblankText,
  path: safeNonblankText,
  change: snapshotDiffChangeKindSchema,
  baseText: safeText.nullable(),
  branchText: safeText.nullable(),
  unifiedDiff: safeText,
  linesAdded: z.int().nonnegative(),
  linesDeleted: z.int().nonnegative(),
  isBinary: z.boolean(),
  verifyReceiptExcerpt: snapshotVerifyReceiptExcerptSchema.nullable(),
});
export type DeskSnapshotFileDiffResponse = z.infer<typeof deskSnapshotFileDiffResponseSchema>;

export const rewindThreadCutSchema = z.strictObject({
  threadId: id,
  anchorMessageId: id.nullable(),
  keptMessageIds: z.array(id),
  excludedMessageIds: z.array(id),
  snippets: z.array(z.string()),
});
export type RewindThreadCut = z.infer<typeof rewindThreadCutSchema>;

export const deskRewindCheckpointResponseSchema = z.strictObject({
  rewoundTo: checkpointSchema,
  backupCheckpoint: checkpointSchema,
  rewindCheckpoint: checkpointSchema,
  restoredFiles: z.array(z.string()),
  mode: rewindCheckpointModeSchema.optional(),
  excludedMessageCount: z.int().nonnegative().optional(),
  revertedMemoryIds: z.array(id).optional(),
});
export type DeskRewindCheckpointResponse = z.infer<typeof deskRewindCheckpointResponseSchema>;

export const deskRewindCheckpointPreviewSchema = z.strictObject({
  dryRun: z.literal(true),
  targetCheckpoint: checkpointSchema,
  fileChanges: z.array(
    z.strictObject({
      path: nonblankText,
      change: z.enum(["added", "modified", "deleted"]),
    }),
  ),
  excludedMessageCount: z.int().nonnegative(),
  excludedMessageSnippets: z.array(z.string()),
  perThreadCuts: z.array(rewindThreadCutSchema).optional(),
  agentMemoriesToRevert: z.array(
    z.strictObject({
      id,
      summary: z.string(),
      createdAt: timestamp,
    }),
  ),
});

export const deskWorkspaceTreeResponseSchema = z.strictObject({
  workspacePath: z.string().nullable(),
  entries: z.array(workspaceEntrySchema),
});

export const deskWorkspaceFileResponseSchema = z.strictObject({
  workspacePath: nonblankText,
  preview: workspacePreviewSchema,
});

export const deskWorkspaceOpenResponseSchema = z.strictObject({
  opened: z.literal(true),
  path: nonblankText,
});

export const deskDirectoryEntrySchema = z.strictObject({
  name: nonblankText,
  path: nonblankText,
});

export const deskBrowseDirectoriesResponseSchema = z.strictObject({
  currentPath: nonblankText,
  parentPath: nonblankText.nullable(),
  roots: z.array(z.strictObject({ label: nonblankText, path: nonblankText })),
  entries: z.array(deskDirectoryEntrySchema),
});

export const deskListCheckpointsResponseSchema = z.strictObject({
  checkpoints: z.array(checkpointSchema),
});

export const deskExplainFileResponseSchema = z.strictObject({
  path: nonblankText,
  history: z.array(fileExplainEntrySchema),
});
